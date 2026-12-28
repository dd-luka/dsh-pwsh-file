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
 * 超时/取消、输出截断与 spill 全部沿用官方行为。提权也不自己开洞：`sandbox_permissions`
 * 走宿主 `ctx.approval` 问用户一次，拿到 `allowed-once` 才把它作为已批准的 mode 传给
 * `sandboxPolicy.resolve`——与内置 pwsh 的提权完全同一条路。
 * 脚本在自己的文件里，`param()` 回到第 1 行，退出码用 `exit $LASTEXITCODE` 透传。
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

const SCRIPT_ROOT = path.join(tmpdir(), 'dsh-pwsh-file')
const MAX_SCRIPT_BYTES = 4 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 300000
const MAX_TIMEOUT_MS = 1800000

/** 可申请的提权目标，与内置 pwsh 的 `sandbox_permissions` 同词表。read-only 不是提权，不接受。 */
const ESCALATION_MODES = ['workspace-write', 'danger-full-access']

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

/**
 * 内置 pwsh 工具同一套结果词汇：stdout、[stderr] 段、然后是状态标记。
 * 脚本路径行按需给：保留时必给（用户要拿它去重跑），跑坏时也给（要照它读脚本）；
 * 干净成功且文件已删，路径没用处，就不花这份 token。
 */
function render(result, file, kept, note) {
  const out = streamText(result.stdout)
  const err = streamText(result.stderr)
  let body = out
  if (err.length > 0) {
    if (body.length > 0 && !body.endsWith('\n')) body += '\n'
    body += `[stderr]\n${err}`
  }
  if (body.length === 0) body = '(no output)'

  const markers = []
  if (typeof note === 'string' && note.length > 0) markers.push(note)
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
  const approvalService = ctx.get('approval')

  const sessionCwd = (exec) => {
    try {
      const cwd = exec?.agent?.session?.header?.cwd
      return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 申请提权：需要宿主暴露 approval 服务，且当前有开着的 turn（工具执行期必然有）。
   * 返回 { mode } 表示已批准；否则返回要写进结果的那行说明。
   */
  const escalate = async (mode, justification, exec) => {
    if (approvalService === undefined) {
      return {
        outcome: 'unavailable',
        note: '[escalation unavailable: this DSH composition exposes no approval service; run this with the built-in pwsh tool and sandbox_permissions instead]',
      }
    }
    const agent = exec?.agent
    if (agent === undefined) {
      return { outcome: 'unavailable', note: '[escalation unavailable: no agent attached to this execution]' }
    }
    let outcome
    try {
      outcome = await approvalService.request({
        agent,
        toolName: 'pwsh_file',
        ...(exec?.callId === undefined ? {} : { callId: exec.callId }),
        reason: `run the PowerShell script with ${mode} instead of the session sandbox${
          justification === undefined ? '' : ` — ${justification}`
        }`,
        displayReason: {
          en: `Run this script with ${mode}, outside the current file sandbox.`,
          zh: `以 ${mode} 跑这个脚本，绕过当前文件沙箱。`,
        },
        ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
      })
    } catch (error) {
      return { outcome: 'error', note: `[escalation ask failed: ${error?.message ?? error}]` }
    }
    if (outcome === 'allowed-once') return { mode }
    return { outcome, note: `[escalation ${outcome}: running confined under the session sandbox instead]` }
  }

  ctx.tools.register({
    name: 'pwsh_file',
    description:
      'Run a PowerShell script exactly as written: the body is saved verbatim as a UTF-8 `.ps1` file and executed as that file, so there is no command-line quoting layer, no length limit, and `param()` / `using` on line 1 are legal. ' +
      'Use it over `pwsh` for multi-line or quote-heavy work; pass data in `arguments`, not in the body. ' +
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
        sandbox_permissions: {
          type: 'string',
          enum: ESCALATION_MODES,
          description:
            'The narrowest wider file sandbox for THIS call, asked of the user through the approval service; use it for a one-shot retry of the exact operation the sandbox just denied. Without a grant the script runs confined, so never request it speculatively.',
        },
        justification: {
          type: 'string',
          description:
            'Required with sandbox_permissions: one sentence for the user explaining why this exact script needs the wider access. Use the language of the user’s current request.',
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
      const requested = args.sandbox_permissions
      if (requested !== undefined && !ESCALATION_MODES.includes(requested)) {
        throw new Error(`pwsh_file: sandbox_permissions must be one of ${ESCALATION_MODES.join(', ')}`)
      }
      const justification =
        typeof args.justification === 'string' && args.justification.trim().length > 0
          ? args.justification.trim()
          : undefined
      if (requested !== undefined && justification === undefined) {
        throw new Error(
          'pwsh_file: `justification` is required with `sandbox_permissions` (the user sees it in the approval prompt)',
        )
      }

      let file
      try {
        mkdirSync(SCRIPT_ROOT, { recursive: true })
        file = path.join(SCRIPT_ROOT, `${slugify(args.name)}-${stamp()}-${process.pid}.ps1`)
        // BOM 让 Windows PowerShell 5.1 也按 UTF-8 解析；pwsh 7 忽略它。CRLF 让脚本可直接双击/手工跑。
        const text = '\ufeff' + body.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')
        writeFileSync(file, text, 'utf8')
      } catch (error) {
        throw new Error(`pwsh_file: cannot write the script file under ${SCRIPT_ROOT}: ${error?.message ?? error}`)
      }

      const call = `& ${quote(file)}${extra.length > 0 ? ' ' + extra.map(quote).join(' ') : ''}`
      const command = `${call}; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }`

      let note
      let approvedMode
      if (requested !== undefined) {
        const ask = await escalate(requested, justification, exec)
        if (ask.mode !== undefined) approvedMode = ask.mode
        else note = ask.note
      }

      let policy
      try {
        if (sandboxPolicyService !== undefined) {
          policy = sandboxPolicyService.resolve({
            ...(exec?.agent === undefined ? {} : { session: exec.agent.session }),
            ...(exec?.parent === undefined ? {} : { parent: exec.parent.token }),
            ...(approvedMode === undefined ? {} : { mode: approvedMode }),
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
      const kept = args.keep === true
      if (!kept) remove(file)
      return { text: render(result, file, kept, note) }
    },
  })

  const systemPrompt = ctx.get('systemPrompt')
  if (systemPrompt !== undefined) {
    systemPrompt.section({
      name: 'pwsh-file',
      order: 106,
      text:
        'Prefer `pwsh_file` for PowerShell: the body runs as a `.ps1` file, so escaping, length, `param()` / `using` are non-issues. Data goes in `arguments`, not the body. Short one-liners can still use `pwsh`. ' +
        'It enforces the session sandbox too: `sandbox_permissions` + `justification` asks the user for wider access for that one call — pass it on the retry of an operation the sandbox just denied.',
    })
  }
}
