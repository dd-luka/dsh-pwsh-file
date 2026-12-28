# pwsh_file 工具

模型调用它时只写脚本本身，工具把正文落成文件再执行。实现与插件加载逻辑见 [index.js](../index.js)。

## 什么时候用

- 脚本有多行、带引号 / `$` / 反斜杠 / 中文或带空格的路径；
- 需要 `param()` 或 `using` 开头（内置工具下会报解析错误）；
- 脚本体量大，或希望脚本在会话时间线里可直接读、可复查。

短的单行命令仍可直接用内置 `pwsh`。

## 用法

```
pwsh_file
  name:    check_power
  script:  |
    param([string]$Path)
    Get-ChildItem $Path | Measure-Object -Property Length -Sum
  arguments: ["D:\\报告 2026"]
```

## 设计架构

- **注册入口**：`index.js` 导出 `inject` 与 `apply(ctx)`，`apply` 调用 `ctx.tools.register` 注册 `pwsh_file`。工具描述与参数 schema 随插件发布，是模型唯一可见的用法说明，不读取也不写入记忆条目或 `AGENTS.md`。
- **参数来源**：模型按 schema 生成 `script`、`arguments` 等 `args`；DSH 宿主另行传入 `exec` 运行时上下文（会话、取消信号等）。
- **执行链**：校验参数 → `sandboxPolicy.resolve` 解析沙箱策略 → `workingDirectory.ensure` 取会话目录并解析 `workdir` → `shellEnv.collect` 收集 `DSH_*` 环境 → 将脚本写入 `%TEMP%\dsh-pwsh-file\<name>-<stamp>-<pid>.ps1`（UTF-8 BOM、CRLF）→ 通过 `ctx.shell.resolve/execute` 执行 `& '<脚本>' '<arg>'…; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }`。
- **返回与回收**：`stdout`、`[stderr]` 与状态标记；仅当脚本文件确实保留时带 `[script: <路径> — kept]`，检测到沙箱拒绝时附带内置 `pwsh` 的重跑命令。干净结束立即删除脚本，超时/失败/拒绝时保留，并在下次调用前清理超过 24 小时的残留。
- **模型开销**：工具描述与参数 schema 随每次模型请求发送并计入输入 token，因此工具说明保持简短。

## 参数

- `script`：必填，非空，UTF-8 编码后不超过 4 MiB；原文写入，不做任何转义。
- `arguments`：字符串数组；每个元素变成独立的 PowerShell 单引号字面量（内部的 `'` 翻倍），脚本里按位置读取。
- `name`：ASCII 文件名前缀，最多 48 字符；默认 `script`。
- `workdir`：默认取会话工作目录（由 `workingDirectory` 服务在需要时确保）；相对路径相对会话目录解析。
- `timeoutMs`：只在传入时校验为正数并透传给 `ctx.shell`，由 shell 执行器套用自身默认值和上限并在到期时终止；不设置工具级协作超时。
- `keep`：为 `true` 时保留脚本文件。

## 返回

```
[script: <路径> — kept]   # 仅在文件确实保留时出现
<stdout>
[stderr]
<stderr 内容>
[exit code: N]            # 非 0 退出时；另有超时 / 信号 / 沙箱状态标记
```

- 保留脚本并显示路径的条件：`keep: true`、非零退出、超时、被信号终止、执行器标记 `sandbox.denied` 或 `sandbox.runnerFailed`、输出命中沙箱拒绝措辞。
- 其余情况（包括退出码 0 但有 stderr）脚本当场删除，结果不带路径行。
- 沙箱执行器自身起不来时标 `runnerFailed`（保留脚本，但不建议以提权重跑）；文件访问被拒标 `denied`。
- 输出过长时由执行器给出 spill 文件路径；调用被取消时抛出 `AbortError`。

## 边界

- 临时目录：`%TEMP%\dsh-pwsh-file\`。文件为 UTF-8 带 BOM、CRLF；每次落盘前顺手清理超过 24 小时的 `.ps1`。已实测受限模式下子进程可读取自己的脚本（临时目录可写）。
- 执行复用 `ctx.shell`：文件沙箱、编码前缀、`DSH_*` 环境（经 `shellEnv.collect`）、取消/超时、输出截断与 spill 均沿用官方行为。沙箱策略通过 `sandboxPolicy.resolve` 按会话解析；若执行器带沙箱模式却缺少 `sandboxPolicy` 服务，插件加载时报错，不会无沙箱运行。
- 不做提权：工具参数没有 `sandbox_permissions` / `justification`，也不调用审批服务；未声明的旧参数不会被传给插件执行体。需要更宽沙箱时，改由内置 `pwsh` 走官方审批。
- 被拒后的提示：结果给出本次执行用的完整命令（`& '<脚本路径>' …; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }`），并建议用内置 `pwsh` 带 `sandbox_permissions` 与一句 `justification` 重跑；建议只升一级（`read-only` → `workspace-write` → `danger-full-access`）。已在 `danger-full-access` 时不会再建议带提权参数，只保留脚本路径。
- 拒绝识别同时看执行器的 `sandbox.denied` 标记和输出措辞（`access to the path`、`permission denied`、`operation not permitted`、`EPERM`、`[sandbox:`、`拒绝访问` 等），因为受限沙箱下常见的非终止错误只是脚本自己打印的一行拒绝文本。
- 自包含与注入：插件不读取任何宿主机运行时记忆或用户 `AGENTS.md`，也不写 `AGENTS.md`；给模型的说明只注册为工具描述，随插件出现在目标主机上。不额外注册 system prompt 段。
- 需要 `powershell.exe`（5.1）行为时，在 DSH 中把 PowerShell 执行器指向它即可，插件不指定可执行文件。
