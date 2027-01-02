# dsh-pwsh-file

DSH 插件：新增 `pwsh_file` 工具，把脚本正文原样写成 UTF-8（带 BOM）的 `.ps1` 再执行，命令行里只剩一个脚本路径。

## 比内置 `pwsh`

内置 `pwsh` 走 `pwsh -Command`：正文要先穿过 JSON 和命令行两层转义，前面还被拼上一段编码前缀。落盘执行后——

- 不用转义。`$`、引号、反斜杠、中文和带空格的路径按原样跑；值走 `arguments`，一个元素就是一个参数。
- 没有 ~32KB 的命令行上限。
- `param()` / `using` / `#Requires` 能待在第一行。内置的前缀用 `; ` 接在正文最前，它们就不再是第一条语句。
- 脚本正文留在时间线里，可直接点开复查，也能照抄重跑。

具体错多少见下面「实测收益」。短的单行命令仍用内置 `pwsh`。

## 比手动 `write` + `pwsh`

同样的落盘效果手工也能做（先写文件、再 `&` 调用），插件省掉的是：

- 一次工具调用代替两三次：落盘、执行，加上删文件的收尾。把删除跟执行拼在同一条命令里，失败时脚本已经没了。
- 脚本正文和它的输出落在同一条记录里，出问题看这一条就够。
- 留文件由结果决定：干净跑完当场删，非零退出 / 超时 / 被信号终止 / 疑似沙箱拦截才保留并给出绝对路径（`keep` 可强制保留）；超过 24h 的残留自动回收，不用自己挑沙箱可写的目录、也不用记着清理。
- 编码固定。内置 `write` 落的是 UTF-8 **无 BOM**（本机实测文件头没有 `EF BB BF`），`powershell.exe`（5.1）会按 GBK 解码，脚本里的中文常量直接乱码；插件固定写 BOM，5.1 和 pwsh 7 都按 UTF-8 读。

## 实测收益

Windows / PowerShell 7.7.1 / DSH 0.4.0，同一批任务两侧各跑一次，只记首轮（一次拿到预期输出才算过）：内置 `pwsh` **3/12 失败（25%）**，`pwsh_file` **0/12**。三个失败全在首条语句——`param()` 静默给出空值、`using` 直接解析错、`#Requires -Module` 被降级成注释而静默失效；短单行与常规多行两组控制两侧持平，所以省掉的是这一类错，不是普适降错。

把值直接嵌进命令串（不手工转义）时内置侧 **4 项错 3 项（75%）**：`it's $HOME` 被展开成 `it's C:\Users\HUAWEI`、反引号被当转义符吞掉，两个都是不报错的错值；同一批值走 `arguments` 全过。附带一点：内置侧解析期的中文报错必然乱码（整条 `-Command` 先解析，编码前缀还没执行），插件侧文件在执行期才解析，中文可读且带脚本路径。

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
| `script` | 脚本正文，原样写入，不转义换行、引号、`$`、反斜杠和中文路径；缺少 `script` 时也接受 `command` 作为兼容别名。 |
| `arguments` | 位置参数，一个元素就是一个参数，脚本里用 `param()` 或 `$args` 读取。 |
| `name` | 脚本文件名前缀（ASCII，最多 48 字符）。 |
| `workdir` | 工作目录；默认会话工作目录，相对路径按会话目录解析。 |
| `timeoutMs` | 超时毫秒；当前宿主默认 120000，上限由 DSH 的 shell 执行器决定；到期即终止，不会转后台。 |
| `keep` | 保留 `.ps1` 文件，默认在干净结束后删除。 |

返回 stdout、`[stderr]` 段和状态标记。只有文件确实保留时才显示 `[script: <路径> — kept]`。stderr 命中已知环境指纹（`SEC_E_NO_CREDENTIALS`、`The SSL connection could not be established`、`\\.\pipe\LOCAL\dotnet_` 或 git-bash `create signal pipe` 的 EPERM）时，追加一行 `[sandbox: …]`（`danger-full-access` 下的管道指纹显示为 `[host: …]`）和一行 `[hint: …]` 给出不动权限的规避做法，不再建议提权重跑。

## 边界

- 不做提权、不接审批服务。执行仍走 DSH 官方 shell 执行器，沙箱强制、编码前缀、`DSH_*` 环境、超时、输出截断全部沿用内置行为；检测到文件沙箱拒绝或沙箱准备失败时，保留脚本并在结果里回显一条给内置 `pwsh` 带 `sandbox_permissions` 重跑的命令，只升一级，审批仍由 DSH 本体处理；已知环境指纹只给规避提示，不建议提权。
- 子进程默认 UTF-8：调用 shell 时传 `PYTHONUTF8=1`、`PYTHONIOENCODING=utf-8`，中文 Windows 上 Python 不会把文件或重定向输出按 cp936 落盘；PowerShell 控制台编码由宿主的编码前缀固定为 UTF-8，脚本里显式写的 `encoding=` 不受影响。
- 机器执行策略是 `AllSigned` / `Signed` 时，以文件形式执行会被拒（内联不受影响），这类机器只能用内置 `pwsh`。
- 插件自包含：不读写宿主记忆条目或 `AGENTS.md`，给模型的说明随工具注册发布。完整执行链、返回格式与更多边界见 [docs/DETAIL.md](docs/DETAIL.md)。
