# dsh-pwsh-file

DSH 插件：新增 `pwsh_file` 工具，把脚本原文保存成 `.ps1` 文件后执行。

## 为什么

内置 `pwsh` 通过 `pwsh -Command` 运行，多行脚本、引号转义和约 32KB 的命令行上限都会碍事，`param()` / `using` 也不能待在第一行。本插件把正文原样落盘，命令行只传脚本路径和参数，并把脚本保留在时间线里供复查。

## 设计架构

`index.js` 在 `apply(ctx)` 中通过 `ctx.tools.register` 注册 `pwsh_file`：模型按 schema 传入 `args`，宿主传入 `exec` 运行时上下文，插件把脚本落盘后经 `ctx.shell` 执行并返回结果。说明随工具注册发布，不读写宿主记忆或 `AGENTS.md`；完整执行链与边界见 [docs/DETAIL.md](docs/DETAIL.md)。

## 安装

CLI：

```bash
dsh plugin --profile <你的 profile> add dsh-pwsh-file              # npm
dsh plugin --profile <你的 profile> add github:dd-luka/dsh-pwsh-file  # GitHub
```

GUI：**Plugins** > **Add plugin**，填 npm 包名或仓库地址；本地开发选仓库目录。

## 用法

| 参数 | 说明 |
| --- | --- |
| `script` | 脚本正文，原样写入，不转义换行、引号、`$`、反斜杠和中文路径。 |
| `arguments` | 位置参数，一个元素就是一个参数，脚本里用 `param()` 或 `$args` 读取。 |
| `name` | 脚本文件名前缀（ASCII，最多 48 字符）。 |
| `workdir` | 工作目录；默认会话工作目录，相对路径按会话目录解析。 |
| `timeoutMs` | 超时毫秒；默认值和上限由 DSH 的 shell 执行器决定。 |
| `keep` | 保留 `.ps1` 文件，默认在干净结束后删除。 |

返回 stdout、`[stderr]` 段和状态标记。只有文件确实保留时（`keep: true`、非零退出、超时、被信号终止或疑似被沙箱拦截）才显示 `[script: <路径> — kept]`。本插件不提供提权；检测到文件沙箱拒绝时，结果会给出用内置 `pwsh` 的 `sandbox_permissions` 重跑的命令，审批仍由 DSH 本体处理。

插件自包含：不读取也不写入记忆条目或 `AGENTS.md`，给模型的说明随工具描述发布。详细边界与实现说明见 [docs/DETAIL.md](docs/DETAIL.md)。
