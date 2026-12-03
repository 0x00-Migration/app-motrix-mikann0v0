# Patches / adaptation notes

Upstream Motrix is an Electron desktop app. This package keeps its actual download engine (aria2) and replaces the Electron shell with a Dopame web app.

1. **`server.ts`（新增）**：启动随包 `aria2c`，随机高端口绑定 `127.0.0.1` 的 JSON-RPC；同源 `/api/rpc` 把 JSON-RPC 转发给 aria2；`/api/file` 从应用数据目录 `downloads/` 回传文件并校验路径。清空子进程代理环境变量（aria2 解析不了 acdev 传入的格式）。不用 `listen(0)`（acdev 会改写成 AF_UNIX，端口为 0），改为随机端口 + 重试。

2. **`index.html` + `src/main.js`（新增）**：自写网页界面，对应桌面端的主窗口：新建下载、进度/速度、暂停/继续/删除、打开文件、并发数设置。所有控件带 `aria-label`，状态为文字。

3. **`public/bin/`**：aria2 1.37.0 静态二进制（Linux musl 用于验收，Homebrew 版用于本机开发）。

4. **`acde.config.jsonc`**：`entry: index.html`、`framework: none`、后端 `server.ts`，避免把 `package.json` 的 `build` 脚本误认为框架构建器。

5. **`.github/workflows/check.yml`**：CI 设置 `NODE_ENV=production`，因为 Bun 打包时在构建期折叠 `process.env.NODE_ENV`。

6. `index.html` + `src/main.js` 新增两个功能：批量添加下载链接（每行一个 URL）、任务「复制链接」按钮（从任务 `files[0].uris[0].uri` 取值，显示确认并写入剪贴板）。
