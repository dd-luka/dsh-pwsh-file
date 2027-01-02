import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { apply } from '../index.js'

const sessionExec = () => ({
  signal: new AbortController().signal,
  agent: { session: { header: { cwd: 'C:\\work' } } },
})

function buildTool({ mode = 'workspace-write', onExecute } = {}) {
  let tool
  const ctx = {
    shell: {
      sandboxMode: mode,
      resolve: (request) => ({
        ...request,
        workdir: request.workdir ?? 'C:\\work',
        timeoutMs: request.timeoutMs ?? 30000,
        onExpiry: 'kill',
        stdoutMaxBytes: 65536,
        sandboxPolicy: request.sandboxPolicy,
      }),
      execute: async (spec) => onExecute(spec),
    },
    tools: {
      register(def) {
        tool = def
      },
    },
    get(name) {
      if (name === 'sandboxPolicy') return { resolve: () => ({ mode, workspaceRoot: 'C:\\work' }) }
      return undefined
    },
    shellEnv: { collect: () => ({}) },
  }
  apply(ctx)
  return tool
}

function runResult({
  stdout = '',
  stderr = '',
  exitCode = 0,
  sandbox = { mode: 'workspace-write', denied: false },
  timedOut = false,
  timeoutMs = 30000,
} = {}) {
  return {
    result: async () => ({
      exitCode,
      signal: null,
      timedOut,
      aborted: false,
      timeoutMs,
      stdout: { text: stdout, truncated: false },
      stderr: { text: stderr, truncated: false },
      sandbox,
    }),
  }
}

function keptPath(text) {
  const match = text.match(/^\[script: (.*) — kept\]$/m)
  assert.ok(match, `missing kept-script header in:\n${text}`)
  return match[1]
}

function cleanup(file) {
  if (file !== undefined) rmSync(file, { force: true })
}

test('schema requires script and description explicitly names the script argument', () => {
  const tool = buildTool({ onExecute: async () => runResult() })
  assert.deepEqual(tool.parameters.required, ['script'])
  assert.match(tool.description, /Pass the script body in the `script` argument \(not `command`\)\./)
  assert.match(tool.parameters.properties.script.description, /^Required\./)
})

test('missing script fails when neither script nor command is supplied', async () => {
  const tool = buildTool({ onExecute: async () => runResult() })
  await assert.rejects(
    tool.execute({}, sessionExec()),
    /pwsh_file: `script` is required and must be a non-empty PowerShell body \(or pass `command` as an alias\)/,
  )
})

test('command is accepted as an alias when script is missing', async () => {
  let file
  try {
    const tool = buildTool({ onExecute: async () => runResult({ stdout: 'ok' }) })
    const out = await tool.execute({ command: 'Write-Output hi', keep: true }, sessionExec())
    file = keptPath(out.text)
    assert.equal(readFileSync(file, 'utf8'), '\ufeffWrite-Output hi')
  } finally {
    cleanup(file)
  }
})

test('script takes precedence over command when both are supplied', async () => {
  let file
  try {
    const tool = buildTool({ onExecute: async () => runResult() })
    const out = await tool.execute(
      { script: 'Write-Output from-script', command: 'Write-Output from-command', keep: true },
      sessionExec(),
    )
    file = keptPath(out.text)
    assert.equal(readFileSync(file, 'utf8'), '\ufeffWrite-Output from-script')
  } finally {
    cleanup(file)
  }
})

test('timeout marker tells the model how to raise the limit', async () => {
  let file
  try {
    const tool = buildTool({
      onExecute: async () => runResult({ exitCode: 1, timedOut: true, timeoutMs: 120000 }),
    })
    const out = await tool.execute({ script: 'Start-Sleep 999' }, sessionExec())
    file = keptPath(out.text)
    assert.match(out.text, /\[timed out after 120000ms — pass a larger timeoutMs to avoid this\]/)
  } finally {
    cleanup(file)
  }
})

test('timeoutMs schema documents the default and kill behavior', () => {
  const tool = buildTool({ onExecute: async () => runResult() })
  assert.match(tool.parameters.properties.timeoutMs.description, /120000/)
  assert.match(tool.parameters.properties.timeoutMs.description, /killed/)
})

test('happy path writes BOM file, quotes arguments, and deletes the script without keep', async () => {
  let spec
  const tool = buildTool({
    onExecute: async (received) => {
      spec = received
      return runResult({ stdout: 'ok' })
    },
  })
  const out = await tool.execute({ script: 'param([string]$x)\n"$x"', arguments: ["a'b", 'C:\\a b'] }, sessionExec())
  assert.equal(out.text, 'ok')
  const path = spec.command.match(/^& '([^']+)'/)?.[1]
  assert.ok(path)
  assert.equal(spec.command, `& '${path}' 'a''b' 'C:\\a b'; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }`)
  assert.deepEqual(spec.env, { PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' })
  assert.equal(existsSync(path), false)
})

test('curly single quotes in arguments are doubled', async () => {
  let spec
  const tool = buildTool({
    onExecute: async (received) => {
      spec = received
      return runResult()
    },
  })
  const arg = 'a\u2018b\u2019c\u201ad\u201be'
  await tool.execute({ script: 'param([string]$x) $x', arguments: [arg] }, sessionExec())
  assert.ok(spec.command.includes("'a\u2018\u2018b\u2019\u2019c\u201a\u201ad\u201b\u201be'"))
})

test('keep: true preserves the UTF-8 BOM and script body verbatim', async () => {
  let file
  try {
    const tool = buildTool({
      onExecute: async (spec) => {
        file = spec.command.match(/^& '([^']+)'/)?.[1]
        return runResult({ stdout: 'ok' })
      },
    })
    const out = await tool.execute({ script: 'param([string]$x)\n"$x"\n', keep: true }, sessionExec())
    file = keptPath(out.text)
    const bytes = readFileSync(file)
    assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf])
    const content = readFileSync(file, 'utf8')
    assert.equal(content, '\ufeffparam([string]$x)\n"$x"\n')
  } finally {
    cleanup(file)
  }
})

test('sandbox preparation exception keeps the script and returns danger-full-access retry command', async () => {
  let file
  try {
    let spec
    const message =
      'sandbox-local: windows-acl workspace grant failed: Win32Error: SetNamedSecurityInfoW failed (Win32 5): grantWrite(D:\\Green\\ChatTrace). The command did not run; check that the current user can change permissions on the workspace and temp directories, or run with danger-full-access.'
    const tool = buildTool({
      mode: 'workspace-write',
      onExecute: async (received) => {
        spec = received
        throw new Error(message)
      },
    })
    const out = await tool.execute({ script: 'Write-Output hi' }, sessionExec())
    file = keptPath(out.text)
    assert.ok(existsSync(file))
    assert.match(out.text, /\[stderr\]/)
    assert.ok(out.text.includes(message))
    assert.match(out.text, /\[sandbox: the sandbox runner itself failed under workspace-write mode — the command did not run; this is a sandbox problem, not a command failure\]/)
    assert.match(out.text, /The workspace-write file sandbox failed before the command could run: this plugin never escalates/)
    assert.match(out.text, /call the built-in `pwsh` tool with sandbox_permissions="danger-full-access"/)
    assert.ok(out.text.includes(spec.command))
  } finally {
    cleanup(file)
  }
})

test('SandboxUnavailableError keeps the script and returns the retry command', async () => {
  let file
  try {
    const tool = buildTool({
      mode: 'workspace-write',
      onExecute: async () => {
        const error = new Error(
          'sandbox mode "workspace-write" is requested but no sandbox backend is usable on this host; refusing to run the command unconfined.',
        )
        error.name = 'SandboxUnavailableError'
        throw error
      },
    })
    const out = await tool.execute({ script: 'Write-Output hi' }, sessionExec())
    file = keptPath(out.text)
    assert.ok(existsSync(file))
    assert.match(out.text, /\[sandbox: the sandbox runner itself failed under workspace-write mode/)
    assert.match(out.text, /call the built-in `pwsh` tool with sandbox_permissions="danger-full-access"/)
  } finally {
    cleanup(file)
  }
})

test('sandbox preparation exception under read-only suggests workspace-write', async () => {
  let file
  try {
    const tool = buildTool({
      mode: 'read-only',
      onExecute: async () => {
        throw new Error('sandbox-local: ACL grant failed')
      },
    })
    const out = await tool.execute({ script: 'Write-Output hi' }, sessionExec())
    file = keptPath(out.text)
    assert.ok(existsSync(file))
    assert.match(out.text, /call the built-in `pwsh` tool with sandbox_permissions="workspace-write"/)
  } finally {
    cleanup(file)
  }
})

test('sandbox preparation exception under danger-full-access does not suggest escalation', async () => {
  let file
  try {
    const tool = buildTool({
      mode: 'danger-full-access',
      onExecute: async () => {
        throw new Error('sandbox-pwsh: runner failed before spawn')
      },
    })
    const out = await tool.execute({ script: 'Write-Output hi' }, sessionExec())
    file = keptPath(out.text)
    assert.ok(existsSync(file))
    assert.doesNotMatch(out.text, /sandbox_permissions/)
    assert.match(out.text, /No wider file-sandbox mode is available to retry under; inspect the path and permissions\. The script is kept at /)
  } finally {
    cleanup(file)
  }
})

test('non-sandbox preparation errors still delete the script and throw', async () => {
  let file
  try {
    const tool = buildTool({
      onExecute: async (spec) => {
        file = spec.command.match(/^& '([^']+)'/)?.[1]
        throw new Error('spawn ENOENT')
      },
    })
    await assert.rejects(tool.execute({ script: 'Write-Output hi' }, sessionExec()), /pwsh_file: the run failed: spawn ENOENT/)
    assert.equal(existsSync(file), false)
  } finally {
    cleanup(file)
  }
})

test('script output denial still appends the built-in pwsh retry handoff', async () => {
  let file
  try {
    const tool = buildTool({
      mode: 'workspace-write',
      onExecute: async () =>
        runResult({
          exitCode: 1,
          stderr: 'Access to the path is denied.',
          sandbox: { mode: 'workspace-write', denied: false },
        }),
    })
    const out = await tool.execute({ script: 'Write-Output hi' }, sessionExec())
    file = keptPath(out.text)
    assert.ok(existsSync(file))
    assert.match(out.text, /call the built-in `pwsh` tool with sandbox_permissions="danger-full-access"/)
  } finally {
    cleanup(file)
  }
})

test('known TLS and pipe fingerprints under a restricted sandbox get a marker and hint without escalation', async () => {
  const cases = [
    { stderr: 'curl: (35) schannel: AcquireCredentialsHandle failed: SEC_E_NO_CREDENTIALS', hint: /http\.sslBackend=openssl/ },
    { stderr: 'The SSL connection could not be established, see inner exception.', hint: /urllib/ },
    { stderr: String.raw`Access to the path '\\.\pipe\LOCAL\dotnet_abc' is denied.`, hint: /Avoid piping or redirecting/ },
  ]
  for (const { stderr, hint } of cases) {
    let file
    try {
      const tool = buildTool({
        mode: 'workspace-write',
        onExecute: async () =>
          runResult({ exitCode: 1, stderr, sandbox: { mode: 'workspace-write', denied: false } }),
      })
      const out = await tool.execute({ script: 'Write-Output hi' }, sessionExec())
      file = keptPath(out.text)
      assert.ok(existsSync(file))
      assert.match(out.text, /\[sandbox: command output matches a known workspace-write sandbox restriction/)
      assert.match(out.text, /\[hint: /)
      assert.match(out.text, hint)
      assert.doesNotMatch(out.text, /sandbox_permissions/)
    } finally {
      cleanup(file)
    }
  }
})

test('a known fingerprint under read-only gets a hint without escalation', async () => {
  let file
  try {
    const tool = buildTool({
      mode: 'read-only',
      onExecute: async () =>
        runResult({
          exitCode: 1,
          stderr: 'The SSL connection could not be established',
          sandbox: { mode: 'read-only', denied: false },
        }),
    })
    const out = await tool.execute({ script: 'Write-Output hi' }, sessionExec())
    file = keptPath(out.text)
    assert.match(out.text, /\[sandbox: command output matches a known read-only sandbox restriction/)
    assert.match(out.text, /\[hint: /)
    assert.doesNotMatch(out.text, /sandbox_permissions/)
  } finally {
    cleanup(file)
  }
})

test('pipe fingerprint under danger-full-access is reported as a host restriction', async () => {
  let file
  try {
    const tool = buildTool({
      mode: 'danger-full-access',
      onExecute: async () =>
        runResult({
          exitCode: 1,
          stderr: String.raw`Access to the path '\\.\pipe\LOCAL\dotnet_abc' is denied.`,
          sandbox: { mode: 'danger-full-access', denied: false },
        }),
    })
    const out = await tool.execute({ script: 'Write-Output hi' }, sessionExec())
    file = keptPath(out.text)
    assert.match(out.text, /\[host: command output matches a known host restriction \(named pipe access denied \(EPERM\)\)\]/)
    assert.match(out.text, /\[hint: Avoid piping or redirecting/)
    assert.doesNotMatch(out.text, /\[sandbox:/)
    assert.doesNotMatch(out.text, /sandbox_permissions/)
  } finally {
    cleanup(file)
  }
})

test('git bash signal pipe error is recognized', async () => {
  let file
  try {
    const tool = buildTool({
      mode: 'workspace-write',
      onExecute: async () =>
        runResult({
          exitCode: 1,
          stderr: "sh.exe: *** fatal error - couldn't create signal pipe, Win32 error 5",
          sandbox: { mode: 'workspace-write', denied: false },
        }),
    })
    const out = await tool.execute({ script: 'git credential fill' }, sessionExec())
    file = keptPath(out.text)
    assert.match(out.text, /named pipe access denied \(EPERM\)/)
    assert.match(out.text, /\[hint: Avoid piping or redirecting/)
    assert.doesNotMatch(out.text, /sandbox_permissions/)
  } finally {
    cleanup(file)
  }
})

test('fingerprints are not attributed to the sandbox under danger-full-access', async () => {
  let file
  try {
    const tool = buildTool({
      mode: 'danger-full-access',
      onExecute: async () =>
        runResult({
          exitCode: 1,
          stderr: 'The SSL connection could not be established',
          sandbox: { mode: 'danger-full-access', denied: false },
        }),
    })
    const out = await tool.execute({ script: 'Write-Output hi' }, sessionExec())
    file = keptPath(out.text)
    assert.doesNotMatch(out.text, /\[sandbox:/)
    assert.doesNotMatch(out.text, /sandbox_permissions/)
  } finally {
    cleanup(file)
  }
})

test('fingerprint wording in stdout alone is not attributed to the sandbox', async () => {
  const tool = buildTool({
    onExecute: async () => runResult({ exitCode: 0, stdout: 'log line: SEC_E_NO_CREDENTIALS' }),
  })
  const out = await tool.execute({ script: 'Write-Output hi' }, sessionExec())
  assert.doesNotMatch(out.text, /\[sandbox:/)
  assert.doesNotMatch(out.text, /sandbox_permissions/)
})

// 回归：脚本自己在 stdout 打印一行拒绝措辞（查日志、看别的命令输出）不算沙箱拒绝。
test('denial wording in stdout alone is not treated as a sandbox block', async () => {
  const tool = buildTool({
    onExecute: async () =>
      runResult({
        exitCode: 0,
        stdout: 'info: previous run logged "Access to the path is denied." and Permission denied for /tmp/x',
      }),
  })
  const out = await tool.execute({ script: 'Get-Content log.txt' }, sessionExec())
  assert.doesNotMatch(out.text, /sandbox_permissions/)
  assert.doesNotMatch(out.text, /\[script: /)
})

// 与内置 pwsh 同形的拒绝标记：宿主改文案时这里先红。
test('executor-proven denial renders the host marker verbatim', async () => {
  let file
  try {
    const tool = buildTool({
      onExecute: async () => runResult({ exitCode: 1, stderr: 'x', sandbox: { mode: 'workspace-write', denied: true } }),
    })
    const out = await tool.execute({ script: 'Set-Content f x' }, sessionExec())
    file = keptPath(out.text)
    assert.ok(existsSync(file))
    assert.match(out.text, /\[sandbox: file access denied under workspace-write mode\]/)
    assert.match(out.text, /Blocked by the workspace-write file sandbox: this plugin never escalates/)
  } finally {
    cleanup(file)
  }
})

// 「sandbox」字样出现在消息中间时不能当作沙箱起不来。
test('mid-line sandbox wording is not a preparation failure', async () => {
  let file
  try {
    const tool = buildTool({
      onExecute: async (spec) => {
        file = spec.command.match(/^& '([^']+)'/)?.[1]
        throw new Error('spawn failed: note [sandbox: ignored] was in the env dump')
      },
    })
    await assert.rejects(tool.execute({ script: 'Write-Output hi' }, sessionExec()), /pwsh_file: the run failed: spawn failed/)
    assert.equal(existsSync(file), false)
  } finally {
    cleanup(file)
  }
})

// 取消不是失败：错误原样抛出（name=AbortError），脚本删掉。
test('cancellation keeps AbortError instead of a run failure', async () => {
  let file
  try {
    const tool = buildTool({
      onExecute: async (spec) => {
        file = spec.command.match(/^& '([^']+)'/)?.[1]
        const error = new Error('This operation was aborted')
        error.name = 'AbortError'
        throw error
      },
    })
    await assert.rejects(
      tool.execute({ script: 'Start-Sleep 5' }, sessionExec()),
      (received) => received.name === 'AbortError' && !/the run failed/.test(received.message),
    )
    assert.equal(existsSync(file), false)
  } finally {
    cleanup(file)
  }
})

test('string-shaped stdout still reaches the model', async () => {
  const tool = buildTool({
    onExecute: async () => ({
      result: async () => ({
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        timeoutMs: 30000,
        stdout: 'plain string',
        stderr: '',
        sandbox: { mode: 'workspace-write', denied: false },
      }),
    }),
  })
  const out = await tool.execute({ script: 'Write-Output plain' }, sessionExec())
  assert.equal(out.text, 'plain string')
})

test('relative workdir without a session directory is refused', async () => {
  const tool = buildTool({ onExecute: async () => runResult() })
  await assert.rejects(
    tool.execute({ script: 'Get-Location', workdir: 'sub' }, { signal: new AbortController().signal }),
    /pwsh_file: `workdir` must be an absolute path when the session has no working directory/,
  )
})
