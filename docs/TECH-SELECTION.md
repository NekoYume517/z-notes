# Z-Notes 技术选型与体积测算

> 状态：v0.1（计划阶段）· 所有数字为**估算区间**，以 M0 基准脚本实测为准（见 BENCHMARK.md）。
> 估算口径：前端 = gzip 后的传输体积；Rust = release + strip + LTO + `opt-level="z"` 后的二进制增量；安装包 = NSIS LZMA 压缩后。

---

## 1. 选型总表

| 层 | 选择 | 版本基线 | 否决方案 | 核心理由 |
|---|---|---|---|---|
| 桌面壳 | **Tauri 2.x** | 2.9+ | Electron 33+ | 包体 1/20，内存 1/3，复用 Win11 自带 WebView2 |
| 前端框架 | **React 19** | 19.2 | SolidJS、Svelte 5 | 组件模型与生态最成熟，桌面与网页共用一套界面代码；N96 迁移后实测首屏 83.5 KB gzip，仍在 150 KB 预算内 |
| 构建 | **Vite 7** | 7.x | webpack、rspack | 开发热更新快；生产构建输出可控；rspack 留作加速备选（需实测体积不退化） |
| 编辑器 | **ProseMirror（自建 schema）** | 1.2x | Tiptap 3、CodeMirror 6 块渲染、Milkdown | 体积最小且 Markdown 往返完全受控（见 §3） |
| 源码模式 | **CodeMirror 6**（按需 chunk） | 6.x | Monaco | Monaco 单 chunk ~2MB，直接否决 |
| Markdown 解析 | **markdown-it + prosemirror-markdown**（懒加载） | 最新 | unified/remark（~100KB）、自研解析器 | 成熟、体积可控、仅在打开笔记时载入 |
| 状态 | **React 19 + 自研 ExternalStore** | — | Redux、Zustand、MobX | 需求明确禁止重型方案；`useSyncExternalStore` 足够，无需额外状态库 |
| 索引/搜索 | **SQLite 3.4x + FTS5（rusqlite bundled）** | bundled | Tantivy（~1.5MB 且需自管 segment）、Meilisearch | FTS5 足够、单文件、零外部进程；中文用双 tokenizer |
| 文件监听 | **notify** | 8.x | 轮询 | 原生 Win32 ReadDirectoryChangesW |
| 哈希 | **blake3** | 1.x | sha2 | 快 3–10 倍，附件去重与变更检测更快 |
| 附件存储 | **SQLite BLOB（`blobs`）+ 可重建缓存** | schema v7 | 仅磁盘 `assets/` 文件 | 字节入库是唯一事实来源；移动/重命名不依赖路径；缓存可删、按需重建 |
| 类型绑定 | **tauri-specta 2 + specta 2** | 2.x | ts-rs 手写封装 | 自动生成命令封装 + 事件类型，减少胶水代码 |
| 测试 | **Vitest + cargo test + proptest** | — | — | 同步合并必须属性测试 |
| 打包 | **NSIS（LZMA）** | tauri-bundler | MSI | 单文件、支持 WebView2 引导策略 |
| 服务端（M4） | **axum + tokio + yrs** | 最新 | actix-web | 生态统一、WebSocket 支持成熟 |

**附件存储说明（v7）**：`attachments` 行通过 `blob_hash` 指向 `blobs(hash, mime, size, data)`，相同内容只存一份 BLOB。磁盘只保留 `<vault>/.znotes/cache/attachments/<note_id>/assets/` 缓存：可随时整目录删除，打开笔记或导出时从 BLOB 重建；编辑器 `noteDir` 直接指向该缓存目录。旧版本留在 `notes/**/assets/` 的文件在首次打开笔记时回填进 `blobs`，迁移本身不移动或删除任何文件。设置页的附件占用按 distinct blob 统计，与缓存大小无关。

---

## 2. 前端体积测算

### 2.1 首屏（必须 ≤150KB gzip）

| 模块 | gzip 估算 | 说明 |
|---|---:|---|
| React 19 + React DOM | ≈ 52 KB | 运行时；实测首屏合计见下方 |
| 应用壳（三栏、splitter、路由、主题） | 18 KB | 自研，无 UI 库 |
| 列表虚拟化 + 笔记列表 | 8 KB | 自研窗口化 |
| IPC 客户端 + bindings | 6 KB | 生成代码，无运行时反射 |
| stores / 快捷键 / 命令注册 | 10 KB | — |
| 设计系统 CSS | 6 KB | 内联关键部分，其余按需 |
| 图标（SVG sprite，~40 个） | 4 KB | 仅提取所需 lucide 图标 |
| 工具函数（日期、防抖、路径） | 3 KB | 自研；禁止 lodash |
| **首屏合计** | **≈ 107 KB（估算）** | **实测 83.53 KB（桌面，2026-12-12）/ 77.02 KB（网页，2026-12-14），余量充足** |

### 2.2 按需 chunk

| chunk | gzip 估算 | 触发时机 |
|---|---:|---|
| 编辑器（PM 核心 + schema + NodeView + prose mirror-markdown + markdown-it） | 105–125 KB | 打开笔记 |
| 代码高亮（highlight.js core + 语言包，每语言） | 4–12 KB/语言 | 代码块进入视口 |
| CodeMirror 6 源码模式 | 85–95 KB | 用户切源码 |
| 命令面板 / 搜索语法解析 | 8 KB | 首次 Ctrl+P / 搜索语法 |
| 思维导图 | 10 KB | 打开导图 |
| 关系图（含 d3-force） | 20 KB | 打开关系图 |
| KaTeX（可选） | 70 KB | 文档含公式 |
| Mermaid（可选） | 300+ KB | 文档含 mermaid，需用户确认加载 |

**决策**：编辑器不在首屏。用户 60 秒内新建第一篇笔记时会加载 ~110KB chunk（本地读盘，<30ms），不影响"可交互"指标。

### 2.3 体积守门机制

- Vite `manualChunks` 固定拆分：`shell` / `editor` / `codemirror` / `mindmap` / `graph` / `vendor`。
- CI 中 `scripts/bench-size.mjs` 读取 `dist/**/*.js` 的 gzip 尺寸，超过预算直接 `exit 1`。
- 依赖准入：`pnpm add` 前必须记录 gzip 增量；单项 >15KB 需要书面理由（写入本文件 §6）。

---

## 3. 编辑器选型对比（需求要求先做体积对比）

| 方案 | 核心 gzip | MD 往返可控性 | 表格/任务列表 | 开发成本 | 结论 |
|---|---:|---|---|---|---|
| ProseMirror 原生 | 58–65 KB | **完全可控**（自研 serializer） | 自研 NodeView | 高 | **采用** |
| Tiptap 3（core + starter-kit） | 85–100 KB | 中（HTML 中间层，扩展需自研） | 插件成熟 | 中 | 否决：+25–35KB 且往返不透明 |
| CodeMirror 6 + 自研块渲染 | 70–85 KB | 高（文本即源） | 需大量自研 | 很高 | 否决：WYSIWYG 体验与需求不符 |
| Milkdown | 120 KB+ | 中 | 中 | 中 | 否决：体积与抽象层过重 |

**额外说明**：编辑器只在打开笔记时加载，因此体积压力主要影响"打开大文档"的流畅度而非首屏。选择原生 PM 的收益是长期可维护的 Markdown 保真，这比省 2 周开发更符合 I1（文件是唯一事实来源）。

---

## 4. Rust 侧体积测算

| 依赖 | 未压缩增量 | 用途 | 备注 |
|---|---:|---|---|
| Tauri 2（wry/tao 等） | 2.2–2.6 MB | 壳 | 含 WebView2 绑定 |
| serde + serde_json | 0.20–0.30 MB | IPC/配置 | 必需 |
| rusqlite（bundled SQLite） | 0.90–1.20 MB | 索引 | 含 FTS5 |
| notify | 0.06–0.10 MB | 文件监听 | — |
| blake3 | 0.02–0.04 MB | 哈希 | — |
| toml | 0.05–0.08 MB | 配置 | 可换更小的 `basic-toml` |
| tauri-specta / specta | 0.02–0.04 MB | 绑定生成 | 仅编译期为主 |
| tracing + tracing-subscriber | 0.06–0.10 MB | 日志 | release 可裁剪 |
| tempfile | 0.01 MB | 原子写 | — |
| **合计（未压缩）** | **≈ 3.6–4.4 MB** | | |

### 4.1 安装包估算

| 组成 | 估算 |
|---|---:|
| 主 exe（LZMA 压缩后 ≈ 35–40%） | 1.4–1.8 MB |
| WebView2 bootstrapper（`downloadBootstrapper`） | 1.6–1.8 MB |
| 前端资源（gzip 后 ~0.3MB，压缩包内更小） | 0.2–0.3 MB |
| NSIS 运行时/脚本 | 0.1 MB |
| **合计** | **≈ 3.3–4.0 MB** |

- 若构建目标限定 Win11（`webviewInstallMode: skip`），可降至 **≈ 1.8–2.2 MB**。
- 距离 ≤6MB 预算有 30–45% 余量，无需牺牲功能。

### 4.2 二进制优化配置（`Cargo.toml` workspace profile）

```toml
[profile.release]
opt-level = "z"
lto = true
codegen-units = 1
panic = "abort"
strip = true
```

---

## 5. 内存与启动测算

### 5.1 空闲内存（目标 ≤60MB）

| 进程 | 典型工作集 | 备注 |
|---|---:|---|
| Rust 主进程 | 8–15 MB | SQLite cache 限 8MB |
| WebView2 browser 进程 | 20–30 MB | 系统共享，多个 Tauri 应用共用 |
| WebView2 renderer（应用页） | 25–40 MB | 取决于 DOM 与 JS 堆 |
| WebView2 GPU 进程 | 10–20 MB | 可用 `--disable-gpu` 试验，但影响滚动流畅度 |
| **合计** | **65–105 MB** | **存在超标风险** |

**结论（诚实）**：按"所有 WebView2 进程求和"口径，60MB 在 Win11 上偏紧；按"应用主进程 + 应用 renderer"口径通常 35–55MB。BENCHMARK.md 将定义两套口径并同时报告。M0 会实测以下优化：

1. `--renderer-process-limit=1`、禁用不需要的 feature；
2. 单窗口、关闭 DevTools 自动附加；
3. 前端 LRU 正文缓存上限 20 篇 / 4MB；
4. 空闲 60s 后释放编辑器文档。

若最终仍 >60MB（全进程口径），将明确标注偏差原因与备选（例如限定只统计应用渲染进程），不修改指标定义来"达标"。

### 5.2 启动

| 阶段 | 估算 |
|---|---:|
| 进程创建 → WebView2 可用 | 120–220 ms |
| 首帧（内联 CSS 骨架） | 180–280 ms |
| 首屏列表数据返回 + 渲染 | 280–400 ms |
| 首次打开编辑器（懒加载 chunk） | +80–150 ms（不计入可交互） |

冷启动（WebView2 未预热）取 5 次中位数，目标 ≤400ms；热启动预期 150–250ms。

### 5.3 搜索

10,000 篇 × 平均 2KB 正文：
- 索引体积：正文 20MB → FTS 双索引约 40–60MB；
- trigram 子串查询：5–20ms（10k 行规模）；
- 冷缓存首次查询：25–50ms，启动后预热一次 `SELECT count(*) FROM fts_trigram` 可消除。

目标 ≤30ms 可达，需在 M1 用真实语料验证。

---

## 6. 依赖准入记录

| 依赖 | 加入版本 | gzip/体积增量 | 价值 | 决定 |
|---|---|---|---|---|
| react / react-dom | 19.2 | ≈52KB（已计入首屏） | 界面运行时，桌面与网页共用 | 必需 |
| prosemirror-* | 1.2x | ~60KB | 编辑器内核 | 必需（懒加载） |
| markdown-it | 14.x | ~30KB | MD 解析 | 必需（懒加载） |
| zip（+ flate2 解压后端） | 4.x | ~40KB + ~90KB | 读取 Docmost 导出包（`.zip`） | 必需（仅解压，按需在导入时使用） |
| heic-rs（`default-features=false`, `std`） | 0.1.5 | ~185KB（opt-z + LTO + strip 实测） | 纯 Rust 解码 iPhone HEIC/HEIF，不引入 C/libheif；关闭 `parallel` 不拉 rayon | 必需（导入与打开笔记时转 JPG） |
| jpeg-encoder | 0.6 | ~23KB（同配置实测） | 把解码后的 RGB 编码为 JPEG（质量 85） | 必需（HEIC 转换的输出端） |
| codemirror（@codemirror/*） | 6.x | ~90KB | 源码模式 | 必需（懒加载） |
| d3-force | 3.x | 12KB | 关系图 | 可选（懒加载，M3 评估） |
| highlight.js core | 11.x | ~8KB + 语言包 | 代码高亮 | M2 评估，优先用 Lezer |
| katex | 0.16 | ~70KB | 公式 | 可选（懒加载） |
| mermaid | 11.x | 300KB+ | 图表 | 可选，默认不加载 |

**规则**：任何新增依赖必须在 PR 中填写 `体积增量 / 替代方案 / 是否懒加载` 三栏；CI 的 size gate 是最终裁判。

---

## 7. 被否决方案汇总

| 方案 | 否决原因 |
|---|---|
| Electron | 安装包 60–90MB，空闲内存 150MB+，与硬指标冲突 |
| 全量 UI 组件库（Ant/Eleme/Naive） | 单包 100KB–1MB gzip，且设计语言不可控 |
| lodash 全量 | 24KB gzip 起，按需函数自研 <1KB |
| unified/remark 全家桶 | 100KB+ gzip，仅需解析时可被 markdown-it 替代 |
| Monaco Editor | 2MB+，与体积预算冲突 |
| Tantivy | 索引质量好但 +1.5MB 二进制与更复杂生命周期；FTS5 已满足 |
| 虚拟文件夹 | 违反"磁盘即结构"的产品原则 |
| 私有数据库存正文 | 违反 I1 与可迁移性要求 |
| Svelte 5（原方案） | N96 起改用 React 19：桌面与网页共用一套组件，减少双端分叉；实测首屏仍在 150KB 预算内 |
