# pwsh_file 工具

模型调用它时只写脚本本身，工具替它落地成文件再执行。

## 什么时候用

- 脚本有多行、带引号 / `$` / 反斜杠 / 中文或带空格的路径；
- 需要 `param()` 或 `using` 开头（内置工具下这会报解析错误）；
- 脚本体量大，或希望这段脚本在会话时间线里能直接读、能复查。

短的单行命令仍可直接用内置 `pwsh` 工具。

## 用法

```
pwsh_file
  name:    check_power
  script:  |
    param([string]$Path)
    Get-ChildItem $Path | Measure-Object -Property Length -Sum
  arguments: ["D:\\报告 2026"]
```

`script` 原样落盘，不做任何转义；`arguments` 的每个元素是一个独立参数，脚本里按位置读取。

## 返回

```
<stdout>
[stderr]
<stderr 内容>
[exit code: N]        # 仅在非 0 退出 / 超时 / 被信号结束时出现
```

脚本路径行按需出现，干净成功不占上下文：

- `keep: true`，或这次没干净跑完（非零退出 / 超时 / 被信号结束 / 沙箱拒绝 / 输出里有被拦下的措辞）→ 首行 `[script: <路径> — kept]`，文件留在原地
- 只是有 stderr、退出码仍为 0 且没被拦 → 首行 `[script: <路径>]`（文件已删，给路径只为照着读输出）
- 干净成功且文件已删 → 无路径行

退出码非 0 是结果不是错误，模型自行判断后续。输出过长时给出 spill 文件路径。

## 边界

- 脚本临时目录：`%TEMP%\dsh-pwsh-file\`；UTF-8 带 BOM，CRLF 换行。默认跑完删除，`keep: true` 保留。
- 执行走内置 PowerShell 执行器，沙箱模式由会话策略决定。实测：受限模式下写工作区外的路径，拒绝通常只是脚本里的一行 `Access to the path '…' is denied.`（PowerShell 非终止错误，脚本继续跑、退出码 0），执行器不会标 `[sandbox: …]`；那个标记是 runner 自身起不来时才出现。
- 本插件不做提权：参数表里已经没有 `sandbox_permissions` / `justification`，一次调用也不弹审批。老写法传进来会被宿主当作未声明属性丢掉，脚本照旧在会话沙箱内跑（已实测：不报错，也绝不静默提权）。
- 所以「被沙箱拦下」认两条：执行器的 `sandbox.denied` / `runnerFailed` 标记，以及输出文本里的 `Access to the path …`、`is denied`、`Permission denied`、`拒绝访问` 一类措辞。命中任一条即保留脚本并追加出路。
- 被拦后的出路在结果里给全：两行说明（当前沙箱模式、建议只往上走一级），随后一行是本次执行的完整命令串（`& '<脚本路径>' …; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }`）。照它调用内置 `pwsh` 工具并带 `sandbox_permissions` + `justification`，走本体那张官方审批卡片；语义与内置工具一致——一次调用一次审批，不缓存、不扩散到后续调用。
- 保留下来的脚本靠下次调用清理：每次落盘前扫掉 `%TEMP%\dsh-pwsh-file\` 下超过 24 小时的 `.ps1`。
- 单次脚本上限 4 MiB；超时默认 300 秒，可传 `timeoutMs`（最大 1800 秒）。
