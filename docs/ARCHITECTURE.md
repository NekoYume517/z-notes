# Z-Notes 架构设计

> 状态：v0.1（计划阶段）· 日期：2026-12-09
> 目标平台：Windows 10 1809+ / Windows 11（x64），后续可扩展 macOS/Linux
> 关联文档：[TECH-SELECTION.md](./TECH-SELECTION.md) · [MILESTONES.md](./MILESTONES.md) · [BENCHMARK.md](./BENCHMARK.md)

---

## 1. 总览

Z-Notes 是一个 **local-first、文件即数据** 的桌面笔记应用。它由两个进程组成：

- **Rust 主进程（Tauri）**：拥有全部真实能力——文件系统、SQLite 索引、附件、监听、同步客户端。负责一切 I/O 与重计算。
- **WebView2 渲染进程**：只负责渲染与交互。不直接接触文件系统，所有数据通过强类型 IPC 获取。

服务端（M4）是可选组件，独立 crate 与二进制，不参与客户端运行。

### 1.1 设计不变量（违反即架构缺陷）

| # | 不变量 | 落地手段 |
|---|---|---|
| I1 | SQLite 主库是唯一事实来源（v0.2 起） | 必须支持整棵树无损导出为 Markdown + 附件；开源与导出按钮保证不锁定；导入/导出双向可用 |
| I2 | 断网 100% 可用 | 客户端无任何启动期网络请求；同步模块默认不编译/不启动 |
| I3 | 写盘不产生半截文件 | 临时文件 + fsync + 原子替换（见 §14.1） |
| I4 | UI 线程不做 I/O | 所有 `#[tauri::command]` 内部走 `spawn_blocking` 或独立线程池 |
| I5 | 索引落后可接受，丢数据不可接受 | 索引更新是幂等的、可重放的；写文件先于更新索引 |
| I6 | 首屏不加载编辑器 | 编辑器（ProseMirror 全套）走动态 `import()`，只在打开笔记时载入 |
| I7 | 用户文件不被私有格式包裹 | frontmatter 只用 YAML 标量子集；标签、别名写在文件里 |

### 1.2 进程与模块分层

```
┌──────────────────────────────────────────────────────────────┐
│ Renderer (React 19 + TS, strict)                             │
│  shell / explorer / notelist / editor / search / palette     │
│  stores(ExternalStore) ── ipc(tauri-specta generated) ──┐    │
└─────────────────────────────────────────────────┼────────────┘
                                                  │ postMessage / IPC
┌─────────────────────────────────────────────────┼────────────┐
│ Tauri 2 main process                            ▼            │
│  commands/  ← 薄适配层：参数校验、错误映射、事件发射          │
│  ────────────────────────────────────────────────────────    │
│  znotes-core：vault · note · md · index · search · attach    │
│               trash · watcher · atomic                       │
│  znotes-sync（feature = "sync"）：CRDT · 协议 · 加密          │
│  ────────────────────────────────────────────────────────    │
│  platform: std::fs · rusqlite(bundled) · notify · blake3     │
└──────────────────────────────────────────────────────────────┘
```

**依赖方向强制单向**：`commands → znotes-core`；`znotes-core` 不得依赖 Tauri 类型（以便单测、复用、服务端共享协议）。CI 用 `cargo deny` + 自定义脚本检查依赖图。

---

## 2. 工作区（Vault）磁盘布局

```
<vault>/
├─ inbox/                     # 收件箱（迷你捕获窗口默认落点，可配置）
├─ notes/                     # 用户笔记，任意深度目录（与磁盘真实目录 1:1）
│  ├─ 项目/
│  │  ├─ 路线图.md
│  │  └─ assets/              # v7 之前的旧附件文件（只读遗留，不再写入）
│  │     └─ 架构图-3f9a1c2b.png
│  └─ 日记/
├─ assets/                    # v7 之前的根级附件（只读遗留）
└─ .znotes/                   # 应用私有目录
   ├─ index.db                # SQLite + FTS5 + blobs（唯一事实来源，勿删）
   ├─ config.toml             # 工作区设置
   ├─ tags.json               # 标签颜色/层级等纯 UI 元数据
   ├─ trash/                  # 软删除（30 天清理，勿删）
   │  └─ <ts>__<原相对路径>.json + 文件本体
   ├─ cache/
   │  ├─ attachments/<note_id>/assets/   # 附件缓存（可随时删除、按需从 blobs 重建）
   │  ├─ thumbs/              # 缩略图（M3）
   │  └─ autosave/            # 崩溃恢复快照
   └─ sync/                   # M4：同步状态库
```

**规则**

- `.znotes/` 之外的任何文件都属于用户；应用不得写入未声明的隐藏文件。
- **附件字节的唯一事实来源是数据库 `blobs` 表**（v7 起）：`attachments` 行通过 `blob_hash` 引用载荷，磁盘上的 `.znotes/cache/attachments/…` 只是可随时删除、可重建的缓存。移动/重命名笔记不影响附件引用。
- 正文中的附件引用一律使用 **相对缓存目录的 `assets/<name>`**，编辑器的 `noteDir` 即 `<vault>/.znotes/cache/attachments/<note_id>`。
- 旧版本留在 `notes/**/assets/` 与根级 `assets/` 的文件在首次打开笔记时回填进 `blobs`，之后即可安全清理。
- 删除文件一律进 `.znotes/trash/`，30 天后由启动期后台任务清理；`index.db` 与 `trash/` 不可删除，`cache/` 可删除。
- 外部程序（Git、VS Code、Obsidian）修改文件后，watcher 在 ≤2s 内触发增量索引。

---

## 3. 数据流

### 3.1 打开 vault（冷启动关键路径）

```
Rust boot ──► 读 config.toml（同步、<1ms）
           ──► 打开 index.db；检查 schema_version，必要时迁移
           ──► 启动 watcher 线程
           ──► emit("app:ready")
Frontend   ──► 渲染骨架（HTML 内联关键 CSS，见 §10.1）
           ──► invoke list_notes({limit:120, sort:"updated"})
           ──► 渲染首屏列表 → 可交互
```

首屏数据只取 **120 条元数据 + 总数**，绝不把 10k 条一次过 IPC。

### 3.2 编辑与保存

```
ProseMirror transaction
  ├─ 本地视图更新（<16ms）
  ├─ 派生：outline / 字数 / dirty 标记（同步、微秒级）
  └─ 防抖 500ms
       └─ serialize to Markdown（自研 serializer）
            └─ invoke write_note(path, content, expected_mtime)
                 └─ Rust：原子写（temp+fsync+replace）
                      └─ 更新 mtime 缓存 → emit("note:saved", id)
                           └─ watcher 触发索引更新（幂等）
```

- **冲突检测**：`write_note` 携带打开时的 `mtime`；若磁盘 mtime 已变（外部编辑），返回 `Conflict`，前端提示"文件已被外部修改：重新载入 / 覆盖"。
- **崩溃恢复**：每 5s 将编辑器文档快照写入 `.znotes/cache/autosave/<id>.md`；启动时若快照 mtime > 文件 mtime，则询问恢复。

### 3.3 索引更新（增量）

```
fs event (debounce 200ms) 或 写后主动提交
  └─ 快筛：mtime + size 与 files 表一致 → 跳过
       └─ 读取文件（>5MB 只索引前 256KB 正文 + 全文标题）
            └─ 解析 frontmatter / 标题 / [[links]] / 标签
                 └─ 单事务：upsert files、fts、links、file_tags
```

索引更新队列为单写者（专用线程 + 有界 channel），避免 SQLite 写锁竞争。读取使用 WAL 模式，读写并发。

### 3.4 搜索

```
用户输入 ──► 100ms 防抖 ──► invoke search(q, filters, cursor)
  Rust：自研查询解析器 → FTS5 MATCH + 结构化 WHERE
      → 分页（50 条）→ 命中片段（snippet()）+ 高亮区间
```

查询解析在 Rust 完成，避免语法演进时前后端双份实现。

---

## 4. 索引与搜索设计

### 4.1 Schema（v1）

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE files (
  id         INTEGER PRIMARY KEY,
  path       TEXT NOT NULL UNIQUE,      -- vault 相对路径，'/' 分隔
  title      TEXT NOT NULL,             -- 文件名去扩展名 / frontmatter title
  ext        TEXT NOT NULL,
  size       INTEGER NOT NULL,
  mtime_ms   INTEGER NOT NULL,
  content_hash TEXT,                    -- blake3，变化时才计算
  created_ms INTEGER,
  updated_ms INTEGER,
  is_deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_files_mtime ON files(mtime_ms DESC);
CREATE INDEX idx_files_ext   ON files(ext);

-- 词级索引：英文/数字/空格分词中文（配合 trigram 补足）
CREATE VIRTUAL TABLE fts_notes USING fts5(
  title, body, tags,
  content='',                            -- external content，由 files+辅助表维护
  tokenize='unicode61 remove_diacritics 2'
);

-- 子串索引：中文/任意子串（≥3 字符）
CREATE VIRTUAL TABLE fts_trigram USING fts5(
  body,
  content='',
  tokenize='trigram'
);

CREATE TABLE tags (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,             -- 'project/z-notes'
  parent_id INTEGER REFERENCES tags(id)
);

CREATE TABLE file_tags (
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  tag_id  INTEGER NOT NULL REFERENCES tags(id)  ON DELETE CASCADE,
  PRIMARY KEY (file_id, tag_id)
);

CREATE TABLE links (
  src_id      INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  target_text TEXT NOT NULL,             -- [[target]] 原文（未解析也能展示）
  dst_id      INTEGER REFERENCES files(id) ON DELETE SET NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('link','embed')),
  block_id    TEXT
);
CREATE INDEX idx_links_dst ON links(dst_id);
CREATE INDEX idx_links_src ON links(src_id);
```

**为什么三套 FTS**：迁移 2 建立 `unicode61` 与 `trigram` 两套镜像，迁移 3（N57）再加一套 CJK `bigram` 镜像。三套索引各回答一类查询：

| 索引（表） | 分词方式 | 擅长 |
|---|---|---|
| `unicode61`（`nodes_fts` / `blocks_fts`） | 按词边界；连续汉字串是一个 token | 英文词、前缀查询、多词 AND |
| `trigram`（`*_fts_trigram`） | 每 3 个字符一个 token | ≥3 字符的任意子串（含中文长词） |
| `bigram`（`*_fts_bigram`，v3） | 每个相邻 CJK 字符对（两侧均为字母数字）一个 token | 两字 CJK 查询，可命中长汉字串中间 |

`unicode61` 能命中 `中文搜索` 整串，但单独查 `搜索` 只匹配词首；`trigram` 对两字查询无能为力；`bigram` 把 `中文搜索` 索引为 `中文 文搜 搜索`，`搜索` 成为完整 token，因此能命中长串中间。查询路由集中在 `crates/znotes-core/src/search/route.rs`，规则是纯函数：

| 查询形态 | 索引 | MATCH 示例 |
|---|---|---|
| 空白分隔的多个词 | `unicode61`（前缀） | `"alpha"* AND "beta"*` |
| 恰好 2 字符，两侧均为字母数字且至少一个 CJK | `bigram` | `"搜索"` |
| ≥3 字符的单词/短语 | `trigram` | `"中文搜索"` |
| 其余（1 字符、ASCII 两字、含标点的两字如 `中，`） | `unicode61`（前缀） | `"中，"*` |

含标点的两字查询必须留在前缀索引（N67）：`bigram` 表只收录两侧均为字母数字的字符对，路由过去会永远搜不到；而 `unicode61` 的查询分词会丢弃标点，`中，` 等价于前缀 `中*`，仍可命中。索引体积约为正文的 1.8–2.5 倍，其中 `bigram` 约增加 15%（N57 实测）；10k 篇 × 2KB 正文 ≈ 40–60MB，可接受（可重建）。

### 4.2 搜索语法

| 语法 | 含义 |
|---|---|
| `foo bar` | 全文 AND |
| `"exact phrase"` | 短语 |
| `tag:#work` / `tag:work/2026` | 标签（含子标签） |
| `path:项目/` | 路径前缀 |
| `ext:pdf` | 文件类型 |
| `title:路线` | 仅标题 |
| `-word` | 排除 |
| `OR` / `|` | 或（M2 起） |

解析器为手写递归下降（~250 行），输出 `QueryAst`，再编译为 FTS5 MATCH 字符串 + SQL 谓词。非法语法降级为纯文本搜索并提示。

### 4.3 搜索深度上限与被过滤行

搜索只在 FTS 之后才套用 `deleted = 0 AND type = 'note'`：各 FTS 镜像都是 contentless（`content = ''`），把过滤下推进 `MATCH` 查询就得在排序扫描里回连 `nodes`/`blocks`，正是分阶段设计要避免的「每候选一次随机读」，在 10k 笔记库上约慢 5 倍。因此「整批都是被过滤行」时只把候选窗口加宽一次，上限为

`OVERFETCH_MAX = MAX_CURSOR + MAX_LIMIT + 1 = 10401`

这就是本设计的有界保证，也是它的硬上限：**若达到 10401 条（≥ 10401）已删除笔记或文件夹命中查询、且全部排在活结果之前，则活结果不可达**（页面可能为空，尽管存在活匹配）。该上限刻意对齐最深的可寻址 cursor（`MAX_CURSOR = MAX_OFFSET + MAX_LIMIT = 10200`），因此被遮蔽的深度不会超过调用方本来就能翻到的深度——这是既定契约而非缺陷。`tests/search_fts.rs` 用两条边界测试钉住它：`deleted_prefix_beyond_overfetch_max_hides_live_results`（10401 条过滤行遮蔽活结果）与 `a_live_result_at_the_overfetch_ceiling_is_still_found`（10400 条时仍可见），防止以后被当作 bug、用「回连排序扫描」的方式反复返工。

多词查询按词逐个扫描 title/body/tags 的倒排表，1 MiB 正文下的耗时随词数**线性增长**（根因：`make_snippet` 为每个词在整块正文上各定位一次首个匹配）。`bench_1mb_multi_term_latency` 基准记录 1/2/4/8 词的「总耗时 × 单条耗时」：耗时与词数大致线性，空载约 7–10ms/词/条；重负载下 8 词可达 120–140ms（视机器与负载而定），此时才可能超出单条 100ms 预算。该基准只硬性钉住「线性且系数有界」，超出 100ms 的行如实记录在输出里，而非断言掩盖。

### 4.4 反向链接

`links` 表按 `dst_id` 建索引；未解析链接（`dst_id IS NULL`）按 `target_text` 归一化（小写、去空格）与 `files.title` 匹配。解析在索引时进行，标题重命名时用 `UPDATE links SET dst_id = ?` 批量修复，无需全库重扫。

---

## 5. 编辑器设计

### 5.1 选型理由（详见 TECH-SELECTION.md §3）

ProseMirror 原生（非 Tiptap）+ 自研 schema 与 Markdown 序列化。核心原因：

1. 首屏体积：ProseMirror 核心 gzip ≈ 58–65KB，Tiptap 额外 +25–35KB；
2. Markdown 往返必须可控：自研 serializer 决定"未知语法原样保留"，Tiptap 的 HTML-first 模型会引入不可控转换；
3. 表格、任务列表、附件卡片、块引用都需要自定义 NodeView，Tiptap 的封装在这里反而增加抽象成本。

### 5.2 Schema 节点

```
doc
├─ heading(level:1..6)
├─ paragraph
├─ bullet_list / ordered_list / task_list
├─ list_item / task_item(checked)
├─ blockquote
├─ code_block(language)          # 高亮按需加载
├─ table / table_row / table_cell
├─ horizontal_rule
├─ image(src, alt, title)
├─ attachment(src, name, size, mime)   # 卡片视图
├─ math_block / math_inline       # 按需模块
├─ footnote_ref / footnote_def
├─ html_block                     # 无法识别的语法原样保留
└─ marks: strong em strike code link
```

**未知语法策略**：Markdown 中解析器不认识的块/行内语法，序列化为 `html_block`/原样文本节点，保存时逐字节还原。这是"文件不被应用改写"的最后防线。

### 5.3 输入路径性能

- 所有快捷键/工具栏命令都编译为 ProseMirror `Transaction`，不做 DOM 操作。
- 列表虚拟化与编辑器解耦；编辑器只渲染可视区域（浏览器原生 contenteditable 已做行级布局）。
- 大文档（>1MB 或 >5000 行）打开时提示并默认切到 CodeMirror 源码模式。
- 语法高亮：`code_block` 的 NodeView 在进入视口后才 `import()` 对应语言包（Shiki 全量不可接受；采用 `@lezer/highlight` 或 `highlight.js/lib/core` + 按语言 chunk，M2 定版）。

### 5.4 Markdown 往返

- 解析：`prosemirror-markdown` + `markdown-it`（仅打开时加载）。
- 序列化：自研 `serializeDoc(doc): string`，规则表驱动，单测覆盖 100+ 往返样例（含表格、任务列表、脚注、嵌套引用、代码块围栏）。
- 往返测试作为 CI 门禁：`fixtures/md/*.md → parse → serialize → 逐字节比较`。

#### 往返契约与已知有损点

以下几条是刻意约定的行为（不是待修 bug），均有测试钉住：

- **空文档 = 单个换行 `\n`**：解析空文本（`''`）得到空文档，序列化回单个换行；`'\n'` 本身也是不动点。这是既定契约（`normalisation contracts (N74)`）。
- **缩进代码块归一化为围栏代码块**：四空格缩进的代码块保存后写成围栏（```` ``` ````）形式，代码内容逐字节保留，只有围栏拼写改变。理由：CommonMark 的缩进形式无法表达代码块首尾的空行，schema 也不记录"是否缩进"标记；围栏形式无歧义、视觉等价，且避免每次保存都重新判断缩进宽度。故**明确接受归一化**（方案 b），并用 `normalises an indented code block to a fenced block` 测试钉住，防止以后被当作 bug 反复返工。
- **脚注定义原样保留**：`[^id]: …` 及其延续行（缩进正文、懒续行、空行后的缩进段落）作为 `raw_block` 逐字节保存。定义行**前导空格不限宽度**：掩码只认「`[^id]:` 出现在该行第一个非空字符处」，是否真的是定义交给既有三条守卫判定——顶层 4+ 空格缩进会被 `protectedTokenLines` 判成缩进代码块而跳过；列表项内先按所在项内容列（`contentIndent`）去缩进，再要求该行是 `paragraphStartAt`（段首）或紧跟另一个定义。因此列表项内、任意绝对缩进（含三级嵌套列表的 6 空格）的定义都能被掩码并回填；列表项正文里形似定义的行（`- item` 后无空行直接跟 `  [^1]: def`）是懒续行，不会被误掩码。
- **行内代码里的 `<br>` / `|` / 反斜杠保真**：GFM 单元格以 `<br>` 作为块分隔符，但行内代码 span（反引号）内的字面 `<br>` 是代码文本，既不被转义、也不被当作硬换行或列分隔；`a|b` 与反斜杠序列同样按 `2r+1` 奇偶规则往返为固定点（`regressions.test.ts` 的 `literal <br> inside inline code` 一组钉住）。

已知不支持 / 有损（有意为之，非缺陷）：

- **脚注不做语义渲染**：应用不理解脚注引用/定义的渲染语义，只保证源码字节不丢。
- **列表项首行即定义**（`- [^1]: …`，定义与项目符号同一行）不会被掩码；markdown-it 将其作为链接引用定义吞掉——已知限制。
- **行内 HTML**：作为普通文本参与往返，不解析、不 sanitize；`html_block` 逐字节保留但不可富文本编辑。
- **schema 未建模的块**（GFM 表格、任务列表、自定义语法等）以 `raw_block` 逐字节保留，无法在富文本编辑器中直接编辑；表格 / 任务列表经"源码模式"可再识别。
- **源码模式的原文对照（N73 / N88）**：
  - **正常打开的笔记**：只要编辑器里还是打开时那份文档，外壳就把磁盘上的原始字节（`originalMarkdown`）交给源码会话，首次进入源码显示的就是原文。什么都不改再退出时，会话直接交回同一个文档、`dirty` 为 false，外壳跳过保存，磁盘逐字节不变。
  - **有损但原文已知**：原始字节与会话解析结果不能一一对应时（例如源码里的 `\*` 转义会被规范化拼写丢失），会话仍显示原文并报告 `lossy_roundtrip`，首次进入即提示；不改动退出不会写盘。
  - **没有原文可用**：文档来自富文本编辑或由程序直接构造时，桥梁没有原始拼写（`missing_original`）。此时源码只能显示规范化拼写，无法保证"显示即原文"，退出解析也可能把转义符号变成真实格式。源码视图会在首次进入时就给出可见提示，并提供两个选择：**保留原文退出**（不写盘，回到原文档）或**按显示内容保存**（把显示文本经正常退出闸门写一次，再回到富文本）。不做任何选择、也不改动就退出时仍然不写盘（沿用 N73 的未编辑门禁）。
- **块引用内的脚注定义会被吞掉**（`> [^1]: def`）：掩码只按行首缩进判定，不处理 `>` 容器前缀；块引用里的定义行既不会被掩码，markdown-it 又会把它当作块引用内的链接引用定义消费掉，保存后该定义行丢失。**已知缺口，尚未修复**（N74 只登记，不在该轮修复范围内）。
- **段落内的浅缩进续行**（1–3 空格）按 CommonMark 软换行处理，前导缩进会被归一化丢弃（语义等价）。

---

## 6. 附件与回收站

### 6.1 附件导入（v7：数据库 BLOB + 可重建缓存）

```
拖拽/粘贴/导入 → 读取字节 → HEIC/HEIF 可解码则先转 JPEG
              → blake3 全文哈希
  ├─ INSERT OR IGNORE INTO blobs(hash, mime, size, data)   # 唯一事实来源
  ├─ attachments 行记录 blob_hash + path（缓存相对路径）
  └─ 原子写缓存 <vault>/.znotes/cache/attachments/<note_id>/assets/<slug>-<hash8>.<ext>
       └─ 正文引用固定为 assets/<name>（相对缓存目录，笔记移动不影响）
```

- **schema v7**：`blobs(hash PK, mime, size, data, created_at)` + `attachments.blob_hash`（可空，旧行迁移后按需回填）+ `idx_attachments_blob`。迁移只加结构，不移动/删除任何文件。
- **去重**：同一哈希只存一份 BLOB；跨笔记引用共享同一 BLOB，但每个笔记的缓存目录各有一份可删除副本。
- **打开笔记（materialize）**：旧行（`blob_hash IS NULL`）先从记录路径或历史 `assets/` 目录读入 `blobs` 并回填；缓存缺失则从 BLOB 重建；跨目录旧 href 统一改写为 `assets/<name>`；旧 HEIC 行转 JPG 后替换行/blob/href。过程幂等，缺文件只跳过、不丢行。
- **编辑器路径**：`note_directory` 命令返回缓存目录 `.znotes/cache/attachments/<id>`，前端 `assetResolver` 用「缓存目录 + assets/name」解析；真实笔记目录只用于导出层次。
- **导出**：从 `blobs` 读取（旧行无 blob 时才回退到磁盘文件），写到导出目录 `assets/<basename>`；导入统一走 `import_attachment` 自动入库。
- **容量统计**：设置页按 distinct blob 汇总数据库占用，不统计可重建的缓存文件。
- 文件名为原始名 slug 化 + 哈希后缀，避免重名与特殊字符问题。
- 图片内联预览用 Tauri `asset:` 协议（capabilities 限定 vault 目录）。
- 孤儿扫描：blob 存在即视为受管（缓存可重建）；无 blob 的历史行才按旧路径核对文件。强制清理只删除无引用文件，默认只报告不删除。

### 6.2 回收站

- 删除 = 移动到 `.znotes/trash/<epoch_ms>__<相对路径>`，同名冲突加序号。
- 元数据 JSON 记录原路径、删除时间、大小。
- 恢复：目标路径被占用时追加 ` (restored)`；跨盘不可能（同一 vault）。
- 清理：启动后延迟 10s 的后台任务删除 >30 天条目。

### 6.3 OCR（可选）

OCR 是**可选特性**，与默认发行版无关：默认构建不编译任何 OCR/解码依赖，`ocr_attachment` 命令返回稳定的「未启用」错误。

- **默认发行版（不启用任何 feature）**：不含 OCR。
- **`--features ocr`**：只提取**文件内嵌文本**——PDF 文本层、PNG 的 `tEXt`/`zTXt`/`iTXt` 块。没有像素识别；纯栅格图片（无内嵌元数据）不会产出文本。仅额外引入 `flate2`（zlib），保持轻量。
- **`--features ocr-ocrs`（隐含 `ocr`）+ 模型文件**：才有真正的像素识别（纯 Rust `ocrs` + `rten` + `image`）。这是显式 opt-in，会引入较大的神经推理依赖树。

**模型目录与 `ZNOTES_OCR_MODELS`**：`ocr-ocrs` 引擎运行时从 `ZNOTES_OCR_MODELS` 指向的目录读取 `text-detection.onnx` 与 `text-recognition.onnx`；未设置时回退到进程工作目录下的 `./models`。模型缺失时命令层返回可操作的「OCR 模型未安装」提示，而不是静默空结果。

**索引与检索**：识别出的文本不写入笔记索引（`nodes_fts`/`blocks_fts`，附件不是 block，写进去会被下次保存清掉），而是写入独立的 `attachment_text` 表及其 FTS5 镜像。`search` 在标题 > 标签 > 正文之外增加「附件」层级：OCR 命中的附件按 `attachment_text → attachments → node_id` 归属到所有笔记并入结果（同一笔记去重，排在各笔记命中之后），分页与 `has_more` 口径与普通搜索一致。

**失败处理**：引擎报错/超时/panic 时，若文件自带内嵌文本则保留该文本并在结果中附「图片识别失败，已保留文档内文本」说明；没有可回退文本时上报可读错误（命令层映射为 `error` 态并显示原因），不再吞成空成功。

---

## 7. 思维导图与关系图

> 当前构建暂未包含导图、白板两种显示模式与关系图：入口已从编辑器「更多操作」菜单和侧栏移除，模块保留在代码库中，不进入独立 exe。

### 7.1 思维导图（M3）

- **数据源**：当前笔记的标题层级树，或顶层无序列表树（工具栏切换）。
- **布局**：Buchheim 线性时间 tidy tree（自研 ~300 行），横向布局，节点尺寸由文本测量后缓存。
- **渲染**：SVG；节点 ≤300 全量渲染，>300 按视口裁剪 + 折叠默认展开 3 层。
- **回写**：导图是派生视图。所有编辑（新增/删除/改文字/拖拽换父）编译为 ProseMirror transaction 并立即应用到编辑器文档；Markdown 仍是唯一来源。拖拽排序用 `tr.findChildIndex` 计算目标位置。
- **导出**：SVG 直接序列化；PNG 走 `svg → Image → canvas → toBlob`，无第三方库。
- **节点样式**：颜色/图标存于节点文本的 frontmatter 扩展？否——存于 `.znotes/tags.json` 的映射（按节点路径哈希），保证 Markdown 干净。

### 7.2 关系图（M3，可选）

> 当前阶段关系图入口暂时关闭，不随独立 exe 打包（`apps/desktop/src/lib/features/graph` 模块保留在代码库中，后续再启用）。语义关联与本地向量模型的设计存档在分支 `wip/semantic-graph`；模型文件保留在本地 `models/bge-small-zh-v1.5/`（已在 `.gitignore` 中忽略，不进入仓库和 exe）。

- 数据来自 `links` 表；10k 节点时按度数采样（默认保留 top 2000 + 当前笔记邻居），力导向用自研 Verlet（~150 行）或按需加载 `d3-force`（gzip ~12KB）。
- Canvas 渲染，暂停不可见时停止 ticker。

### 7.3 白板（Whiteboard，N35）

白板是**某一篇笔记的一个视图**，不是第二份文档：编辑器持有的 Markdown 正文始终是唯一事实来源，白板只持久化 Markdown 无法表达的呈现状态——每张「章节卡」在画布上的 `x`/`y` 与尺寸、卡片之间的有向连线、以及上次离开时的视口（缩放 + 平移）。这些状态存在 `whiteboard_layouts` / `whiteboard_cards` / `whiteboard_edges` 三张表里，删除笔记时随 `nodes` 级联清空。

- **锚点是章节，而非 block uid**。卡片按「章节锚点」存储，键形如 `section:<层级:标题路径>#<同级序号>`（路径各段用 U+001F 连接；第一个标题之前若有正文，则合成一个 `section:body#0` 的「正文」章节）。之所以不用 `blocks.uid`：编辑器唯一的保存路径（`autosave → write_note → recovery::save_note_body`）每次都会删除全部 block 行、把整段正文重建为一条新 uid 的段落块，块 uid 每次保存都变，按 uid 存的卡第一次保存就全部变孤儿。章节属于文档结构，经过整段替换、正文重排、甚至 Markdown 往返都能得到同一锚点。锚点算法是纯函数（`sections_of`），前后端各有一份完全一致的实现，纯 Markdown 必然产出同一组锚点字符串。
- **孤儿与恢复**：已存卡的锚点不再匹配当前任何章节时即为「孤儿」。`load_layout` 会**报告但不渲染**孤儿，同时保留其行——撤销或重新加回同名标题后，卡片会按原坐标自动恢复；指向缺失章节的连线保留在库存中但不出现在渲染结果里。真正的删除是显式的「清理孤儿布局」（`prune_whiteboard_orphans`），会连同该卡的所有连线一并移除。

> **已知限制（当前取舍）**：锚点是「章节标题路径 + 同级序号」，因此**改动标题、移动父级标题、或增删同名的重复标题，都会让该卡及其子卡变成孤儿并被隐藏**（子卡锚点包含父级标题文本，父级标题一变，子卡一并失配）。孤儿行会保留，可用「清理孤儿布局」移除。这不是缺陷，而是本设计的既定取舍：为了让布局在编辑器每次整段保存之后仍然存活，锚点只能依赖稳定的文档结构，而标题文本本身就是该结构的一部分。按标题文本自动重绑定的兜底策略（当标题在文中唯一存在、仅层级/序号变化时回连）风险较高（会引入「同一标题多处/重名」的歧义与读写期改库），**当前未实现，仅在此登记**。

> **V4 → V6 升级说明**：早期（迁移 4）的白板按 `blocks.uid` 存卡与连线。升级到迁移 6 时两张按块键的表会被重建为章节锚点结构，**旧的 block_uid 卡片与连线被丢弃**（其 uid 在升级时已无法解析回任何内容），**只保留视口**——`whiteboard_layouts` 不含每卡键，摄像机与缩放原样保留。回归测试见 `crates/znotes-core/tests/whiteboard.rs` 的 `upgrading_a_v4_vault_discards_block_uid_layout_but_keeps_viewport`。

---

## 8. IPC 契约与类型绑定

- **生成**：`tauri-specta` 2 + `specta` 2，从 Rust 类型自动生成 `src/lib/ipc/bindings.ts`。CI 校验生成文件与提交一致（`pnpm gen:bindings && git diff --exit-code`）。
- **命名**：命令用动词_名词（`list_notes`、`write_note`、`import_attachment`）。
- **错误**：统一 `AppError { code, message, detail? }`，`code` 为稳定字符串枚举（`NOT_FOUND`、`CONFLICT`、`IO`、`INVALID_QUERY`…），前端按 code 分支，不解析 message。
- **事件**：`note:saved`、`note:external-change`、`index:progress`、`sync:status`。事件只携带 id 与轻量元数据，前端收到后按需拉取。
- **批量**：列表/搜索接口一律支持 `cursor + limit`，禁止"返回全部"。

首批命令（M1）：

```
vault_open(path) -> VaultInfo
vault_list_folders() -> FolderNode[]
list_notes(filter, cursor, limit) -> Page<NoteMeta>
read_note(id) -> NoteContent
write_note(id, content, expected_mtime_ms) -> WriteResult
create_note(parent_path, title) -> NoteMeta
rename_note(id, new_title) -> NoteMeta
move_note(id, new_parent_path) -> NoteMeta
trash_note(id) / restore_note(id)
search(q, cursor, limit) -> Page<SearchHit>
```

---

## 9. 安全模型

- **Tauri capabilities 最小化**：仅 `core:event`、`dialog:open`、`clipboard-manager`、`fs` 的运行时 scope（vault 目录）、`asset` 协议（vault 目录）。不使用 shell 插件。
- **CSP**：`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' asset: http://asset.localhost blob: data:; connect-src 'self' ipc: http://ipc.localhost`
- **路径穿越防护**：所有接受路径的命令先 `canonicalize` 并校验前缀在 vault 内；拒绝 `..`、符号链接逃逸。
- **同步（M4）**：E2EE 密钥由用户口令经 Argon2id 派生，仅内存保存；服务端只见密文与文档 ID。

---

## 10. 性能架构

### 10.1 启动序列（目标 ≤400ms 可交互）

1. **HTML 内联关键 CSS + 主题变量**（构建期注入，消除 FOUC；`prefers-color-scheme` 用内联脚本在首帧前设 `data-theme`）。
2. 前端入口只加载 shell 与列表逻辑（目标 gzip ≤65KB）；编辑器、搜索高亮、导图全部动态导入。
3. Rust 端在 `setup` 中同步打开 SQLite（WAL、`mmap_size=64MB`、`cache_size=-8000`），索引重建/迁移放后台线程，不阻塞首屏。
4. 首屏查询限 120 条 + 总数（`COUNT(*)` 走覆盖索引，10k 行 <2ms）。

### 10.2 列表虚拟化

自研窗口化列表（固定行高 56/64px，分组头吸顶）；滚动时只渲染可视 + 上下各 8 行；数据分页游标加载。

### 10.3 内存控制

- SQLite 页缓存上限 8MB；`mmap_size` 64MB（映射不计入私有提交？需在 BENCHMARK 中按口径测量）。
- WebView2：启动参数限制渲染进程数，禁用不需要的特性（`--disable-features=...`，M0 实测后按需）。
- 前端不保留全量笔记正文：打开过的笔记 LRU 缓存 ≤20 篇，正文 >256KB 不缓存。
- 空闲后主动释放：关闭编辑器时置空 ProseMirror state。

### 10.4 输入延迟

- ProseMirror 事务在 `requestAnimationFrame` 内批处理；NodeView 更新不重建 DOM。
- 输入期间暂停非关键派生计算（大纲 >200 标题时降频到 150ms）。
- 自动保存序列化延迟到 `requestIdleCallback`（有降级）。

---

## 11. 同步架构（M4 预留，不影响 M0–M3 编译）

- **文档粒度**：每篇笔记一个 Yjs doc（yrs 服务端 / y-crdt）；附件按内容哈希独立对象存储。
- **客户端状态**：`.znotes/sync/state.db` 记录 doc 的 `sv`（state vector）、待上传队列、最后同步时间。
- **协议**：`hello → auth → subscribe(doc_ids) → sync_step1/2 → update* → ack`，WebSocket 二进制帧（postcard 序列化）。
- **冲突**：CRDT 合并保证不丢更新；Markdown 投影由确定性 serializer 生成。外部编辑与 CRDT 并发时，以文件 watcher 事件构造等价 Yjs 操作注入（通过保存基线 diff 重建），失败则降级为"文件版本存档 + 提示"。
- **E2EE**：XChaCha20-Poly1305，按 doc 派生密钥；服务端零知识。
- **编译隔离**：`znotes-sync` 为独立 crate，客户端以 `--features sync` 启用；默认构建不包含网络栈依赖（体积与攻击面）。

---

## 12. 目录骨架

```
z-notes/
├─ Cargo.toml                    # workspace
├─ pnpm-workspace.yaml
├─ rust-toolchain.toml
├─ docs/
├─ apps/
│  ├─ desktop/
│  │  ├─ index.html
│  │  ├─ vite.config.ts
│  │  ├─ src/
│  │  │  ├─ main.ts
│  │  │  ├─ lib/
│  │  │  │  ├─ ipc/              # bindings.ts（后端生成）+ 类型封装
│  │  │  │  ├─ stores/           # ExternalStore：notes / layout / settings 等
│  │  │  │  ├─ design/           # tokens.css、Glyph 图标、皮肤
│  │  │  │  └─ features/
│  │  │  │     ├─ shell/         # 三栏外壳：AppShell 状态编排 + workspaceModel / WorkspaceEditorPane / ShellTopBar / ShellOverlays；styles/ 下 9 个 CSS 分区由 AppShell.css 统一 @import
│  │  │  │     ├─ explorer/      # 浏览页：ExplorerTree 状态协调 + explorerDrag / explorerActions / treeKeyboard + Row/Header/Empty/RootDrop 组件 + browseMode
│  │  │  │     ├─ editor/        # ProseMirror 编辑：Editor 会话核心 + EditorToolbar / EditorOverlays / toolbarConfig / editorCommands / editorViewOps / editorActive / editorAttachments（source/ 与 optional/ 走懒加载）
│  │  │  │     ├─ search/        # 搜索页与搜索逻辑
│  │  │  │     ├─ palette/       # 命令面板 / 快速切换
│  │  │  │     ├─ settings/      # 设置各分区
│  │  │  │     ├─ trash/         # 回收站
│  │  │  │     ├─ share/ sync/ collab/  # 分享、同步、协作
│  │  │  │     └─ …              # 其余按功能分目录（tags / links / export / attachments / capture 等）
│  │  │  └─ styles/              # global.css（导入 tokens.css 与 motion.css）、motion.css
│  │  └─ src-tauri/
│  │     ├─ Cargo.toml
│  │     ├─ tauri.conf.json
│  │     ├─ capabilities/default.json
│  │     └─ src/
│  │        ├─ main.rs
│  │        ├─ state.rs
│  │        ├─ commands/
│  │        └─ bindings.rs       # specta export
│  └─ server/                    # M4
├─ crates/
│  ├─ znotes-core/src/
│  │  ├─ lib.rs
│  │  ├─ vault.rs
│  │  ├─ note.rs
│  │  ├─ md/{frontmatter,links,outline,serialize}.rs
│  │  ├─ index/{db,schema,upsert,query}.rs
│  │  ├─ search/parser.rs
│  │  ├─ attachments.rs
│  │  ├─ trash.rs
│  │  ├─ watcher.rs
│  │  └─ atomic.rs
│  └─ znotes-sync/               # M4
├─ scripts/
│  ├─ bench-size.mjs             # 安装包/产物尺寸
│  ├─ bench-startup.ps1          # 冷启动测量
│  └─ bench-mem.ps1              # 工作集/私有字节
└─ .github/workflows/ci.yml
```

---

## 13. 关键接口（Rust，节选）

```rust
// crates/znotes-core/src/atomic.rs
use std::fs;
use std::io::Write;
use std::path::Path;

/// 原子替换写入：同目录临时文件 → fsync → 原子 rename。
/// Windows 下 std::fs::rename 不能覆盖已存在目标，使用 ReplaceFileW 语义。
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let dir = path.parent().ok_or_else(|| std::io::Error::other("no parent"))?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    #[cfg(windows)]
    {
        // 目标存在时用 ReplaceFileW；否则直接 persist
        if path.exists() {
            use std::os::windows::ffi::OsStrExt;
            // 具体 FFI 封装见实现；失败回退到 backup+rename
        }
    }
    tmp.persist(path)?; // 非 Windows / 目标不存在
    // 目录项持久化（Windows 上为 no-op）
    Ok(())
}
```

> 实现阶段会封装 `replace_file_w` 并写集成测试（模拟目标已存在、文件被占用、磁盘满三种情况）。

```rust
// crates/znotes-core/src/index/query.rs
pub struct ListFilter {
    pub folder: Option<String>,
    pub tags: Vec<String>,
    pub ext: Option<String>,
    pub sort: Sort,          // UpdatedDesc | TitleAsc | CreatedDesc
}
pub fn list_notes(db: &Connection, f: &ListFilter, cursor: Option<i64>, limit: u32)
    -> Result<(Vec<NoteMeta>, Option<i64>)>;
```

---

## 14. 关键决策与风险

### 14.1 已定决策

| 决策 | 理由 |
|---|---|
| Tauri 2 而非 Electron | 安装包 ~3.2MB vs ~60MB；复用系统 WebView2 |
| React 19（N96 起） | 桌面与网页共用一套组件，避免双端分叉；自研 ExternalStore 满足细粒度订阅，无需额外状态库；首屏实测 83.5KB gzip，在 150KB 预算内 |
| ProseMirror 原生而非 Tiptap | 省 25–35KB gzip，Markdown 往返完全可控 |
| SQLite FTS5 双索引 | 中文子串检索刚需；索引可重建，代价可接受 |
| 索引库与文件分离 | 满足 I1；支持 Git/外部编辑器 |
| 自研 tidy tree | 无重型依赖，完全掌控回写映射 |
| 前端不直连 fs | 安全边界清晰；所有写操作可审计、可测 |

### 14.2 风险与对策

| 风险 | 概率 | 影响 | 对策 |
|---|---|---|---|
| 空闲内存 60MB 难达标（WebView2 多进程） | 中 | 指标 | M0 建立测量口径；限制进程/特性；若仍超标，如实报告并给出"含 WebView2 进程/仅主进程"两套口径 |
| 中文分词/查询质量 | 中 | 检索体验 | trigram + unicode61 双路；M1 用真实中文语料做召回率评估 |
| Windows 原子替换语义 | 中 | 数据安全 | 封装 ReplaceFileW + 三场景集成测试 |
| ProseMirror 往返破坏未知语法 | 中 | 数据 | raw 节点保留 + 100+ fixtures 门禁 |
| 启动 ≤400ms（冷 WebView2） | 中 | 指标 | 代码分割、内联首帧、DB 异步预热；用 5 次冷启动取中位数 |
| 同步与外部编辑并发 | 高（M4） | 数据 | 基线 diff 注入 + 冲突存档兜底；属性测试覆盖 |
| 10k 笔记列表/搜索 | 低 | 性能 | 游标分页 + 覆盖索引；基准脚本纳入 CI |

---

## 15. 验证方式

```powershell
# 每个里程碑结束执行
pnpm bench:size        # 安装包与前端产物体积
pnpm bench:startup     # 5 次冷启动取中位数
pnpm bench:mem         # 空闲 60s 后的工作集/私有字节
pnpm test              # Vitest + cargo test
pnpm lint              # eslint + clippy -D warnings
```
