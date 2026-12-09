# Z-Notes 文档索引

| 文档 | 内容 | 状态 |
|---|---|---|
| [../graph/graph.prg](../graph/graph.prg) | 任务图：功能范围与验收的权威来源 | 随状态同步 |
| [ARCHITECTURE.md](./ARCHITECTURE.md) | 分层、数据流、索引 schema、IPC 契约、目录骨架、风险 | v0.1 |
| [TECH-SELECTION.md](./TECH-SELECTION.md) | 选型矩阵、体积/内存/启动测算、依赖准入、否决方案 | v0.1 |
| [MILESTONES.md](./MILESTONES.md) | M0–M4 范围、验收标准、验证命令 | v0.1 |
| [BENCHMARK.md](./BENCHMARK.md) | 指标口径、脚本规格、CI 门禁、基线模板 | v0.1 |

## 阅读顺序

1. 功能范围与验收以 `graph/graph.json` / `graph.prg` 为权威来源；
2. `ARCHITECTURE.md` §1 的不变量与 §13 的关键接口是后续所有实现的约束；
3. `TECH-SELECTION.md` §6 是依赖准入的唯一登记处；
4. 每个里程碑开始前，按 `MILESTONES.md` 的验收表建立对应基准用例。

## 文档维护规则

- 架构决策变更必须同时更新 `ARCHITECTURE.md` §14 与 `TECH-SELECTION.md`；
- 新增依赖必须登记到 `TECH-SELECTION.md` §6；
- 基准数字只写实测值，估算值必须标注"估算"。
