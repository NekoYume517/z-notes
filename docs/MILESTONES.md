# Z-Notes 里程碑计划（M0–M4）

> 版本：v0.1 · 日期：2026-12-09
> 估算基于 1 名全栈工程师全职投入；多人并行时按依赖关系压缩。
> 每个里程碑结束时必须产出：功能演示 + 基准报告 + 更新后的风险清单。

---

## 依赖关系

```mermaid
graph LR
  M0[M0 骨架与基准] --> M1[M1 本地核心]
  M1 --> M2[M2 检索与链接]
  M1 --> M3[M3 可视化增强]
  M2 --> M4[M4 同步与协作]
  M3 -.可选.-> M4
```

M2 与 M3 可并行（若有两名工程师），但共享编辑器与索引接口，需先冻结 M1 的 IPC 契约。

---

## M0 — 骨架、设计系统、基准（2 周）

### 范围

1. pnpm + Cargo workspace 初始化；Tauri 2 + Vite 7 + Svelte 5 + TS strict。
2. 设计系统：tokens（8pt 栅格、灰阶 + 1 强调色、圆角 6/10）、深/浅主题、无闪白注入。
3. 三栏布局：可折叠、可拖拽调宽、宽度持久化；空状态与骨架屏。
4. 命令注册框架 + 快捷键分发（Ctrl+P / Ctrl+Shift+P 占位）。
5. IPC 基座：tauri-specta 生成 bindings，`ping` 命令端到端跑通。
6. 基准脚本：`bench:size`、`bench:startup`、`bench:mem`；CI 四连（lint → test → build → size gate）。
7. NSIS 打包配置（图标、WebView2 bootstrapper、安装目录）。

### 验收标准

| # | 标准 | 测量方法 |
|---|---|---|
| A1 | 安装包 ≤6 MB | `pnpm bench:size` 读取 `target/release/bundle/nsis/*.exe` |
| A2 | 冷启动可交互 ≤400 ms | 5 次冷启动（清 WebView2 缓存目录）取中位数 |
| A3 | 首屏 JS ≤150 KB gzip | `bench:size` 汇总初始 chunk |
| A4 | 深浅主题切换无闪白 | 录屏逐帧检查 + `prefers-color-scheme` 模拟 |
| A5 | 三栏拖拽/折叠状态重启后保持 | 手动 + Playwright 截图对比 |
| A6 | CI 全绿，clippy 零警告 | GitHub Actions |
| A7 | 内存基线已记录（两套口径） | `bench:mem` 输出写入 BENCHMARK.md 基线表 |

### 验证命令

```powershell
pnpm install
pnpm tauri build
pnpm bench:size
pnpm bench:startup -Runs 5
pnpm bench:mem -IdleSeconds 60
```

### 风险出口

- 若 A2 不达标：优先做 HTML 内联 + 代码分割；禁止引入 SSR 服务器。
- 若 A1 不达标：检查是否误引入默认 features（如 `tauri/icon-png`、devtools）。

---

## M1 — 编辑器、文件夹、存储、搜索（4 周）

### 范围

1. Vault 打开/切换（最近工作区列表）、无限层级文件夹（磁盘映射）。
2. 笔记 CRUD：新建、重命名、移动、删除（删除在 M2 接入回收站，M1 先直接删除并明确提示）。
3. 笔记列表：虚拟化、分页游标、排序（更新时间/标题/创建时间）。
4. 编辑器：ProseMirror schema、Markdown 解析/序列化、工具栏、快捷键全集、任务列表、表格、代码块。
5. 自动保存（500ms 防抖）+ 原子写 + 冲突检测 + 5s 崩溃快照恢复。
6. 源码模式（CodeMirror 6 按需加载）；大纲面板；字数统计。
7. SQLite 索引 + 增量更新（watcher）+ FTS5 基础搜索（标题/正文）。
8. 粘贴图片落盘 `assets/` + 相对路径引用。

### 验收标准

| # | 标准 | 测量方法 |
|---|---|---|
| B1 | 10,000 篇笔记首屏列表 ≤1 s | 生成 10k fixture，`bench:startup` 计时到列表渲染完成 |
| B2 | 搜索响应 ≤30 ms（p95） | `cargo bench` / 内置 timing，100 次随机查询 |
| B3 | 输入延迟 p95 <16 ms | 自动化输入 1000 字符，`PerformanceObserver` 记录 |
| B4 | Markdown 往返保真 | `fixtures/md/` 100+ 样例逐字节比较，CI 门禁 |
| B5 | 原子写不损坏文件 | 集成测试：写入中 kill 进程，重启后文件完整 |
| B6 | 外部修改 ≤2 s 同步到 UI | 脚本修改文件，测量事件到列表刷新 |
| B7 | 编辑器 chunk 不进入首屏 | 构建产物分析 + 网络瀑布图 |
| B8 | 单篇 1MB Markdown 可打开（源码模式降级） | 手动 + 计时 |

### 验证命令

```powershell
cargo test -p znotes-core
pnpm test
pnpm bench:search --notes 10000
pnpm bench:typing
pnpm bench:startup --vault .\fixtures\vault-10k
```

### 关键测试夹具

- `fixtures/md/`：CommonMark 全特性 + GFM 表格/任务列表 + 中文混排 + 脚注 + 原始 HTML。
- `fixtures/vault-10k/`：生成脚本（`scripts/gen-fixture.mjs`），含 10k 笔记、500 附件、2000 链接。

---

## M2 — 双链、附件、标签、命令面板、回收站（4 周）

### 范围

1. `[[标题]]` 自动补全、`![[附件]]` 嵌入、别名 `[[标题|显示名]]`。
2. 反向链接面板、未解析链接列表、悬停预览（懒加载渲染摘要）。
3. 附件管理器：哈希去重、占用统计、孤儿扫描（只报告）。
4. 标签系统：frontmatter 解析/写回、标签树（`a/b/c`）、颜色、交叉筛选（标签 × 文件夹）。
5. 命令面板：所有操作可检索执行；快速切换（Ctrl+P）。
6. 回收站：软删除、恢复、30 天自动清理。
7. 收藏/置顶/最近打开；多选批量操作；右键菜单；侧边栏拖拽移动与排序。
8. 搜索语法：`tag:` `path:` `ext:` `"短语"` `-排除`，结果高亮与跳转定位。

### 验收标准

| # | 标准 | 测量方法 |
|---|---|---|
| C1 | 反链正确率 100% | 固定语料：50 篇、200 链接的期望表，自动化比对 |
| C2 | 附件哈希去重生效 | 同文件导入两次，磁盘只新增一份 |
| C3 | 标签交叉筛选 ≤50 ms（1000 标签） | 基准脚本 |
| C4 | 命令面板覆盖全部命令 | 命令注册表遍历测试，每个命令可被搜索到 |
| C5 | 回收站恢复后内容与路径完全一致 | 集成测试（含同名冲突场景） |
| C6 | 搜索语法解析健壮性 | 500 条合法/非法查询 fuzz，无 panic |
| C7 | 悬停预览首帧 ≤100 ms | 手动计时 + 事件日志 |

### 验证命令

```powershell
cargo test -p znotes-core --test links --test tags --test trash
pnpm test -- --run features/palette features/search
pnpm bench:search --suite syntax
```

---

## M3 — 思维导图、关系图、迷你捕获（3 周）

### 范围

1. 思维导图：标题树/列表树生成、节点编辑、拖拽换父与排序、折叠、主题色、备注、图标。
2. 导图 → Markdown 双向回写（以编辑器文档为唯一源）。
3. 导出 SVG / PNG。
4. 关系图：`links` 数据、采样、虚拟化、拖拽固定、聚焦当前笔记邻居。
5. 迷你捕获窗口（全局快捷键）→ 收件箱；每日笔记。
6. 可选模块：KaTeX、Mermaid（按需动态加载 + 首次使用时提示体积）。

### 验收标准

| # | 标准 | 测量方法 |
|---|---|---|
| D1 | 500 节点导图拖拽 ≥55 fps | Chrome DevTools Performance 录制 |
| D2 | 导图编辑回写后 Markdown 合法 | parse → serialize 往返 + 结构断言 |
| D3 | 10k 节点关系图首帧 ≤1 s | 采样后测量（默认上限 2000 节点） |
| D4 | 迷你捕获从按下快捷键到可输入 ≤200 ms | 手动/脚本计时 |
| D5 | 导出 SVG 可在浏览器/Inkscape 正常打开 | 快照测试 + 人工检查 |
| D6 | 可选模块不进入首屏/编辑器首载 | 构建产物分析 |

### 验证命令

```powershell
pnpm test -- --run features/mindmap
pnpm bench:fps --scenario mindmap-500
pnpm bench:startup --scenario capture-window
```

---

## M4 — 同步服务端、CRDT、E2EE（5–6 周）

### 范围

1. `znotes-sync` crate：协议类型、Yjs 文档管理、增量更新、状态向量。
2. 服务端：axum + WebSocket + 存储（SQLite/Postgres 二选一，默认 SQLite 单机）。
3. 客户端同步状态机：离线队列、重连退避、冲突可视化。
4. E2EE：Argon2id 派生、XChaCha20-Poly1305、密钥轮换（可选）。
5. 账号：自建 OIDC（可选本地账号模式）。
6. 协作：单篇分享链接（只读/可编辑、有效期）、多人光标、评论。
7. Docker + docker-compose 部署；健康检查与迁移。

### 验收标准

| # | 标准 | 测量方法 |
|---|---|---|
| E1 | 双端离线编辑 → 联网合并无数据丢失 | proptest 随机操作序列 10k 次 + 人工场景 |
| E2 | 三方并发合并收敛 | 属性测试：任意交错更新后三方文档一致 |
| E3 | E2EE 服务端零明文 | 服务端抓包/数据库检查，断言无明文片段 |
| E4 | 100 并发文档同步吞吐 ≥50 ops/s | 压测脚本（k6/自研） |
| E5 | 断网 24h 后重连增量同步正确 | 模拟网络分区测试 |
| E6 | Docker 一键起服 | `docker compose up -d` + 健康检查 |
| E7 | 同步状态 UI 与实际一致 | 状态机单测 + 手动断开网络验证 |

### 验证命令

```powershell
cargo test -p znotes-sync --features proptest
cargo test -p znotes-server
docker compose up -d --build
pnpm bench:sync --clients 100 --docs 100
```

---

## 时间线与交付物汇总

| 里程碑 | 周期 | 累计 | 主要交付物 |
|---|---|---|---|
| M0 | 2 周 | 2 周 | 可安装空壳、设计系统、基准报告 v0 |
| M1 | 4 周 | 6 周 | 可用的本地笔记 + 搜索 MVP |
| M2 | 4 周 | 10 周 | 完整检索/链接/标签/回收站 |
| M3 | 3 周 | 13 周 | 导图/关系图/捕获窗口 |
| M4 | 6 周 | 19 周 | 同步服务端 + 协作 + E2EE |

**每个里程碑的 Definition of Done**：

- 功能验收表全绿；
- 基准报告更新（与上一里程碑对比，体积/启动/内存/搜索四项）；
- 新增依赖已登记（TECH-SELECTION.md §6）；
- 文档更新（用户手册对应章节 + 快捷键表）；
- 已知问题清单与下阶段风险。

---

## 里程碑之外的持续工作

| 事项 | 频率 | 负责 |
|---|---|---|
| 体积/启动基准 | 每次合并到 main | CI |
| 依赖审计（`cargo deny` / `pnpm audit`） | 每周 | CI |
| 10k 笔记本回归 | 每日 | CI（夜间） |
| 往返保真 fixtures 扩充 | 发现新语法时 | 开发 |
| 备份/导出校验 | 每个里程碑 | QA |
