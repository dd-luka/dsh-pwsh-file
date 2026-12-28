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

- `keep: true` → 首行 `[script: <路径> — kept]`
- 非零退出 / 超时 / 被信号结束 / 沙箱拒绝 / 有 stderr → 首行 `[script: <路径>]`（文件已删，给路径只为照着读输出）
- 干净成功且文件已删 → 无路径行

退出码非 0 是结果不是错误，模型自行判断后续。输出过长时给出 spill 文件路径。

## 边界

- 脚本临时目录：`%TEMP%\dsh-pwsh-file\`；UTF-8 带 BOM，CRLF 换行。默认跑完删除，`keep: true` 保留。
- 执行走内置 PowerShell 执行器：沙箱模式由会话策略决定，受限模式下写盘会被拒（结果里带 `[sandbox: ...]` 标记）。
- 提权：`sandbox_permissions` + `justification` → `ctx.approval.request({agent, toolName, reason, displayReason, signal})`；返回 `allowed-once` 才算批准，随后 `sandboxPolicy.resolve({session, parent, mode})` 带上该 mode。`rejected` / `cancelled` / `unavailable` 一律照旧沙箱内跑，结果首行标 `[escalation <outcome>: running confined ...]`。宿主未暴露 approval 服务时给 `[escalation unavailable: ...]`。
- 因此提权语义与内置 `pwsh` 一致：一次调用一次审批，不缓存、不扩散到后续调用。
- 单次脚本上限 4 MiB；超时默认 300 秒，可传 `timeoutMs`（最大 1800 秒）。
