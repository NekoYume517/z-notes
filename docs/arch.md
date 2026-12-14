# Z-Notes 架构约定

> 本文件是任务图（`graph/`）核查的架构依据；完整设计见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

## 项目形态

- Windows 桌面笔记应用，Tauri 2 + Rust 主进程 + WebView2 渲染进程。
- 前端：Vite 7 + React 19 + TypeScript（strict）。
- 数据：**SQLite 主库是唯一事实来源**（v0.2 起，已获需求方确认）。Markdown 仅作为导入/导出格式，必须支持整棵树无损批量导出为 md + 附件；开源与导出按钮保证不锁定。
- 服务端（M4）为可选独立 crate，默认构建不包含。

## 模块边界

| 层 | 路径 | 职责 | 允许依赖 |
|---|---|---|---|
| UI | `apps/desktop/src/` | 渲染、交互、编辑器、命令面板 | 仅通过 `lib/ipc` 调用后端 |
| IPC | `apps/desktop/src/lib/ipc/` | tauri-specta 生成的绑定与封装 | — |
| Commands | `apps/desktop/src-tauri/src/commands/` | 参数校验、错误映射、事件发射 | `znotes-core` |
| Core | `crates/znotes-core/src/` | vault、笔记 CRUD、Markdown 元数据、索引、搜索、附件、回收站、监听、原子写 | 仅标准库与通用 crate |
| Sync | `crates/znotes-sync/` | CRDT、同步协议、E2EE | 不依赖 Tauri |
| Server | `apps/server/` | axum + WebSocket 同步服务端 | `znotes-sync` |

强制规则：

- `znotes-core` 不得依赖 Tauri 类型。
- 前端不得直接访问文件系统；所有 I/O 经 IPC。
- 跨层类型由 specta 生成，禁止手写重复类型。

## 目录骨架

```
apps/desktop/{index.html,vite.config.ts,src/,src-tauri/}
crates/znotes-core/src/{vault,note,md,index,search,attachments,trash,watcher,atomic}.rs
crates/znotes-sync/src/
apps/server/src/
scripts/
docs/
```

## 不变量

1. SQLite 主库是唯一事实来源；Markdown 是导入/导出格式，必须能无损导出整棵树（开源 + 导出按钮保证不锁定）。
2. 写盘必须原子：临时文件 + fsync + 原子替换。
3. 断网可用；启动期无网络请求。
4. 首屏不加载编辑器（ProseMirror 走动态 import）。
5. 未知 Markdown 语法原样保留，不被序列化器改写。
6. 所有路径操作限定在 vault 内，拒绝穿越。

## 构建与验证

- 前端：`pnpm build`、`pnpm test`（Vitest）、`pnpm lint`。
- Rust：`cargo build`、`cargo test`、`cargo clippy -- -D warnings`。
- 打包：`pnpm tauri build`（NSIS）。
- 基准：`pnpm bench:size`、`pnpm bench:startup`、`pnpm bench:mem`、`pnpm bench:search`。
- 门禁：lint → test → build → size gate；见 [BENCHMARK.md](./BENCHMARK.md)。
