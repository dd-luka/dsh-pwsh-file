/**
 * pwsh_file — 把脚本原文写成 UTF-8 (BOM) 的 .ps1，再按「执行一个脚本文件」的方式跑。
 *
 * 为什么这样绕：内置 pwsh 工具走 `pwsh -Command "<编码前缀>命令"`，于是
 *   1) 脚本正文永远从第 2 行开始，`param()` / `using` 直接语法错误；
 *   2) 正文要穿过 JSON → PowerShell 命令行两层转义，反斜杠、`$`、引号全靠运气；
 *   3) 整条命令行受 Windows ~32KB 上限约束。
 * 这里正文只作为工具参数出现一次（时间线里可读），落盘后命令行里只剩一个路径。
 *
 * 执行仍复用 `ctx.shell`（内置 pwsh 执行器），因此沙箱强制、编码前缀、DSH_* 环境、
 * 超时/取消、输出截断与 spill 全部沿用官方行为。本插件不做提权：不接审批服务、不申请
 * 更宽的沙箱，一律按会话策略跑。被沙箱拒了不静默失败：脚本保留在原地，结果里回显一条
 * 与本次执行完全一致的命令，照抄给内置 `pwsh` 工具带 `sandbox_permissions` 重跑即可
 * （实测：受限沙箱下的写拒绝多数只是脚本自己打出的一行 “Access to the path … is denied”，
 * 执行器并不会标 sandbox.denied，所以认标记之外再加一层措辞识别）。
 * 脚本在自己的文件里，`param()` 回到第 1 行，退出码用 `exit $LASTEXITCODE` 透传。
 */

import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

const SCRIPT_ROOT = path.join(tmpdir(), 'dsh-pwsh-file')
const MAX_SCRIPT_BYTES = 4 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 300000
const MAX_TIMEOUT_MS = 1800000

/** 被沙箱拒时脚本要留着照抄，所以每次落盘前顺带清掉隔天没用的残留。 */
const SCRIPT_TTL_MS = 24 * 60 * 60 * 1000

/** 拒绝后建议的目标模式：只往上走一级，够用即可，别动不动就 danger-full-access。 */
const NEXT_WIDER_MODE = { 'read-only': 'workspace-write', 'workspace-write': 'danger-full-access' }

/** 受限沙箱拦下写操作时的常见措辞（.NET/原生命令/中文环境都 covered）。 */
const DENIAL_PATTERN = /access to the path|access is denied|permission denied|operation not permitted|\bEPERM\b|\[sandbox:|拒绝访问|访问被拒绝/i

/** PowerShell 单引号字面量：内部的 ' 翻倍，绝不展开变量或通配。 */
function quote(value) {
  return `'${String(value).split("'").join("''")}'`
}

function slugify(raw) {
  const cleaned = String(raw ?? '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+/, '')
    .slice(0, 48)
  return cleaned.length > 0 ? cleaned : 'script'
}

/** 短且唯一：base36 时间（可比对先后）+ 4 位随机（同毫秒并发不撞名）。文件名只在结果里出现一次，越短越省。 */
function stamp() {
  return `${Date.now().toString(36)}${randomUUID().replace(/-/g, '').slice(0, 4)}`
}

function streamText(stream) {
  if (stream === undefined || stream === null) return ''
  const text = typeof stream.text === 'string' ? stream.text : ''
  if (stream.truncated !== true) return text
  return `${text}\n[output truncated; full output: ${stream.spillPath ?? '(unavailable)'}]`
}

function remove(file) {
  try {
    rmSync(file, { force: true })
  } catch {
    /* 临时文件残留不影响结果 */
  }
}

/** 清理 SCRIPT_ROOT 下超过 TTL 的脚本；任何失败都不影响本次执行。 */
function sweep(root) {
  const cutoff = Date.now() - SCRIPT_TTL_MS
  let names
  try {
    names = readdirSync(root)
  } catch {
    return
  }
  for (const entry of names) {
    if (!entry.endsWith('.ps1')) continue
    const file = path.join(root, entry)
    try {
      if (statSync(file).mtimeMs < cutoff) rmSync(file, { force: true })
    } catch {
      /* 读不动就跳过，交给系统回收临时目录 */
    }
  }
}

/**
 * 沙箱拒绝后的出路：这里不弹审批，只把「怎么提权重跑」说明白——同一份脚本文件、同一条命令，
 * 交给内置 `pwsh` 工具的 `sandbox_permissions` 走 DSH 官方的审批通道。
 * proven 表示执行器自己标了沙箱拒绝；否则只是看着像，措辞留余地，不下断言。
 */
function handoff(file, command, sandbox, proven) {
  const mode = typeof sandbox?.mode === 'string' && sandbox.mode.length > 0 ? sandbox.mode : undefined
  const target = NEXT_WIDER_MODE[mode ?? ''] ?? 'workspace-write'
  const lead = proven
    ? `Blocked by ${mode ? `the ${mode} file sandbox` : 'the session file sandbox'}: this plugin never escalates, so nothing wider was attempted.`
    : 'This plugin never escalates. If the failure above is a blocked file access, the way out is:'
  return (
    `${lead}\n` +
    `To retry outside the sandbox, call the built-in \`pwsh\` tool with sandbox_permissions="${target}" and a one-sentence justification, running exactly this command (${file} is kept):\n` +
    command
  )
}

/**
 * 内置 pwsh 工具同一套结果词汇：stdout、[stderr] 段、然后是状态标记。
 * 脚本路径行按需给：保留时必给（用户要拿它去重跑），跑坏时也给（要照它读脚本）；
 * 干净成功且文件已删，路径没用处，就不花这份 token。
 */
function render(result, file, kept) {
  const out = streamText(result.stdout)
  const err = streamText(result.stderr)
  let body = out
  if (err.length > 0) {
    if (body.length > 0 && !body.endsWith('\n')) body += '\n'
    body += `[stderr]\n${err}`
  }
  if (body.length === 0) body = '(no output)'

  const markers = []
  const sandbox = result.sandbox
  if (sandbox?.runnerFailed === true) {
    markers.push(
      `[sandbox: the sandbox runner itself failed under ${sandbox.mode} mode — the command did not run; this is a sandbox problem, not a command failure]`,
    )
  } else if (sandbox?.denied === true) {
    markers.push(`[sandbox: file access denied under ${sandbox.mode} mode]`)
  }
  if (result.timedOut === true) markers.push(`[timed out after ${result.timeoutMs}ms]`)
  if (result.signal !== null && result.signal !== undefined) {
    markers.push(`[killed by signal: ${result.signal}]`)
  } else if (result.exitCode !== 0) {
    markers.push(`[exit code: ${result.exitCode}]`)
  }
  const head = kept ? `[script: ${file} — kept]` : markers.length > 0 || err.length > 0 ? `[script: ${file}]` : ''
  return [head, body, ...markers].filter((line) => line !== '').join('\n')
}

export const name = 'dsh-pwsh-file'
export const inject = ['tools', 'shell', 'shellEnv']

export function apply(ctx) {
  const sandboxPolicyService = ctx.get('sandboxPolicy')
  const workingDirectoryService = ctx.get('workingDirectory')

  const sessionCwd = (exec) => {
    try {
      const cwd = exec?.agent?.session?.header?.cwd
      return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
    } catch {
      return undefined
    }
  }

  ctx.tools.register({
    name: 'pwsh_file',
    description:
      'Run a PowerShell script exactly as written: the body is saved verbatim as a UTF-8 `.ps1` file and executed as that file, so there is no command-line quoting layer, no length limit, and `param()` / `using` on line 1 are legal. ' +
      'Use it over `pwsh` for multi-line or quote-heavy work; pass data in `arguments`, not in the body. ' +
      'It never escalates: on a blocked file access, or any run that did not finish cleanly, the `.ps1` is kept and the result carries the exact command to retry with the built-in `pwsh` tool. ' +
      'Result: stdout, a `[stderr]` section, then status markers; a non-zero exit is a result, not an error.',
    parameters: {
      type: 'object',
      properties: {
        script: {
          type: 'string',
          description: 'Script body, verbatim — newlines, quotes, `$`, backslashes and non-ASCII paths need no escaping.',
        },
        arguments: {
          type: 'array',
          items: { type: 'string' },
          description: 'Positional args, read as `$args` or a `param()` line. One element is one argument, never re-parsed.',
        },
        name: {
          type: 'string',
          description: 'ASCII slug for the script filename (max 48 chars).',
        },
        workdir: { type: 'string', description: 'Run directory. Default: the session workspace.' },
        timeoutMs: { type: 'number', description: 'Kill the run after N ms. Default 300000, max 1800000.' },
        keep: {
          type: 'boolean',
          description: 'Leave the `.ps1` on disk to inspect or re-run it. Default false (deleted).',
        },
      },
      required: ['script'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    timeoutMs: DEFAULT_TIMEOUT_MS,
    presentCall: (args) => {
      const script = typeof args?.script === 'string' ? args.script : ''
      return {
        card: 'generic',
        kind: 'execute',
        title: `pwsh_file ${slugify(args?.name)}`,
        rawInput: script,
        content: [{ type: 'text', text: script }],
      }
    },
    async execute(args, exec) {
      const body = args?.script
      if (typeof body !== 'string' || body.trim().length === 0) {
        throw new Error('pwsh_file: `script` must be a non-empty PowerShell body')
      }
      const bytes = Buffer.byteLength(body, 'utf8')
      if (bytes > MAX_SCRIPT_BYTES) {
        throw new Error(`pwsh_file: script too large (${bytes} bytes; limit ${MAX_SCRIPT_BYTES})`)
      }
      const extra = Array.isArray(args.arguments) ? args.arguments.slice() : []
      for (const item of extra) {
        if (typeof item !== 'string') throw new Error('pwsh_file: every element of `arguments` must be a string')
      }
      const timeoutMs =
        typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0
          ? Math.min(Math.floor(args.timeoutMs), MAX_TIMEOUT_MS)
          : DEFAULT_TIMEOUT_MS

      let file
      try {
        mkdirSync(SCRIPT_ROOT, { recursive: true })
        sweep(SCRIPT_ROOT)
        file = path.join(SCRIPT_ROOT, `${slugify(args.name)}-${stamp()}-${process.pid}.ps1`)
        // BOM 让 Windows PowerShell 5.1 也按 UTF-8 解析；pwsh 7 忽略它。CRLF 让脚本可直接双击/手工跑。
        const text = '\ufeff' + body.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')
        writeFileSync(file, text, 'utf8')
      } catch (error) {
        throw new Error(`pwsh_file: cannot write the script file under ${SCRIPT_ROOT}: ${error?.message ?? error}`)
      }

      const call = `& ${quote(file)}${extra.length > 0 ? ' ' + extra.map(quote).join(' ') : ''}`
      const command = `${call}; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }`

      let policy
      try {
        if (sandboxPolicyService !== undefined) {
          policy = sandboxPolicyService.resolve({
            ...(exec?.agent === undefined ? {} : { session: exec.agent.session }),
            ...(exec?.parent === undefined ? {} : { parent: exec.parent.token }),
          })
        }
      } catch {
        policy = undefined
      }

      let workdir = typeof args.workdir === 'string' && args.workdir.length > 0 ? args.workdir : undefined
      if (workdir === undefined && workingDirectoryService !== undefined && exec?.agent !== undefined) {
        try {
          workdir = await workingDirectoryService.ensure(exec.agent, exec.signal)
        } catch {
          workdir = sessionCwd(exec)
        }
      }
      if (workdir === undefined) workdir = sessionCwd(exec)

      let dshEnv
      try {
        dshEnv = ctx.shellEnv.collect(exec)
      } catch {
        dshEnv = undefined
      }

      let result
      try {
        const spec = ctx.shell.resolve({
          command,
          ...(workdir !== undefined ? { workdir } : {}),
          timeoutMs,
          signal: exec.signal,
          ...(dshEnv !== undefined ? { dshEnv } : {}),
          ...(policy !== undefined ? { sandboxPolicy: policy } : {}),
        })
        result = await (await ctx.shell.execute(spec)).result()
      } catch (error) {
        remove(file)
        throw new Error(`pwsh_file: the run failed: ${error?.message ?? error}`)
      }

      if (result.aborted === true) {
        remove(file)
        throw new Error('pwsh_file: the call was cancelled')
      }
      const sandbox = result.sandbox
      // 执行器自己标出来的沙箱拒绝（含 runner 失败），和脚本里那行 “is denied” 都要认。
      const denied = sandbox?.denied === true || sandbox?.runnerFailed === true
      const crashed = result.exitCode !== 0 || (result.signal !== null && result.signal !== undefined) || result.timedOut === true
      const looksDenied = DENIAL_PATTERN.test(`${streamText(result.stdout)}\n${streamText(result.stderr)}`)
      // 能照抄重跑的前提是文件还在：没干净跑完、或看着像被拦下，就留着（回收交给 sweep）。
      const kept = args.keep === true || denied || crashed || looksDenied
      if (!kept) remove(file)
      const text = render(result, file, kept)
      return { text: denied || looksDenied ? `${text}\n${handoff(file, command, sandbox, denied)}` : text }
    },
  })

  const systemPrompt = ctx.get('systemPrompt')
  if (systemPrompt !== undefined) {
    systemPrompt.section({
      name: 'pwsh-file',
      order: 106,
      text:
        'Prefer `pwsh_file` for PowerShell: the body runs as a `.ps1` file, so escaping, length, `param()` / `using` are non-issues. Data goes in `arguments`, not the body. Short one-liners can still use `pwsh`. ' +
        'It never escalates: on a blocked file access the kept `.ps1` and the exact command are returned, so retry them with the built-in `pwsh` tool and `sandbox_permissions`.',
    })
  }
}
