/**
 * pwsh_file — 把脚本原文写成 UTF-8 (BOM) 的 .ps1，再按「执行一个脚本文件」的方式跑。
 *
 * 为什么这样绕：内置 pwsh 工具走 `pwsh -NoLogo -NoProfile -NonInteractive -Command "<编码前缀>命令"`
 * （宿主 dsh-pwsh-local/src/index.ts:191），于是
 *   1) 编码前缀用 `; ` 和正文第一条挤在同一行，`param()` / `using` / `#Requires` 不再是第一条语句，直接语法错误；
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
 *
 * 插件自包含：不读宿主机上的运行时记忆或 AGENTS.md，给模型的用法说明只放在工具描述里。
 */

import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path, { isAbsolute, resolve as resolvePath } from 'node:path'

const SCRIPT_ROOT = path.join(tmpdir(), 'dsh-pwsh-file')
const MAX_SCRIPT_BYTES = 4 * 1024 * 1024

/** 被沙箱拒时脚本要留着照抄，所以每次落盘前顺带清掉隔天没用的残留。 */
const SCRIPT_TTL_MS = 24 * 60 * 60 * 1000

/** 拒绝后建议的目标模式：只往上走一级，够用即可，别动不动就 danger-full-access。 */
const NEXT_WIDER_MODE = { 'read-only': 'workspace-write', 'workspace-write': 'danger-full-access' }

/** 受限沙箱拦下写操作时的常见措辞（.NET/原生命令/中文环境都 covered）。只用来扫 stderr，见 execute 末尾。 */
const DENIAL_PATTERN = /access to the path|access is denied|permission denied|operation not permitted|\bEPERM\b|拒绝访问|访问被拒绝/i

/**
 * 已知由沙箱/宿主机限制造成的输出指纹（TLS 客户端拿不到凭证、命名管道 EPERM）。
 * 只扫 stderr。TLS 只在受限沙箱下归因；管道 EPERM 在 danger-full-access 下也会出现，按 host 限制归因。
 */
const RESTRICTED_OUTPUT_FINGERPRINTS = [
  {
    pattern: /SEC_E_NO_CREDENTIALS/i,
    reason: 'TLS credentials unavailable (SEC_E_NO_CREDENTIALS)',
    hint: 'Client-side TLS issue, not a file-sandbox denial: try `git -c http.sslBackend=openssl` or Python `urllib` before widening permissions.',
  },
  {
    pattern: /The SSL connection could not be established/i,
    reason: 'TLS connection could not be established',
    hint: 'Client-side TLS issue, not a file-sandbox denial: try `git -c http.sslBackend=openssl` or Python `urllib` before widening permissions.',
  },
  {
    pattern: /\\\\\.\\pipe\\LOCAL\\dotnet_|couldn't create signal pipe|create signal pipe, Win32 error 5/i,
    reason: 'named pipe access denied (EPERM)',
    hint: 'Avoid piping or redirecting native-command stdout from PowerShell (`2>&1 |`, `> $null`, .NET Process redirection): let the command write a file and read it back.',
    anyMode: true,
  },
]

function sandboxOutputFingerprints(stderr, mode) {
  const restricted = mode === 'read-only' || mode === 'workspace-write'
  return RESTRICTED_OUTPUT_FINGERPRINTS
    .filter(({ pattern }) => pattern.test(stderr))
    .filter(({ anyMode }) => restricted || anyMode === true)
    .map(({ reason, hint }) => ({ reason, hint }))
}

/**
 * 沙箱准备/启动阶段抛出的异常（命令尚未运行）：保留脚本并回显重试命令。
 * 锚在行首并允许多行，否则脚本正文或日志里出现 “sandbox:” “windows-acl” 就会被当成没跑起来。
 */
const SANDBOX_PREP_PATTERN =
  /^(?:sandbox(?:-[a-z]+)?:|\[sandbox:|sandbox mode |workspace grant failed|sandbox runner|windows-acl\b|SetNamedSecurityInfoW\b)/im

/**
 * 沙箱标记保持与内置 `pwsh` 同形。宿主不是抄的：它从 @deepseek-ai/dsh-sandbox 引入 sandboxDenialMarker
 * （见 app.asar 内 dsh-tool-pwsh/src/render.ts:66、:129），本插件不引那个包，所以这里是照抄的字面量。
 * 宿主改文案时这两句要同步，test/index.test.mjs 里有断言锁住它们。
 */
const ACCESS_DENIED_MARKER = (mode) => `[sandbox: file access denied under ${mode} mode]`
const RUNNER_FAILED_MARKER = (mode) =>
  `[sandbox: the sandbox runner itself failed under ${mode} mode — the command did not run; this is a sandbox problem, not a command failure]`

/** PowerShell 单引号字面量：ASCII 和弯单引号都翻倍，绝不展开变量或通配。 */
function quote(value) {
  return `'${String(value).replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`
}

function slugify(raw) {
  const cleaned = String(raw ?? '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+/, '')
    .slice(0, 48)
  return cleaned.length > 0 ? cleaned : 'script'
}

/** 短且唯一：base36 时间（可比对先后）+ 进程内自增（同毫秒并发也不撞名，不必赌随机）。文件名只在结果里出现一次，越短越省。 */
let seq = 0
function stamp() {
  return `${Date.now().toString(36)}${(seq++).toString(36)}`
}

function streamText(stream) {
  if (stream === undefined || stream === null) return ''
  if (typeof stream === 'string') return stream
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
function handoff(file, command, sandbox, proven, fallbackMode) {
  const mode =
    typeof sandbox?.mode === 'string' && sandbox.mode.length > 0
      ? sandbox.mode
      : typeof fallbackMode === 'string' && fallbackMode.length > 0
        ? fallbackMode
        : undefined
  const lead = sandbox?.runnerFailed === true
    ? `The ${mode ? `${mode} ` : ''}file sandbox failed before the command could run: this plugin never escalates, so nothing wider was attempted.`
    : proven
      ? `Blocked by ${mode ? `the ${mode} file sandbox` : 'the session file sandbox'}: this plugin never escalates, so nothing wider was attempted.`
      : 'This plugin never escalates. If the failure above is caused by the sandbox, the way out is:'
  const target = NEXT_WIDER_MODE[mode ?? '']
  if (target === undefined) {
    return `${lead}\nNo wider file-sandbox mode is available to retry under; inspect the path and permissions. The script is kept at ${file}.`
  }
  return (
    `${lead}\n` +
    `To retry outside the sandbox, call the built-in \`pwsh\` tool with sandbox_permissions="${target}" and a one-sentence justification, running exactly this command (${file} is kept):\n` +
    command
  )
}

/**
 * 内置 pwsh 工具同一套结果词汇：stdout、[stderr] 段、然后是状态标记。
 * 脚本路径行只在文件真的保留时给（用户要拿它去重跑或读脚本）；干净成功或文件已删就不占 token。
 */
function render(result, file, kept, sandboxNotes = []) {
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
    markers.push(RUNNER_FAILED_MARKER(sandbox.mode))
  } else if (sandbox?.denied === true) {
    markers.push(ACCESS_DENIED_MARKER(sandbox.mode))
  }
  markers.push(...sandboxNotes)
  if (result.timedOut === true) markers.push(`[timed out after ${result.timeoutMs}ms — pass a larger timeoutMs to avoid this]`)
  if (result.signal !== null && result.signal !== undefined) {
    markers.push(`[killed by signal: ${result.signal}]`)
  } else if (result.exitCode !== 0) {
    markers.push(`[exit code: ${result.exitCode}]`)
  }
  const head = kept ? `[script: ${file} — kept]` : ''
  return [head, body, ...markers].filter((line) => line !== '').join('\n')
}

export const name = 'dsh-pwsh-file'
export const inject = ['tools', 'shell', 'shellEnv']

export function apply(ctx) {
  const shellDefaultMode = ctx.shell.sandboxMode
  const sandboxPolicyService = ctx.get('sandboxPolicy')
  if (shellDefaultMode !== undefined && sandboxPolicyService === undefined) {
    throw new Error('dsh-pwsh-file: the shell executor is sandboxed but ctx.sandboxPolicy is missing')
  }
  const workingDirectoryService = ctx.get('workingDirectory')

  const sessionCwd = (exec) => {
    const cwd = exec?.agent?.session?.header?.cwd
    return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
  }

  ctx.tools.register({
    name: 'pwsh_file',
    description:
      'Run a PowerShell script saved verbatim as a UTF-8 `.ps1` file: no command-line quoting, no length limit, `param()` / `using` legal on line 1. ' +
      'Pass the script body in the `script` argument (not `command`). Prefer over `pwsh` for multi-line or quote-heavy scripts. ' +
      'Never escalates; on a file-sandbox denial or sandbox preparation failure the result returns the exact built-in `pwsh` retry command. ' +
      'Result: stdout, `[stderr]`, status markers; a non-zero exit is a result, not an error. ' +
      'The exit code is the script\u2019s last native command (stricter than `pwsh`), and `timeoutMs` kills the run instead of promoting it to a background job (the shell default is 120000 ms on this host; pass a larger `timeoutMs` for long runs).',
    parameters: {
      type: 'object',
      properties: {
        script: {
          type: 'string',
          description: 'Required. Script body, verbatim; no escaping needed.',
        },
        arguments: {
          type: 'array',
          items: { type: 'string' },
          description: 'Positional args; one element per argument, never re-parsed.',
        },
        name: {
          type: 'string',
          description: 'ASCII filename slug (max 48 chars).',
        },
        workdir: {
          type: 'string',
          description: 'Run directory; default session workspace, relative to it.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Milliseconds; defaults to the shell executor value (120000 on this host) and is capped by the host. The run is killed on timeout; pass a larger value for long scripts.',
        },
        keep: {
          type: 'boolean',
          description: 'Keep the `.ps1` file. Default false.',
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
    presentCall: (args) => {
      const script = typeof args?.script === 'string' && args.script.trim().length > 0
        ? args.script
        : typeof args?.command === 'string' ? args.command : ''
      return {
        card: 'generic',
        kind: 'execute',
        title: `pwsh_file ${slugify(args?.name)}`,
        rawInput: script,
        content: [{ type: 'text', text: script }],
      }
    },
    async execute(args, exec) {
      const body = typeof args?.script === 'string' && args.script.trim().length > 0
        ? args.script
        : (typeof args?.command === 'string' ? args.command : undefined)
      if (typeof body !== 'string' || body.trim().length === 0) {
        throw new Error('pwsh_file: `script` is required and must be a non-empty PowerShell body (or pass `command` as an alias)')
      }
      const bytes = Buffer.byteLength(body, 'utf8')
      if (bytes > MAX_SCRIPT_BYTES) {
        throw new Error(`pwsh_file: script too large (${bytes} bytes; limit ${MAX_SCRIPT_BYTES})`)
      }
      const extra = Array.isArray(args.arguments) ? args.arguments.slice() : []
      for (const item of extra) {
        if (typeof item !== 'string') throw new Error('pwsh_file: every element of `arguments` must be a string')
      }
      const timeoutMs = args.timeoutMs
      if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
        throw new Error(`pwsh_file: invalid timeoutMs: expected a positive number, got ${JSON.stringify(timeoutMs)}`)
      }

      const policy = sandboxPolicyService?.resolve({
        ...(exec?.agent === undefined ? {} : { session: exec.agent.session }),
        ...(exec?.parent === undefined ? {} : { parent: exec.parent.token }),
      })

      let sessionWorkdir
      if (workingDirectoryService !== undefined && exec?.agent !== undefined) {
        try {
          sessionWorkdir = await workingDirectoryService.ensure(exec.agent, exec.signal)
        } catch {
          sessionWorkdir = sessionCwd(exec)
        }
      } else {
        sessionWorkdir = sessionCwd(exec)
      }
      let workdir = typeof args.workdir === 'string' && args.workdir.length > 0 ? args.workdir : sessionWorkdir
      if (typeof args.workdir === 'string' && args.workdir.length > 0 && !isAbsolute(args.workdir)) {
        if (sessionWorkdir === undefined) {
          throw new Error('pwsh_file: `workdir` must be an absolute path when the session has no working directory')
        }
        workdir = resolvePath(sessionWorkdir, args.workdir)
      }
      const dshEnv = ctx.shellEnv.collect(exec)

      let file
      try {
        mkdirSync(SCRIPT_ROOT, { recursive: true, mode: 0o700 })
        sweep(SCRIPT_ROOT)
        file = path.join(SCRIPT_ROOT, `${slugify(args.name)}-${stamp()}-${process.pid}.ps1`)
        // BOM 让 Windows PowerShell 5.1 也按 UTF-8 解析；pwsh 7 忽略它。正文换行不重写。
        const text = '\ufeff' + body
        writeFileSync(file, text, 'utf8')
      } catch (error) {
        throw new Error(`pwsh_file: cannot write the script file under ${SCRIPT_ROOT}: ${error?.message ?? error}`)
      }

      const call = `& ${quote(file)}${extra.length > 0 ? ' ' + extra.map(quote).join(' ') : ''}`
      const command = `${call}; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }`

      let result
      try {
        const spec = ctx.shell.resolve({
          command,
          ...(workdir !== undefined ? { workdir } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          signal: exec.signal,
          dshEnv,
          // 中文 Windows 上 Python 默认按 cp936 写文件/重定向输出，这里统一把子进程默认值钉成 UTF-8。
          env: { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
          ...(policy !== undefined ? { sandboxPolicy: policy } : {}),
        })
        result = await (await ctx.shell.execute(spec)).result()
      } catch (error) {
        if (error?.name === 'AbortError' || exec?.signal?.aborted === true) {
          remove(file)
          throw error
        }
        const message = error?.message ?? String(error)
        const sandboxPrepFailed =
          error?.name === 'SandboxUnavailableError' ||
          error?.name === 'SandboxPreparationError' ||
          SANDBOX_PREP_PATTERN.test(message)
        if (!sandboxPrepFailed) {
          remove(file)
          throw new Error(`pwsh_file: the run failed: ${message}`)
        }
        // 沙箱在命令运行前就失败（如 Windows ACL 授权失败）：保留脚本，走与拒绝相同的重试指引。
        const sandbox = { mode: policy?.mode ?? shellDefaultMode, runnerFailed: true }
        const text = render(
          {
            exitCode: 0,
            signal: null,
            timedOut: false,
            aborted: false,
            timeoutMs: timeoutMs ?? 0,
            stdout: { text: '' },
            stderr: { text: message },
            sandbox,
          },
          file,
          true,
        )
        return { text: `${text}\n${handoff(file, command, sandbox, false)}` }
      }

      if (result.aborted === true) {
        remove(file)
        const error = new Error('pwsh_file: the call was cancelled')
        error.name = 'AbortError'
        throw error
      }
      const sandbox = result.sandbox
      const sandboxDenied = sandbox?.denied === true
      const runnerFailed = sandbox?.runnerFailed === true
      const sandboxMode = sandbox?.mode ?? policy?.mode ?? shellDefaultMode
      const crashed = result.exitCode !== 0 || (result.signal !== null && result.signal !== undefined) || result.timedOut === true
      // 只扫 stderr：实测受限沙箱的写拒绝是以 error record 落到 stderr 的（退出码还能是 0），
      // 而 stdout 里出现这些措辞常常只是脚本自己在打印日志，据此建议提权是假警报。
      const stderr = streamText(result.stderr)
      const looksDenied = DENIAL_PATTERN.test(stderr)
      const fingerprints = sandboxDenied || runnerFailed ? [] : sandboxOutputFingerprints(stderr, sandboxMode)
      // 能照抄重跑的前提是文件还在：没干净跑完、或看着像被拦下，就留着（回收交给 sweep）。
      const kept = args.keep === true || args.keep === 'true' || sandboxDenied || runnerFailed || crashed || looksDenied || fingerprints.length > 0
      if (!kept) remove(file)
      const hostRestriction = sandboxMode === 'danger-full-access'
      const sandboxNotes = fingerprints.length > 0
        ? [
            `[${hostRestriction ? 'host' : 'sandbox'}: command output matches a known ${hostRestriction ? 'host' : `${sandboxMode} sandbox`} restriction (${fingerprints.map(({ reason }) => reason).join('; ')})]`,
            ...fingerprints.map(({ hint }) => `[hint: ${hint}]`),
          ]
        : []
      const text = render(result, file, kept, sandboxNotes)
      const handoffRelevant = (sandboxDenied || looksDenied) && fingerprints.length === 0
      return {
        text:
          handoffRelevant
            ? `${text}\n${handoff(file, command, sandbox, sandboxDenied, sandboxMode)}`
            : text,
      }
    },
  })
}
