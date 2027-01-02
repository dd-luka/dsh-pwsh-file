# pwsh_file 工具

模型调用它时只写脚本本身，工具把正文落成文件再执行。实现见 [index.js](../index.js)。

## 什么时候用

- 脚本多行，或带引号 / `$` / 反斜杠 / 中文空格路径；
- 需要 `param()` / `using` / `#Requires` 开头：宿主给内置 `pwsh` 拼的编码前缀用 `; ` 接在正文最前（`dsh-pwsh-local/src/index.ts` 的 `ENCODING_PREAMBLE`），它们就不再是第一条语句——`param()` 退化成命令调用、`using` 报解析错、`#Requires` 变成普通注释；
- 脚本体量大，或希望它留在时间线里可直接点开复查。

短的单行命令仍用内置 `pwsh`。语法错误两侧行号都对得上（宿主特意让前缀挤在第 1 行就是为了保行号）；插件额外给出脚本绝对路径并保留文件。

## 用法

```
pwsh_file
  name:    check_power
  script:  |
    param([string]$Path)
    Get-ChildItem $Path | Measure-Object -Property Length -Sum
  arguments: ["D:\\报告 2026"]
```

## 实现

- `apply(ctx)` 经 `ctx.tools.register` 注册 `pwsh_file`，`exec` 运行时上下文由宿主传入。给模型的说明只走工具描述与 schema，不读写记忆条目或 `AGENTS.md`，也不追加 system prompt 段；这两段每次请求都计入输入 token，所以保持短。
- 链路：校验参数 → `sandboxPolicy.resolve` 解析会话沙箱策略 → `workingDirectory.ensure` 取会话目录并解析 `workdir` → `shellEnv.collect` 收 `DSH_*` 环境，并传 `PYTHONUTF8=1` / `PYTHONIOENCODING=utf-8` 让子进程默认用 UTF-8 → 写入 `%TEMP%\dsh-pwsh-file\<name>-<stamp>-<pid>.ps1`（UTF-8 BOM，正文换行保持原样）→ `ctx.shell.resolve/execute` 跑 `& '<脚本>' '<arg>'…; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }`。
- 文件沙箱、编码前缀、取消/超时、输出截断与 spill 全部复用 `ctx.shell`，沿用官方行为。若执行器带沙箱模式却缺 `sandboxPolicy` 服务，加载即报错，不会裸跑。
- `script` 必填非空、UTF-8 不超过 4 MiB；缺少 `script` 时也接受 `command` 作为兼容别名（两者同传时 `script` 优先）。`arguments` 每个元素转成独立的 PowerShell 单引号字面量（ASCII `'` 和弯单引号都翻倍）。`keep` 认 `true` 和字符串 `"true"`（宿主不按类型校验）。`timeoutMs` 只校验正数后透传，上限由执行器决定（当前宿主默认 120000ms）；到期即终止（执行器默认 `onExpiry: kill`），不像内置 `pwsh` 那样晋升成后台 job。

## 返回

stdout、`[stderr]` 段和状态标记，排布与内置一致：`[head, body, ...markers]`，退出标记始终在末尾。超时且被强杀时 `[timed out after Nms — pass a larger timeoutMs to avoid this]` 与 `[exit code: 1]` 会同时出现，宿主 `dsh-tool-pwsh/src/render.ts:72-80` 就是这个顺序，不是重复报错。

`[exit code: N]` 取脚本里最后一条原生命令的退出码（靠尾部 `exit $LASTEXITCODE` 透传）；内置不做这层透传，同一段代码里中途失败的原生命令两侧可能一红一绿。

`[script: <路径> — kept]` 只在文件确实保留时出现：`keep` 为真、非零退出、超时、被信号终止、执行器标记 `sandbox.denied` 或 `sandbox.runnerFailed`、stderr 命中拒绝措辞或已知沙箱输出指纹、沙箱准备阶段抛异常（如 ACL 授权失败）。其余情况（含退出码 0 但有 stderr）当场删除。调用被取消按 `AbortError` 原样抛出并先删脚本，不会被写成「运行失败」。输出过长时执行器给出 spill 路径，结果追加 `[output truncated; full output: <路径>]`。

受限沙箱（`read-only` / `workspace-write`）下，stderr 命中 `SEC_E_NO_CREDENTIALS`、`The SSL connection could not be established`、`\\.\pipe\LOCAL\dotnet_` 或 git-bash `create signal pipe` 的 EPERM 时，结果追加一行 `[sandbox: command output matches a known <mode> sandbox restriction (...)]` 和对应 `[hint: ...]` 规避提示；管道指纹在 `danger-full-access` 下以 `[host: command output matches a known host restriction (...)]` 归因，TLS 指纹不在 `danger-full-access` 下归因。指纹命中时不建议提权重跑。

## 边界

- 不做提权：参数里没有 `sandbox_permissions` / `justification`，也不调审批服务（宿主不按 schema 过滤，多传进来插件也不读）。检测到文件沙箱拒绝或准备失败时，结果给出本次执行的完整命令并建议用内置 `pwsh` 带 `sandbox_permissions` 重跑，只升一级（`read-only` → `workspace-write` → `danger-full-access`）；已在最高档就只留脚本路径。已知环境指纹（TLS/管道 EPERM）命中时只给 `[hint: ...]` 规避提示，不附加提权重跑建议。
- 拒绝措辞和已知指纹只看 **stderr**（`access to the path`、`access is denied`、`permission denied`、`operation not permitted`、`EPERM`、`拒绝访问`、`访问被拒绝`；以及 `SEC_E_NO_CREDENTIALS`、`The SSL connection could not be established`、`\\.\pipe\LOCAL\dotnet_`、`couldn't create signal pipe` / `create signal pipe, Win32 error 5`）：受限沙箱下脚本自身抛的非终止错误记录落 stderr，而 stdout 里同样的措辞常常只是脚本在打印别人的日志，据此建议提权是假警报。TLS 指纹只在受限沙箱下归因，管道 EPERM 指纹在 `danger-full-access` 下按 `[host: ...]` 归因；这是措辞启发式，脚本自己打印这些字符串也会被误标。
- 编码：PowerShell 控制台输出编码由宿主 `ENCODING_PREAMBLE` 固定为 UTF-8；本插件另传 `PYTHONUTF8=1`、`PYTHONIOENCODING=utf-8`，避免中文 Windows 上 Python 按 cp936 写文件或重定向输出；脚本里显式写的 `encoding=` 不受影响。
- 准备阶段异常优先按错误名 `SandboxUnavailableError` / `SandboxPreparationError` 识别；再按 `SANDBOX_PREP_PATTERN` 认消息行首的 `sandbox…:`、`sandbox mode `、`workspace grant failed`、`windows-acl` 等前缀。正文或日志里出现这些词不算「命令没跑起来」。
- 两个沙箱标记是从宿主抄来的字面量（`dsh-tool-pwsh/src/render.ts:66` 的 `sandboxDenialMarker`、`:129` 的 runner-failed），本插件不依赖 `@deepseek-ai/dsh-sandbox`；宿主改文案需同步到这里，`test/index.test.mjs` 有断言会先红。
- 每次落盘前清理超过 24 小时的 `.ps1`；已实测受限模式下子进程能读自己的脚本（临时目录可写）。
- 以文件形式执行就受机器执行策略约束：本机实测 `RemoteSigned` 下本地新建脚本无下载标记、直接可跑；若被设为 `AllSigned` / `Signed`，脚本文件会被拒（报 “execution of scripts from a file is not permitted” / `UnauthorizedAccess`），而 `-Command` 内联不受影响——这类机器请改用内置 `pwsh`。
- 需要 `powershell.exe`（5.1）行为时，在 DSH 里把 PowerShell 执行器指向它即可，插件不指定可执行文件。
