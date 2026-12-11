# Z-Notes 性能与体积基准规范

> 状态：v0.1（计划阶段）· 所有指标必须有**可复现的测量脚本**，否则不视为达标。

---

## 1. 测量口径（先定义，再测量）

| 指标 | 口径 | 工具 |
|---|---|---|
| 安装包体积 | NSIS `.exe` 文件字节数 | PowerShell `Get-Item.Length` |
| 首屏 JS | 初始加载的 `.js` 文件 gzip 后总和（不含动态 import） | Node `zlib.gzipSync` |
| 冷启动到可交互 | 进程创建 → 首屏列表第一行可见（前端打点经 IPC 回传） | 自研 launcher + 前端 `performance.mark` |
| 空闲内存 | 启动后无操作 60s，读取进程树；**门禁取应用口径 Private** | PowerShell `Get-Process`（WorkingSet64 / PrivateMemorySize64） |
| 搜索响应 | `search()` IPC 往返 p50/p95（100 次） | Rust 内置 `Instant`，结果写入 JSON |
| 输入延迟 | 按键 down → 下一帧绘制（`requestAnimationFrame` 差值） | `PerformanceObserver` + 自动化输入 |
| 列表首屏 | 打开 vault → 第 120 行渲染完成 | 前端打点 |

**内存双口径与门禁口径**（必须同时报告）：

1. **应用口径**：Rust 主进程 + 应用专属 renderer 进程。
2. **全进程口径**：上述 + WebView2 browser/GPU/network 等全部后代进程（这些进程可能被多个应用共享）。

每个口径同时报告两个数字：

| 数字 | 含义 | 用途 |
|---|---|---|
| Private（`PrivateMemorySize64`） | 进程私有提交内存（commit charge），不含共享页 | **验收主门禁：应用口径 Private ≤ 60 MB** |
| WorkingSet（`WorkingSet64`） | 进程当前驻留物理内存，含映射的共享只读页（如 WebView2 的 DLL） | 参考值，只报告 |

**N50 决策（2026-12-11）**：门禁取应用口径 Private（当前实测 33.84 MB，达标）；WorkingSet 与全进程口径作为参考值一并报告，不参与 pass/fail。理由：

- WebView2 renderer 的 WorkingSet 里相当一部分是 `msedgewebview2` 共享的只读 DLL 页，多个应用同时运行时分摊，不是本应用的独占内存成本。
- Windows 任务管理器「内存」列显示的是私有工作集（private working set），既不同于 `WorkingSet64`（含共享页），也不同于 `PrivateMemorySize64`（私有提交）；用 WorkingSet 做门禁容易把统计口径差异误判成产品回归。
- 全进程口径还包含 browser/GPU/network 等进程，这些进程可能被同机其他 WebView2 应用共享，同样不能线性归因给 Z-Notes。

不得只挑好看的口径报告：WorkingSet 与全进程数字仍然必须如实列出，并标注为参考值。本次不判定 WorkingSet 必须达标，因此不附优化清单；若未来因低内存设备等需求改为以 WorkingSet 为门禁，再单独评估 WebView2 启动参数、常驻脚本与非首屏模块的推迟加载。

---

## 2. 脚本规格

### 2.1 `scripts/bench-size.mjs`

```
用法：node scripts/bench-size.mjs [--root <仓库根>] [--bundle <nsis 目录>] [--require-installer] [--json]

输入：apps/desktop/dist/、target/release/bundle/nsis/
  （Cargo workspace 的 target 在仓库根；同时兼容旧布局
    apps/desktop/src-tauri/target/release/bundle/nsis/，两者都扫）
输出：JSON + 表格
  - initial_js_gzip_kb（解析 index.html 的 modulepreload/script）
  - chunk 列表与 gzip 大小
  - installer_bytes
门禁：
  - initial_js_gzip_kb > 150 → exit 1
  - installer_bytes > 6 * 1024 * 1024 → exit 1
  - 未找到安装包：默认跳过（exit 0）；带 --require-installer → exit 1
```

**安装包查找规则**

- `--bundle <目录>` 可覆盖默认根；不传时扫描 `target/release/bundle/nsis` 与
  `apps/desktop/src-tauri/target/release/bundle/nsis`。
- 查找是**递归**的，最大深度 6 层（扫描根自身为第 0 层）；超过深度的 `.exe` 不会被命中。
  当前 CI 上传已收窄为单一路径，下载后是扁平的 `ci-artifacts/nsis/*.exe`；递归是为了兼容
  旧版 workflow（两路径上传）留下的嵌套布局 `ci-artifacts/nsis/target/release/bundle/nsis/*.exe`。
- 跳过 `node_modules`、`.git` 目录与符号链接（避免环）；不可读目录静默跳过。
- 候选 `.exe` 中优先文件名匹配 `setup|installer`（不区分大小写）的；没有匹配项时
  回退到任意 `.exe`（兼容自定义产物名）。同类候选取 `mtime` 最新。

**`--require-installer`：本地与 CI 的口径差异**

- CI `size-gate` 使用 `node scripts/bench-size.mjs --bundle ci-artifacts/nsis --require-installer`：
  下载 artifact 后找不到安装包必须 **fail**，不能静默 skip（N49 之前的回归即由此产生）。
- 本地 `pnpm bench:size` 不带该开关：还没 `tauri build` 时 installer 门禁记为
  `skipped`、整体 exit 0，只校验首屏 JS；`--json` 输出中 `gates.installer` 为 `"skipped"`。
- 无论哪种模式，JSON 都带 `requireInstaller`、`bundleRoots`、`bundleScanMaxDepth` 字段，
  便于 CI 日志与消费方区分“未找到但允许跳过”与“必须找到”。

**脚本自身回归**：`scripts/bench-size.test.mjs`（`node:test`，6 个用例）覆盖嵌套目录命中、
空目录/不存在目录在 require 模式下 exit 1、不带开关时 skipped、`setup|installer` 优先、
深度上限。本地与 CI 都通过 `pnpm test:scripts`（即 `node --test scripts/*.test.mjs`）运行。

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
- 输出每个口径的 WorkingSet / PrivateBytes
- 主门禁：应用口径 Private ≤ 60MB → pass；写入 JSON 的 verdict 字段
- 参考：应用口径 WorkingSet、全进程口径 WorkingSet/Private 一并输出，不参与 pass/fail
- 退出码：采集成功且 verdict.pass → 0；采集失败或门禁失败 → 1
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
  test:        # vitest run + pnpm test:scripts（脚本回归）+ cargo test
  build:       # tauri build（release profile）
  size-gate:   # node scripts/bench-size.mjs --bundle ci-artifacts/nsis --require-installer
  bench:       # windows runner：startup + mem + search（夜间）
```

- PR 必须通过 lint/test/build/size-gate。
- `test` job 运行 `pnpm test:scripts`（`node --test scripts/*.test.mjs`，Node 24），
  脚本回归失败会直接挡住 build/size-gate。
- 夜间任务跑完整基准并归档到 `benchmarks/<date>.json`。
- 基准回归 >10% 时自动开 issue。

---

## 4. 基线记录表（模板）

| 日期 | 里程碑 | 安装包 | 首屏 JS | 冷启动中位数 | 空闲内存（应用/全进程） | 搜索 p95 | 输入 p95 |
|---|---|---:|---:|---:|---|---:|---:|
| — | M0 目标 | ≤6 MB | ≤150 KB | ≤400 ms | 应用 Private ≤60 MB（其余口径记录为参考） | ≤30 ms | <16 ms |
| 2026-12-10 | M0 实测（release，空闲 45s） | 2.11 MiB（2,215,426 B） | 20.65 KB gzip | 未测 | 95.15 MB WS / 33.84 MB Private ｜ 379.42 MB WS / 191.29 MB Private | 未测 | 未测 |
| 2026-12-11 | N50 口径决策（沿用 2026-12-10 实测，未重测） | — | — | 未测 | **应用 Private 33.84 MB → pass**（门禁 ≤60 MB）；参考：应用 WS 95.15 MB、全进程 WS 379.42 MB / Private 191.29 MB | 未测 | 未测 |
| 2026-12-11 | v0.1.0 首版安装包（全功能：协作/分享/账号/浏览器端） | 3.06 MiB（3,208,649 B，sha256 f0609ed9…db3ca9） | 81.42 KB gzip | 未重测（沿用 2026-12-10 空闲内存实测） | 未重测 | 未重测 | 未重测 |

大文档实测（2026-12-10，`cargo test -p znotes-core --test bench_large_note -- --ignored --nocapture`，debug profile）：

| 文档规模 | 块数 | 读取 get_note 中位 | p95 | 解析（前端）中位 |
| --- | ---: | ---: | ---: | ---: |
| 120 KB（约 3.7k 行） | 729 | 5.7 ms | 6.7 ms | 17 ms |
| 1 MB | 6,176 | 44 ms | 49 ms | 133 ms |
| 5 MB | 30,726 | 377 ms | 530 ms | 813 ms |

前端解析为 `apps/desktop/bench/md-large.bench.ts`（jsdom，debug 构建）实测；序列化 1 MB 为 21 ms、5 MB 为 97 ms，md→editor 适配 1 MB 为 36 ms。

结论与待办：

- 1 MB 是「打开明显变慢但仍可用」的分界，与 `docs/ARCHITECTURE.md`「>1MB 或 >5000 行提示切源码模式」的设计一致，该提示尚未实现（见 N59）。
- 5 MB 单次读取约 0.4 s、解析约 0.8 s，**必须**有上限保护，否则打开即卡死；架构里的「>5MB 只索引前 256KB」尚未实现。

体积实测口径（`scripts/bench-size.mjs`）：

- 安装包取 `target/release/bundle/nsis/`（递归，深度 6，优先 `setup|installer` 命名）下最新 `.exe` 的字节数；
  本地 `pnpm bench:size` 若尚未打包会把 installer 记为 `skipped`，表中数字必须来自真实产出的安装包。
- CI 的 size-gate 用 `--require-installer`，缺少安装包直接失败，因此 CI 不会产出“看起来通过”的空基线。

内存实测说明（`scripts/bench-mem.ps1`，WebView2 158.0.4370.61，Windows 11）：

- 应用口径 2 个进程：Rust 主进程 WorkingSet 30.0 MB / Private 6.7 MB；renderer 65.1 MB / 27.2 MB。
- 全进程口径 7 个进程：含 WebView2 browser 121.8 MB、GPU 77.5 MB、network 41.3 MB、storage 21.9 MB、crashpad 21.8 MB。
- 应用口径 **Private 33.84 MB，通过 ≤60 MB 主门禁**；应用口径 WorkingSet 95.15 MB 超出 60 MB，主因是 WebView2 renderer 的共享只读 DLL 页计入 WorkingSet，按 N50 决策作为参考值报告，不参与 pass/fail。
- 全进程口径 Private 191.29 MB / WorkingSet 379.42 MB 同样只作参考：它包含 browser/GPU/network 等可被同机其他 WebView2 应用共享的进程，不能线性归因给本应用。
- 脚本 `scripts/bench-mem.ps1` 现在同时输出上述两套数字，并在 JSON `verdict` 中给出 `pass`；验收命令以应用口径 Private 为准。

---

## 5. 测试夹具

| 夹具 | 规模 | 生成方式 |
|---|---|---|
| `vault-10k` | 10,000 笔记 / 20MB 正文 / 500 附件 / 2,000 链接 | `scripts/gen-fixture.mjs`（固定随机种子） |
| `md-fixtures` | 120 个 Markdown 文件，覆盖 CommonMark + GFM + 中文 | 手工维护 + 上游规范用例 |
| `big-doc` | 单文件 1MB / 2,000 行 | 脚本生成 |
| `sync-ops` | 10k 随机编辑操作序列 | proptest 生成并固定 seed |

**夹具必须可重复生成**：随机种子写入文件，CI 与本地结果一致。
| 2026-12-12 | v0.1.0 界面重做 + 分享重做 + 登录即同步 | 3.06 MiB（3,211,104 B，sha256 32fa3c18…808d7b） | 83.03 KB gzip（桌面端）/ 24.55 KB（网页端） | 未重测 | 未重测 | 未重测 | 未重测 |
| 2026-12-12 | v0.1.0 编辑器交互 + 分享前同步（重打包） | 3.07 MiB（3,216,375 B，sha256 42c2c584…6149ff） | 83.53 KB gzip（桌面端）/ 24.56 KB（网页端） | 未重测 | 未重测 | 未重测 | 未重测 |
