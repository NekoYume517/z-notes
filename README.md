# Z-Notes

简体中文

**本地优先、支持实时协作与同步的开源笔记工作区。**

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

Z-Notes 以本机 SQLite 笔记库为唯一事实来源，桌面端基于 Tauri 2 + Rust + React 19，浏览器端复用同一套前端界面，并配套一个可自托管的 Rust 同步服务端。离线时可完整使用，登录后可把整个笔记库（文件夹、笔记、标签、自定义属性与偏好）同步到自己的服务器，在多设备之间实时协作；数据可随时完整导出为 Markdown + 附件，不锁定格式。

---

## 功能概览

### 编辑器

- **富文本与 Markdown 双向编辑**：ProseMirror 富文本编辑器 + Markdown 源码模式（CodeMirror 6）随时切换；保存与导入导出均使用标准 Markdown，未知语法原样保留。
- **基础排版**：正文 / H1–H6、粗体 / 斜体 / 删除线 / 行内代码、有序 / 无序 / 任务列表（Tab 缩进、多选缩进）、引用（相邻引用自动合并）、分割线、链接编辑与纯 URL 自动成链、表格（列宽与行高拖拽、Tab 单元格导航、首行表头开关、单元格水平 / 垂直对齐）。
- **代码块**：highlight.js 语法高亮（37 种常用语言）、语言预设与自定义语言类型、行内语言切换菜单、代码补全弹窗、括号自动配对、智能缩进与反缩进、复制按钮。
- **公式**：KaTeX 渲染行内 `$...$` 与块级 `$$...$$` LaTeX；点击公式打开浮动编辑器，实时预览，支持常用命令、环境模板与中文关键词补全，括号自动配对。
- **Callout 提示框与折叠块**：6 种提示框类型（信息 / 笔记 / 成功 / 警告 / 危险 / 默认）可点击图标切换或右键修改；`<details>` 折叠块带展开状态记忆与键盘行为，兼容 Docmost 导出的 Markdown。
- **附件与图片**：拖放、粘贴或选择文件导入；图片、PDF、音频、视频与普通文件卡片（宽度可调），支持打开、在文件夹中打开、导出；附件在正文中各自独占一段。
- **块级编辑与效率工具**：左侧块手柄（点击全选、拖动换位、右键块菜单：转换、上移 / 下移、复制、复制块链接 / 嵌入、插入段落、删除）、`/` 斜杠菜单、右键菜单、命令面板（`Ctrl+Shift+P`）、快速打开（`Ctrl+P`）、文档内查找 / 替换（`Ctrl+F` / `Ctrl+H`，平滑定位、全部替换可一步撤销）、可拖动的查找栏。
- **阅读与输入细节**：阅读列宽度可拖调、段落首行缩进（仅显示）、输入光标平滑移动、块间空白点击就近落点、可拖动 / 停靠 / 悬浮的格式工具栏、浅色 / 深色 / 跟随系统主题，遵循系统「减少动态效果」偏好。
- **链接、嵌入与标签**：正文 `[[笔记]]`、`[[笔记#标题]]`、`![[笔记]]`、`![[笔记#标题]]` 链接与嵌入（支持附件嵌入卡片），`#标签` 内联标签；反链、出链、未解析链接与未链接提及面板；大纲面板（当前章节高亮、标题折叠）。
- **协作评论**：协作房间内可对正文添加评论与回复（评论标记、线程面板）。

> 关系图、思维导图与白板模块保留在代码库中，当前版本构建未启用入口。

### 整理、浏览与搜索

- **工作区布局**：左侧可展开 / 收起并调宽的功能栏（首页 / 浏览 / 搜索 / 回收站 / 设置），右侧全宽页签内容 + 可随时折叠的编辑器分栏，支持隐藏中间栏专注写作与分栏宽度拖动；各页签各自保留编辑器开合、目录路径与搜索状态。
- **资源浏览器**：目录树与文件管理两种形态，整行可点、多选（复选框、Shift 连选、空白框选）、拖拽与面包屑拖放移动、点击面包屑箭头切换同级目录、右键菜单、新建后自动定位高亮；根目录只放文件夹，笔记统一归入文件夹（默认「默认」文件夹），首页与「快速新建」会复用空白未命名笔记。
- **回收站**：删除内容保留 30 天，可按条目或全部恢复 / 永久删除，支持筛选。
- **搜索**：全文搜索（中文分词、FTS），支持 `tag:` / `path:` / `ext:` / 精确短语 / `-排除` 等语法、按相关度 / 更新 / 创建时间排序、正文 / 标题 / 标签 / 附件字段筛选；树形结果按匹配目标展开并定位高亮。
- **标签与属性**：标签管理面板（多选筛选支持「同时满足 / 任一满足」）；「属性」面板编辑 YAML frontmatter 自定义属性（文本、数字、日期、单选、多选、复选框、URL、关联等多种类型）并实时预览 frontmatter。
- **存储与设备管理**：查看笔记库存储占用与类型 / 文件夹分布；查看与管理已登录设备。

### 同步、协作与分享

- **自托管整库同步**：登录后文件夹、笔记、标签、自定义属性与偏好以版本化快照保存在自己的服务器；编辑时通过 WebSocket 实时同步笔记正文（约 40–70ms 防抖），多设备同时修改按行 / 块自动三方合并，另有周期性整库校准兜底；离线可继续编辑并在恢复连接后同步。
- **账号与登录**：邮箱密码登录 / 注册；桌面端支持浏览器设备授权登录（类 OAuth Device Flow：桌面端显示授权码，在系统浏览器中确认即可，无需在客户端输入密码）；访问令牌自动续期。
- **实时在线状态**：同账号多设备与分享页访客可看到对方的彩色光标、跨行选区与「谁在编辑」，浏览页会标记其他设备正在查看的笔记（文件夹自动聚合），带设备信息悬浮卡片。
- **笔记历史**：每篇笔记保留最近 50 个版本（同一人 120 秒内的连续编辑合并），可只读预览并回滚到任意历史版本（回滚会生成新版本、可再次回滚），并按块查看当前正文由谁在何时修改。
- **分享**：已登录账号可为笔记生成只读或可写分享链接，对方在浏览器中直接查看或多人协同编辑；未登录 / 离线用户可对单篇笔记生成临时分享链接（可选只读 / 可编辑、1 小时 / 24 小时 / 7 天有效，可随时撤销；只同步正文，不上传附件）。
- **浏览器端**：`/share` 分享页、`/authorize` 设备授权页、`/admin` 管理页以及登录后的完整工作区（复用桌面前端界面，数据经服务器读写与缓存）。

### AI 助手与本机 MCP

- **AI 助手（右侧边栏）**：支持 OpenAI 兼容接口（默认 DeepSeek 官方，可自定义 Base URL / Key / 模型 / 上下文长度 / 温度），流式显示回复与思考过程；可读取、检索、创建、修改本机笔记，工具调用以卡片展示（搜索笔记、查看大纲、分段读取、精确补丁编辑等 12 个工具，含只读图片查看与受限的 JavaScript 沙箱工具）；支持多会话、停止 / 新建、当前笔记上下文、用量统计（按天 / 模型）。桌面端工具在本地 Rust 层执行；浏览器端由服务器在同一账号的笔记库快照上代理执行，API Key 不经过浏览器。API Key 明文保存在本机偏好与账号同步快照中（账号隔离，无端到端加密），不会写入笔记正文、搜索或导出。
- **本机 MCP 服务（设置 → MCP，默认关闭）**：仅监听 `127.0.0.1`，提供 Streamable HTTP `POST /mcp`，供 Claude Desktop、Codex 等支持 MCP 的桌面 Agent 调用本机笔记库；默认本地回环免鉴权，可在设置中开启 Bearer 访问令牌保护；支持只读 / 可读写模式、端口冲突自动顺延；`znotes-desktop.exe --mcp-stdio` 可把 stdio JSON-RPC 代理到运行中的本机 MCP 服务。共 28 个工具，覆盖文件夹 / 笔记树 / 笔记 / 搜索 / 大纲 / 附件导出 / 标签 / 回收站 / 新建 / 修改 / 重命名 / 移动 / 删除 / 恢复 / 批量移动与删除 / 批量标签 / 标签重命名与合并 / 上传文件。

### 导入导出

- **单篇导出**：从编辑器「…」菜单导出为 Markdown、HTML、DOCX、PDF 或纯文本（保留标题、格式、代码、公式、表格与图片等，按目标格式尽力还原）。
- **整库 / 文件夹 / 选中项导出**：导出为 Markdown 文件树 + 附件（含 frontmatter、标签与自定义属性），可导出到指定目录或保存单篇 `.md`。
- **导入**：支持选择 Markdown 文件（单个 / 多个）、Markdown 目录，或 Docmost 导出包（目录 / `.zip`，含 Callout、折叠块、公式、附件等格式转换），可导入到默认文件夹、指定文件夹或笔记所在位置。

### 界面与可访问性

- 响应式布局：宽屏三栏，窄屏抽屉与浮层；触屏 / 无悬停设备下常显操作按钮、编辑器支持触摸拖拽与自适应工具栏。
- 图标统一 24×24 线框风格，完整键盘导航与焦点环，主要弹层支持 Esc / 点击外部关闭。

---

## 仓库结构

```
apps/
  desktop/            Tauri 2 桌面端（React 19 + TypeScript 前端，src-tauri/ 为 Rust 壳与命令层）
  web/                浏览器端（复用 apps/desktop/src 界面，提供登录 / 分享 / 授权 / 管理页面与传输桥接）
  server/             自托管同步服务端（axum + SQLite：账号、整库同步、在线状态、分享、历史、AI 代理、静态托管）
crates/
  znotes-core/        核心库：笔记库、Markdown 解析 / 序列化、SQLite 索引与搜索、附件、导入导出、回收站、快照与 AI 工具
  znotes-sync/        同步核心：yrs CRDT、文本补丁、块级协同、分享策略、加密内核
deploy/               Docker Compose 部署配置
docs/                 架构、设计、验收清单、基准、选型与里程碑文档
fixtures/md/          Markdown 往返测试夹具
scripts/              构建体积门禁与基准脚本
.github/workflows/    CI（lint、测试、构建、体积门禁）
```

## 快速开始

### 环境要求

- **Node.js** 24 及以上，**pnpm** 10（仓库声明 `packageManager: pnpm@10.34.6`）
- **Rust** 1.77.2 及以上（stable 工具链，建议安装 `rustfmt` 与 `clippy` 组件）
- **Tauri 2 平台依赖**：Windows 需 WebView2 与 MSVC 构建工具；Linux 需 `libwebkit2gtk-4.1-dev`、`libgtk-3-dev`、`libssl-dev`、`librsvg2-dev` 等（完整列表见 `.github/workflows/ci.yml`）
- 可选：Docker（部署服务端）

### 安装与测试

```bash
pnpm install

# 前端类型检查与测试
pnpm check                                    # 桌面端 tsc --noEmit
pnpm --filter @znotes/desktop test            # 桌面端 Vitest
pnpm --filter @znotes/web check
pnpm --filter @znotes/web test
pnpm test:scripts                             # 构建体积脚本测试

# Rust 格式化、静态检查与测试
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

### 本地开发

```bash
# 桌面端（Vite 开发服务器 + Tauri 窗口）
pnpm tauri dev
# 等价于 pnpm --filter @znotes/desktop exec tauri dev

# 仅前端界面
pnpm dev

# 自托管同步服务端
cargo run -p znotes-server
```

服务端读取以下环境变量（详见 [`apps/server/README.md`](apps/server/README.md)）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `ZNOTES_BIND` | `127.0.0.1:8787` | 监听地址 `ip:port` |
| `ZNOTES_DB` | `znotes.sqlite` | SQLite 数据库路径（也支持 `sqlite://<path>`） |
| `ZNOTES_ADMIN_TOKEN` | 未设置 | 管理员令牌；设置后启用分享管理等管理员接口 |
| `ZNOTES_MAX_MESSAGE_BYTES` | `8388608` | WebSocket 单帧消息上限 |
| `ZNOTES_WEB_DIR` | 存在时使用 `apps/web/dist` | 浏览器端静态文件目录 |
| `ZNOTES_TRUSTED_PROXY` | `false` | 位于可信反向代理后时设为 `true`，让限流读取转发客户端 IP |

客户端默认连接的同步服务器地址在**构建时**由 `VITE_DEFAULT_SERVER_URL` 决定（未设置时为开发用 `ws://127.0.0.1:8787`）；用户也可以在登录页点击「连接其他自建服务器」填写自己的地址（`ws://` / `wss://` / `http://` / `https://` 会自动规范化）。

### 构建

```bash
# 桌面端独立可执行文件（Windows 产物：target/release/znotes-desktop.exe）
pnpm --filter @znotes/desktop exec tauri build --no-bundle

# 桌面端安装包（NSIS）
pnpm tauri build

# 浏览器端静态资源（apps/web/dist，含首屏体积门禁）
pnpm --filter @znotes/web build

# 服务端发布构建
cargo build --release -p znotes-server
```

### Docker 部署服务端

```bash
ZNOTES_ADMIN_TOKEN=<管理员令牌> ZNOTES_PORT=8787 \
  docker compose -f deploy/docker-compose.yml up -d
```

容器在启动时自动创建 / 升级 SQLite schema，命名卷 `znotes-data` 保存文档、账号、历史与分享数据。先执行 `pnpm --filter @znotes/web build` 构建浏览器端并把 `apps/web/dist` 挂载或通过 `ZNOTES_WEB_DIR` 指向它，即可由服务端一同托管网页端与分享页。若需要 HTTPS，请在服务端前放置反向代理并设置 `ZNOTES_TRUSTED_PROXY=true`。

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

## 贡献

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
- 其余主要依赖采用宽松开源许可，例如 React、ProseMirror、markdown-it、markdown-it-texmath、`docx`、jsPDF、html2canvas、Tauri、Vite 等（MIT / Apache-2.0 等），KaTeX（MIT）、highlight.js（BSD-3-Clause）、Lucide 图标路径数据（ISC）、`simple-mind-map`（MIT）等。各依赖的完整许可文本随其源码包附带，以各自 LICENSE 文件为准。
