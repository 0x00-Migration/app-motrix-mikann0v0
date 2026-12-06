# Motrix for Dopame OS

把 [agalwood/Motrix](https://github.com/agalwood/Motrix) 迁进 Dopame OS：下载核心 aria2 1.37.0 随包带上，网页前端 + 薄后端一起打包，在干净环境只装应用即可使用。


## 安装与启动

- 安装包：`acdev build` 生成的 `.acde/`（每次 push 的 CI Artifacts 里也有）。本机实测 `acdev install .` 成功，安装到 `~/.local/share/acde/packages/motrix`；验收环境可直接安装同一个包。
- 打开：在 Dopame OS 应用启动器里点「Motrix 下载管理器」；开发机可用 `acdev dev`，装了 Dopame 桌面包后用 `acdev dev --desktop dopame`。
- 不需要现场安装服务、不需要手动补依赖或敲命令、不需要配置文件；应用首次启动即可用，下载目录、设置与 `aria2.session` 会自动创建在应用数据目录。
- 应用数据写在 `ACDE_APP_DATA`（见下「服务」一节），不写安装目录；关闭后重新打开，下载设置（`settings.json`）、未完成任务（`aria2.session`）与已下载文件（`downloads/`）均保留。

## 原项目

- 地址：https://github.com/agalwood/Motrix
- 版本：Motrix 1.x 的下载核心 aria2 1.37.0（静态 musl 构建）
- 许可证：Motrix MIT（`LICENSE`）；aria2 LGPL-2.0（静态构建来自 `abcfy2/aria2-static-build` 1.37.0 release）
- 应用 ID：`motrix`，认领应用名 `motrix`

## 改了什么，为什么

| 改动 | 原因 |
| --- | --- |
| `server.ts` 管理随包 `aria2c` 子进程，随机高端口绑定 `127.0.0.1` 的 JSON-RPC | 后端本身不开 TCP 端口；aria2 是只支持 TCP 的服务，按规则绑回环空闲端口，由同源 `/api/rpc` 转发，页面不接触端口 |
| 子进程清空 `http_proxy` / `https_proxy` / `all_proxy` / `no_proxy` | acdev 会把代理变量传给后端；aria2 解析不了这些格式会报错 |
| 不用 `net.listen(0)` 取端口 | acdev 把所有 `listen` 改写成 AF_UNIX，返回的端口是 0；改为随机高端口 + 重试 |
| `/api/file` 只服务应用数据目录 `downloads/` 下的文件，带路径校验 | 「打开文件」功能需要在应用内拿到下载结果，同时避免任意路径读取 |
| 前端为自写页面（原生控件 + `aria-label`） | 原项目是 Electron 桌面应用，渲染层按规则改成 Dopame 页面 |

## 服务

- **随包带的**：`public/bin/aria2c-linux-amd64`（验收用，静态 ELF，13.4 MB）、`public/bin/aria2c-macos-arm64`（本机开发）。
- **现场安装的**：无。下载目标由使用者指定；验收可联网，离线跑 e2e 时由 `e2e/motrix.e2e.ts` 临时起本地测试 HTTP 服务。
- **通信**：页面同源 `fetch('/api/rpc')` → 后端 → aria2 JSON-RPC（`127.0.0.1:<随机端口>`）；文件通过 `/api/file?path=...` 从应用数据目录回传。

## 核心功能怎么验

1. 在「下载链接」填入 `http(s)` 地址，点「添加下载」 → 任务出现在列表，显示百分比、已下载/总量、实时速度（e2e 第 1 条）。
2. 对下载中任务点「暂停」 → 状态变「已暂停」；点「继续」 → 变回「下载中」；点「删除」 → 任务消失（e2e 第 2 条）。
3. 已完成任务点「打开文件」 → 后端从应用数据目录回传文件（已手动验证 `/api/file` 返回 200 与 `Content-Disposition: attachment`）。
4. 「下载设置」改「同时下载数」为 3 并保存 → 通过 `aria2.changeGlobalOption` 生效，状态栏提示成功（e2e 第 3 条）。
5. 「下载设置」改「下载目录」为 `probe` 并保存 → 状态栏提示成功；随后 `aria2.getGlobalOption` 的 `dir` 变为应用数据目录下 `downloads/probe`（e2e 第 5 条）。留空则恢复默认下载目录。

e2e：`~/.acdev/bin/acdev test`，测试自带限速 HTTP 服务，5/5 通过。

## 新功能

1. **批量添加下载链接**：在「批量下载链接」里每行填一个 URL，点「批量添加」一次加入多个任务，状态栏显示成功数量（e2e 第 4 条）。用途：一次性排队多个下载。
2. **复制任务下载链接**：每个任务上有「复制链接」按钮，点击后在页面显示并把原下载 URL 写入剪贴板（已手动验证：`已复制链接：http://127.0.0.1:8901/slow.bin`）。用途：把任务地址分享给别人或复制到别处。

## 总管

- **总管能操作**：新建下载的输入框、按钮、任务项、状态文字都有可读名字和角色，状态以文字呈现。
- **总管能调用（已启用，acdev 1.2.3）**：声明 6 个功能：`add_download`（添加下载）、`list_tasks`（列出任务）、`pause_task`（暂停）、`resume_task`（继续）、`delete_task`（删除，标记为破坏性操作）、`set_download_dir`（修改下载目录）。处理函数在 `src/main.js` 用 `acde:actions` 注册，复用页面的同源 JSON-RPC 代理转给随包 aria2。在宿主机跑 `acdev action motrix <name> '<json>'` 时因总管审批弹窗仅存在于 Dopame OS guest，宿主会返回 `approved: false`，但注册与处理链路均已实测通过。

## AI 工具

本次迁移使用 AI 编程助手完成适配层、界面、e2e 与文档起草；aria2 二进制来自第三方静态构建，未经修改。
