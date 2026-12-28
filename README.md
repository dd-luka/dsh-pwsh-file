# dsh-pwsh-file

DSH 插件：给模型加一个 `pwsh_file` 工具——脚本原文先落成 `.ps1` 文件，再按「跑一个脚本文件」的方式执行。

## 解决什么

内置 `pwsh` 工具走 `pwsh -Command "<编码前缀><命令>"`，因此：

1. 脚本正文永远从第 2 行开始，`param()` / `using` 报解析错误；
2. 正文要穿过 JSON 与 PowerShell 命令行两层转义；
3. 整条命令行受 Windows 约 32KB 上限约束；
4. 想看某次执行的完整脚本，得先找到它落盘的那个文件。

`pwsh_file` 把正文作为工具参数出现一次（时间线里直接可读），插件负责写文件；命令行里只剩一个路径，转义和长度上限都不再是问题。

## 参数

| 参数 | 说明 |
| --- | --- |
| `script` | PowerShell 脚本正文，原样写：换行、引号、`$`、反斜杠、中文路径都不用转义。 |
| `arguments` | 传给脚本的位置参数，一个元素就是一个参数，脚本里用 `param()` 或 `$args` 读。 |
| `name` | 脚本文件名前缀（ASCII，≤48 字符），默认 `script`。 |
| `workdir` | 工作目录，默认取会话工作目录。 |
| `timeoutMs` | 超时毫秒，默认 300000，上限 1800000。 |
| `keep` | 跑完保留脚本文件（便于复查或手工重跑），默认删除。 |
| `sandbox_permissions` | 本次调用申请更宽的文件沙箱（`workspace-write` / `danger-full-access`）：通过宿主 approval 服务问用户一次，批准才生效。 |
| `justification` | 与 `sandbox_permissions` 配套，必填：给用户看的一句话理由。 |

结果是 stdout、`[stderr]` 段、状态标记，词汇与内置 `pwsh` 工具一致。脚本路径按需给：`keep: true` 时给 `[script: <路径> — kept]`，跑坏了（非零退出、超时、信号、沙箱拒绝或有 stderr）也给路径好照着读文件；干净成功且文件已删就不占上下文。

## 安装

CLI：

```bash
dsh plugin --profile <你的 profile> add dsh-pwsh-file              # npm
dsh plugin --profile <你的 profile> add github:dd-luka/dsh-pwsh-file  # GitHub
```

GUI：**Plugins** > **Add plugin**，填 npm 包名或仓库地址；本地开发则选仓库目录（`link:` 装法，改完源码在插件列表里关开一次即热重载）。

## 说明

- 执行复用 `ctx.shell`（内置 PowerShell 执行器），沙箱强制、输出截断与 spill、取消与超时都沿用官方实现，插件不自建第二条绕过沙箱的通道。
- 脚本写入 `%TEMP%\dsh-pwsh-file\`，UTF-8 带 BOM、CRLF；受限模式（workspace-write / read-only）只限制写入，读取照常，所以子进程能读到自己的脚本——已实测。
- 提权走的是官方那条路：`sandbox_permissions` + `justification` 调 `ctx.approval.request`，只有拿到 `allowed-once` 才把这个 mode 作为「已批准」传给 `ctx.sandboxPolicy.resolve`；被拒、被取消、无应答器（fail closed）时结果里标一行 `[escalation ...]`，脚本照旧在会话沙箱内执行。弹的是 DSH 自己的审批 UI，插件不放行任何东西。
- 需要 `powershell.exe`（5.1）行为时，把 DSH 的 PowerShell 执行器指向它即可，本插件不额外指定可执行文件。
