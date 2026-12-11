# PaperDesk · 纸间论文工作台

PaperDesk 把 Papernook v0.5.0 的文献库、PDF 阅读器、AI 对话、离线下载与协作功能集成到本机运行的 Windows 工作台。WebDAV 使用随启动器管理的 Windows 版 rclone。项目内保留了上游 MIT 许可证和完整源码。[功能对照](docs/功能对齐.md) · [Papernook v0.5.0](https://github.com/affromero/papernook/tree/v0.5.0)

## Windows 首次启动

1. 安装带 npm 的 64 位 Node.js 22.22 或更新版，使用 Windows x64 的本机 NTFS 磁盘。首次启动需要联网下载锁定版本的依赖和 WebDAV 组件，之后会复用生产构建。Edge 或 Chrome 用于阅读及文本排版。
2. 双击 **Start-PaperDesk.cmd**。首次构建可能需要几分钟。浏览器会打开本机初始化页面，自行设置管理员名称和至少 12 个字符的密码。之后双击同一个文件可复用已启动的服务。默认地址为 [本机工作台](http://127.0.0.1:3218/)。
3. 完成首次设置后，旧 PaperDesk 资料会出现在 **paperdesk** 主题中。旧文献的高亮和笔记会写入新版的 PDF 副本，个人对话和最近阅读页归入首位管理员的阅读档案。迁移按文献记录进度，可以重试。
4. 打开文献就能阅读和批注。需要 AI 时在 **Settings** 中选择服务商、模型和凭据。用完后双击 **Stop-PaperDesk.cmd**。

启动器只监听本机回环地址。首次从命令行用 `--no-browser` 启动后，可双击启动器进入管理员初始化页面。初始化口令由本机启动器生成并有时限。

```powershell
node launch.cjs --no-browser
node launch.cjs --stop
node launch.cjs --port 3318 --data D:\PaperLibrary
```

## 导入与阅读

- **Add paper** 接收 arXiv、OpenReview、PDF 或论文网页链接，支持扩展、书签工具及分享快捷指令。配置可用的 AI 后，抓取流程会提取元数据并给出归档建议。
- **导入本地文件** 支持批量选择和拖放 PDF（每份上限 100 MiB）、UTF-8 TXT 或 Markdown（每份上限 25 MiB）。也可粘贴文本或导入公开网页正文，导入后直接出现在书架。文本排成可搜索 PDF，条目可下载文本原件。
- PDF 支持逐个命中检索、引用预览、手写和文字批注、页边扩展、画布和阅读进度。点公式、图片或手动框选区域，可预览裁图并添加到支持视觉输入的对话。
- 公式识别在浏览器中运行 Pix2Text-MFD-1.5。首次使用会下载约 80 MB 的权重，校验 SHA-256 后缓存到 `data/models/pix2text-mfd-1.5.onnx`。离线预置文件的 SHA-256 为 `40d4fc852d99bcbf25a9478897d2f49fbbb8f7fdd6569c088cd1c31386293bd7`。[固定版本权重](https://huggingface.co/breezedeus/pix2text-mfd-1.5/blob/f470a885e0fca1d3d2bfa2a54991db7ae01f1861/pix2text-mfd-1.5.onnx)
- 阅读器使用原版 Papernook 界面。本地导入、初始化和公式工具提供中文控件。[阅读与标注操作手册](papernook/docs/user-guide.md)

## 模型和外部服务

在 **Settings** 配置 OpenAI、Anthropic、Ollama、vLLM 或受支持的 CLI。OpenAI 的 **API protocol** 支持自动选择、Responses 和 Chat Completions。Windows 的 Codex、Claude CLI 可由 PATH 定位，也可用 `PAPERDESK_CODEX_BIN`、`PAPERDESK_CLAUDE_BIN` 指定绝对路径的可执行文件或 Node 入口。SSH 模式使用 Windows OpenSSH 和已配置的远端主机。联网搜索可配置 `WEB_SEARCH_BASE_URL` 连接 SearXNG，或通过 `BRAVE_SEARCH_API_KEY` 直接使用 Brave。外部模型和搜索按各自服务计费。[上游配置说明](papernook/docs/operations.md)

Chrome 或 Edge 可以在扩展管理页开启开发者模式，选择“加载已解压的扩展”，打开 `papernook/build/chrome`。在扩展设置里填写工作台地址并保存。首次构建也会生成 `papernook/build/papernook-chrome.zip`。

Zotero 在每位读者的 Settings 里分别连接。下载到设备的文献可通过 **Downloads** 离线阅读。浏览器扩展和 iOS 快捷指令需要这个设备可访问的工作台地址。[快捷指令设置](papernook/docs/shortcut.md)

## 其他设备、WebDAV 与分享

本机默认工作台端口为 3218，WebDAV 端口为 3219。WebDAV 只发布已归档的 PDF，访问凭据由应用生成，可在有权限的账户设置中查看。`PAPERDESK_WEBDAV_PORT` 可调整本机监听端口，`PAPERDESK_WEBDAV=0` 可关闭 WebDAV。

手机、平板、跨实例分享和远程通行密钥需要设备能访问的 HTTPS 地址。可以在同一台 Windows 上运行 HTTPS 反向代理，将两个主机名分别转发到这两个回环端口，然后设置 `PAPERNOOK_URL` 和 `PAPERNOOK_WEBDAV_URL` 并重启。根据使用范围配置域名、证书和网络访问权限。远程 HTTPS 部署使用 tldraw 画布时按其要求配置许可证。[部署说明](papernook/docs/public-exposure.md) · [外部 PDF 编辑器设置](papernook/docs/ipad-annotation.md)

## 数据和维护

默认资料目录是项目下的 `data`。新版数据在 `data/papernook`，`papers` 存可批注 PDF，`library` 存元数据、对话和画布，`identity.json` 保存账户状态。SQLite 是可重建的索引。资料和凭据不参与 Git 同步。旧版数据仍在原来的位置。

在项目目录执行以下命令。备份使用 SHA-256 清单；恢复时先核验完整性，再切换资料目录。恢复前的资料保存在相邻的 `paperdesk-backups\before-restore-*` 中。维护命令会停下当前资料库的实例，并在结束后按原端口重启。

```powershell
node maintain.cjs backup
node maintain.cjs check
node maintain.cjs update
node maintain.cjs restore --snapshot "D:\备份路径\snapshot-..."
node maintain.cjs rollback --snapshot "D:\备份路径\snapshot-..."
```

`update` 在干净的 main 分支上备份后执行 Git fast-forward 更新。`rollback` 恢复备份对应的本地 Git 提交和资料。快照包含私人文献和账户数据，迁移至另一台电脑时请保护整个备份。经典版保存在 Windows DPAPI 中的凭据由原 Windows 用户解密。

经典阅读器可通过 `node launch.cjs --classic --port 3318` 启动。[经典阅读器使用说明](docs/经典阅读器.md)
