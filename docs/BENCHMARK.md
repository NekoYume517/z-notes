# Z-Notes 性能与体积基准规范

> 状态：v0.1（计划阶段）· 所有指标必须有**可复现的测量脚本**，否则不视为达标。

---

## 1. 测量口径（先定义，再测量）

| 指标 | 口径 | 工具 |
|---|---|---|
| 安装包体积 | NSIS `.exe` 文件字节数 | PowerShell `Get-Item.Length` |
| 首屏 JS | 初始加载的 `.js` 文件 gzip 后总和（不含动态 import） | Node `zlib.gzipSync` |
| 冷启动到可交互 | 进程创建 → 首屏列表第一行可见（前端打点经 IPC 回传） | 自研 launcher + 前端 `performance.mark` |
| 空闲内存 | 启动后无操作 60s，读取进程树 | PowerShell `Get-Process`（WorkingSet64 / PrivateMemorySize64） |
| 搜索响应 | `search()` IPC 往返 p50/p95（100 次） | Rust 内置 `Instant`，结果写入 JSON |
| 输入延迟 | 按键 down → 下一帧绘制（`requestAnimationFrame` 差值） | `PerformanceObserver` + 自动化输入 |
| 列表首屏 | 打开 vault → 第 120 行渲染完成 | 前端打点 |

**内存双口径**（必须同时报告）：

1. **应用口径**：Rust 主进程 + 应用专属 renderer 进程。
2. **全进程口径**：上述 + WebView2 browser/GPU 进程（这些进程可能被多个应用共享）。

不得只挑好看的口径报告；若全进程口径超标，明确写出偏差与原因。

---

## 2. 脚本规格

### 2.1 `scripts/bench-size.mjs`

```
输入：apps/desktop/dist/、src-tauri/target/release/bundle/nsis/
输出：JSON + 表格
  - initial_js_gzip_kb（解析 index.html 的 modulepreload/script）
  - chunk 列表与 gzip 大小
  - installer_bytes
门禁：
  - initial_js_gzip_kb > 150 → exit 1
  - installer_bytes > 6 * 1024 * 1024 → exit 1
```

### 2.2 `scripts/bench-startup.ps1`

```
- 清空 WebView2 用户数据目录（可选 --cold）
- 启动 exe，注入环境变量 ZNOTES_BENCH=1
- 前端在首屏列表渲染完成时 invoke bench_mark("interactive")
- Rust 写入 %TEMP%\znotes-bench.json
- 重复 5 次，输出中位数与原始值
门禁：中位数 > 400ms → 失败（M0 起）
```

### 2.3 `scripts/bench-mem.ps1`

```
- 启动应用，等待 --IdleSeconds（默认 60）
- 枚举进程树：主进程、renderer（msedgewebview2.exe 子进程）
- 输出 WorkingSet / PrivateBytes
门禁：应用口径 > 60MB → 警告；全进程口径 > 60MB → 记录偏差（不阻断，M0–M1）
```

### 2.4 `bench:search`（Rust integration bench）

```
- 生成/加载 10k 笔记索引
- 随机抽样 100 条查询（中文 1 字/2 字/3 字/英文/短语/tag:）
- 输出 p50/p95/p99
门禁：p95 > 30ms → 失败
```

### 2.5 `bench:typing`

```
- 打开 2000 行文档，自动输入 1000 字符（每 16ms 一个）
- 记录 input→paint 延迟分布
门禁：p95 > 16ms → 失败
```

---

## 3. CI 门禁

```yaml
# .github/workflows/ci.yml（示意）
jobs:
  lint:        # eslint + tsc --noEmit + cargo clippy -D warnings
  test:        # vitest run + cargo test
  build:       # tauri build（release profile）
  size-gate:   # node scripts/bench-size.mjs
  bench:       # windows runner：startup + mem + search（夜间）
```

- PR 必须通过 lint/test/build/size-gate。
- 夜间任务跑完整基准并归档到 `benchmarks/<date>.json`。
- 基准回归 >10% 时自动开 issue。

---

## 4. 基线记录表（模板）

| 日期 | 里程碑 | 安装包 | 首屏 JS | 冷启动中位数 | 空闲内存（应用/全进程） | 搜索 p95 | 输入 p95 |
|---|---|---:|---:|---:|---|---:|---:|
| — | M0 目标 | ≤6 MB | ≤150 KB | ≤400 ms | ≤60 MB / 记录 | ≤30 ms | <16 ms |
| 2026-12-10 | M0 实测（release，空闲 45s） | 2.11 MiB（2,215,426 B） | 20.65 KB gzip | 未测 | 95.15 MB WS / 33.84 MB Private ｜ 379.42 MB WS / 191.29 MB Private | 未测 | 未测 |

内存实测说明（`scripts/bench-mem.ps1`，WebView2 158.0.4370.61，Windows 11）：

- 应用口径 2 个进程：Rust 主进程 WorkingSet 30.0 MB / Private 6.7 MB；renderer 65.1 MB / 27.2 MB。
- 全进程口径 7 个进程：含 WebView2 browser 121.8 MB、GPU 77.5 MB、network 41.3 MB、storage 21.9 MB、crashpad 21.8 MB。
- **应用口径 WorkingSet 95.15 MB 超出 ≤60 MB 预算**；Private 33.84 MB 在预算内。主因是 WebView2 renderer 的共享 DLL 页计入 WorkingSet。是否改用 Private 作为门禁口径，需在 M1 前明确（见 N50）。

---

## 5. 测试夹具

| 夹具 | 规模 | 生成方式 |
|---|---|---|
| `vault-10k` | 10,000 笔记 / 20MB 正文 / 500 附件 / 2,000 链接 | `scripts/gen-fixture.mjs`（固定随机种子） |
| `md-fixtures` | 120 个 Markdown 文件，覆盖 CommonMark + GFM + 中文 | 手工维护 + 上游规范用例 |
| `big-doc` | 单文件 1MB / 2,000 行 | 脚本生成 |
| `sync-ops` | 10k 随机编辑操作序列 | proptest 生成并固定 seed |

**夹具必须可重复生成**：随机种子写入文件，CI 与本地结果一致。
