<div align="center">

# Z-Notes

**本地优先、开源自托管的笔记工作区。**

[![Release](https://img.shields.io/github/v/release/NekoYume517/z-notes?label=release&style=flat-square&color=8b5cf6)](https://github.com/NekoYume517/z-notes/releases)
[![License: AGPL-3.0-or-later](https://img.shields.io/badge/license-AGPL--3.0--or--later-3b82f6?style=flat-square)](LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/NekoYume517/z-notes?style=flat-square&color=f59e0b)](https://github.com/NekoYume517/z-notes/stargazers)
[![GitHub Issues](https://img.shields.io/github/issues/NekoYume517/z-notes?style=flat-square&color=10b981)](https://github.com/NekoYume517/z-notes/issues)

[![Platform: Windows · macOS · Linux](https://img.shields.io/badge/platform-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-64748b?style=flat-square)](https://github.com/NekoYume517/z-notes)
[![Desktop + Web + Server](https://img.shields.io/badge/workspace-Desktop%20%2B%20Web%20%2B%20Server-475569?style=flat-square)](https://github.com/NekoYume517/z-notes)
[![Tauri 2](https://img.shields.io/badge/Tauri-2-24C8D8?style=flat-square&logo=tauri&logoColor=white)](https://github.com/NekoYume517/z-notes)
[![React 19](https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=0b1220)](https://github.com/NekoYume517/z-notes)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://github.com/NekoYume517/z-notes)
[![Rust](https://img.shields.io/badge/Rust-1.77%2B-000000?style=flat-square&logo=rust&logoColor=white)](https://github.com/NekoYume517/z-notes)

本地优先 · 自托管同步 · 实时协作 · 每日笔记 · AI 助手

[**下载桌面端**](https://github.com/NekoYume517/z-notes/releases) · [**使用文档**](docs/README.md) · [**在线体验**](https://notes.bansonic.top)

</div>

![Z-Notes 编辑器界面](docs/assets/readme-editor.png)

## 这是什么

Z-Notes 把「本地笔记」「自托管同步」和「多人实时协作」做进同一个应用：桌面端基于 Tauri 2 + Rust，浏览器端复用同一套界面，再配一个可以自己部署的同步服务端。数据保存在本机 SQLite 或你自己的服务器上，内容使用标准 Markdown，随时可以整库导出为 Markdown + 附件。

- **适合谁**：想自己掌控数据，又希望多设备实时同步、和同伴在线协作的个人与团队。
- **核心差异**：不用把笔记交给第三方云；同步、分享、历史版本和 AI 都能跑在自己的服务器上。
- **数据归属**：离线也能完整使用；笔记库可随时导出为 Markdown + 附件，不锁定格式。

## 一眼看懂的功能

- **📝 好用的编辑器** —— 所见即所得与 Markdown 源码随时切换；代码高亮与补全、KaTeX 公式、表格、任务、提示框、折叠块、图片与附件；支持块拖拽、`/` 斜杠菜单、查找替换和可停靠工具栏。
- **🗓️ 日历与每日笔记** —— 按天写日记和任务，一天可写多篇，可改日期时间或移到文件夹；首页有写作热力图，每日笔记也支持实时协作与附件同步。
- **🔄 自托管同步** —— 登录自己的服务器后，整库（文件夹、笔记、标签、属性、偏好）以版本化快照保存，正文通过 WebSocket 实时同步；多设备同时修改按行自动合并，离线后恢复再补传。
- **👥 实时协作与分享** —— 同账号多设备与分享访客能看到彼此的光标、选区和谁在编辑，浏览页标出别人正在看的笔记；支持评论、只读 / 可写分享链接与未登录单篇临时分享。
- **🕘 历史版本与回收站** —— 每篇保留最近 50 个版本，可预览、回滚并查看各段修改者；删除内容保留 30 天，回收站支持点选只读预览、恢复或永久删除。
- **🤖 AI 助手与本机 MCP** —— 右侧 AI 助手（兼容 OpenAI 接口，默认 DeepSeek）能搜索、读取和修改笔记；本机 MCP 服务让 Claude Desktop、Codex 等直接操作笔记库（默认仅本机可访问）。
- **🔍 搜索、标签与双链** —— 中文全文搜索与 `tag:` / `path:` 等语法；标签 AND / OR 筛选、自定义属性、反向链接与未链接提及、大纲折叠、目录树 / 文件管理与多选框选。
- **📦 导入导出与跨平台** —— 单篇导出 Markdown、HTML、DOCX、PDF、纯文本；支持整库 / 文件夹 / 多选导入导出和 Docmost 导出包；提供 Windows / macOS / Linux 桌面端与复用同一界面的浏览器端，适配窄屏和深浅色主题。

更多细节见 [使用文档](docs/README.md)。

## 界面预览

![首页：快速记录、每日笔记入口与写作热力图](docs/assets/readme-home.png)

*首页：快速记录、每日笔记入口与写作热力图。*

![日历：月历总览每天的笔记与任务进度](docs/assets/readme-calendar.png)

*日历：月历总览每天的笔记与任务进度，点开某天进入全屏日页面。*

## 适合这样的你

- 想自己掌控数据，又需要多设备同步与团队协作的个人和团队。
- 喜欢 Markdown，但不想放弃所见即所得的编辑体验。
- 想让 AI 助手或桌面 Agent 帮忙整理、检索和维护笔记库。

## 下载与开始使用

### 桌面端

在 [GitHub Releases](https://github.com/NekoYume517/z-notes/releases) 下载 Windows 安装包或便携版。首次启动可以选择登录自建服务器，也可以直接「离线使用」。macOS / Linux 可按下方开发说明从源码构建。

### 自托管服务端

需要 Docker 与 Docker Compose：

```bash
ZNOTES_ADMIN_TOKEN=<管理员令牌> ZNOTES_PORT=8787 \
  docker compose -f deploy/docker-compose.yml up -d
```

服务端负责账号、整库同步、实时协作、分享与历史版本。先在本地构建 `apps/web/dist`（`pnpm --filter @znotes/web build`），再把该目录挂载到容器并通过 `ZNOTES_WEB_DIR` 指向它，即可一并托管浏览器端界面。需要 HTTPS 时请放在反向代理之后并设置 `ZNOTES_TRUSTED_PROXY=true`。更多配置见 [apps/server/README.md](apps/server/README.md)。

### 在线体验

打开公开部署的站点 [notes.bansonic.top](https://notes.bansonic.top)，用下面的体验账号直接登录看看界面（公开账号仅供体验，请勿写入隐私内容）：

| 账号 | 密码 |
| --- | --- |
| `user@znotes.test` | `test1234` |

## 开发

<details>
<summary>环境要求、常用命令、构建与测试</summary>

**环境要求**：Node.js 24+、pnpm 10；Rust 1.77.2+（stable，建议安装 `rustfmt`、`clippy`）；Tauri 2 平台依赖（Windows 需 WebView2 与 MSVC；Linux 依赖列表见 `.github/workflows/ci.yml`）；可选 Docker 部署服务端。

```bash
pnpm install

# 本地开发
pnpm tauri dev                                   # 桌面端（Vite + Tauri 窗口）
cargo run -p znotes-server                       # 自托管同步服务端

# 检查与测试
pnpm check
pnpm --filter @znotes/desktop test
pnpm --filter @znotes/web check
pnpm --filter @znotes/web test
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# 构建
pnpm --filter @znotes/desktop exec tauri build --no-bundle   # 桌面端可执行文件
pnpm --filter @znotes/web build                              # 浏览器端静态资源
cargo build --release -p znotes-server                       # 服务端
```

服务端常用环境变量（完整说明见 [apps/server/README.md](apps/server/README.md)）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ZNOTES_BIND` | `127.0.0.1:8787` | 监听地址 `ip:port` |
| `ZNOTES_DB` | `znotes.sqlite` | SQLite 数据库路径 |
| `ZNOTES_ADMIN_TOKEN` | 未设置 | 管理员令牌；设置后启用分享管理等接口 |
| `ZNOTES_WEB_DIR` | 未设置 | 浏览器端静态文件目录（如 `apps/web/dist`） |

客户端默认连接的服务器地址在构建时由 `VITE_DEFAULT_SERVER_URL` 决定（默认 `ws://127.0.0.1:8787`），登录页也可以填写自己的地址。更多资料见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 与 [AGENTS.md](AGENTS.md)。

</details>

## 仓库结构

| 路径 | 说明 |
| --- | --- |
| `apps/desktop` | Tauri 2 桌面端：React 19 + TypeScript 界面，`src-tauri/` 为 Rust 壳与命令层 |
| `apps/web` | 浏览器端：复用桌面端界面，提供登录、分享、设备授权、管理页面与传输桥接 |
| `apps/server` | 自托管同步服务端（axum + SQLite）：账号、整库同步、在线状态、分享、历史、AI 代理、静态托管 |
| `crates/znotes-core` | 核心库：笔记库、Markdown 解析与序列化、索引与搜索、附件、导入导出、回收站、日历与 AI 工具 |
| `crates/znotes-sync` | 同步核心：yrs CRDT、文本补丁、块级协同、分享策略、加密内核 |
| `deploy` | Docker Compose 部署配置 |
| `docs` | 架构、设计、验收清单、基准、技术选型与里程碑文档 |

## 文档

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — 分层架构、数据流、索引 schema、IPC 契约与设计不变量
- [docs/DESIGN.md](docs/DESIGN.md) — 界面与交互设计规范、功能细则与真机验收记录
- [docs/ACCEPTANCE-LOCAL.md](docs/ACCEPTANCE-LOCAL.md) — 可逐项人工复验的本地功能验收清单
- [docs/TECH-SELECTION.md](docs/TECH-SELECTION.md) — 技术选型与依赖说明
- [docs/BENCHMARK.md](docs/BENCHMARK.md) — 指标口径、基准脚本与 CI 体积门禁
- [docs/MILESTONES.md](docs/MILESTONES.md) — 里程碑与验收标准
- [docs/README.md](docs/README.md) — 文档索引
- [apps/server/README.md](apps/server/README.md) — 自托管服务端说明
- [AGENTS.md](AGENTS.md) — 面向开发者与 AI 代理的修改、测试与交付规范

## 参与贡献

欢迎提交 Issue 与 Pull Request。提交前请确保：

1. 前端类型检查、桌面端与网页端测试通过；
2. `cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets -- -D warnings` 与 `cargo test --workspace` 通过；
3. 涉及界面或交互的改动附上说明与必要的截图 / 验收记录，并同步更新相关文档。

请注意不要将个人笔记库、数据库文件、API Key 或 `.env` 提交到仓库。

## 许可证

本项目以 **GNU Affero General Public License v3.0 or later（AGPL-3.0-or-later）** 发布，完整条款见根目录 [LICENSE](LICENSE)。

选择 AGPL 是为了确保 Z-Notes 作为桌面应用或网络服务被使用、修改和再分发时，对应的源码改进也能回馈给社区；如果你有无法遵循 AGPL 的使用场景或商业合作需求，欢迎通过仓库 Issue 联系。

第三方依赖说明：

- [`codemirror-lang-latex`](https://github.com/TeXlyre/codemirror-lang-latex) 同样采用 AGPL-3.0-or-later（用于公式编辑器的 LaTeX 语法高亮与补全）。
- 其余主要依赖采用宽松开源许可（React、ProseMirror、markdown-it、Tauri、Vite 等为 MIT / Apache-2.0；KaTeX 为 MIT，highlight.js 为 BSD-3-Clause，Lucide 图标数据为 ISC 等），完整许可文本以各自 LICENSE 文件为准。
