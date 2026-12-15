# AGENTS.md — Z-Notes 修改与测试指南

本文件写给后续接手 Z-Notes 的代理/开发者：说明项目结构、这次「格式工具栏吸附单行与限宽」是怎么改的、以及如何测试和交付。界面设计理念与完整视觉规范见 `docs/DESIGN.md`，人工验收清单见 `docs/ACCEPTANCE-LOCAL.md`。

## 1. 项目速览

- 桌面端：Tauri 2 + Rust（`crates/znotes-core`、`apps/desktop/src-tauri`）。
- 前端：React 19 + TypeScript + Vite + ProseMirror（`apps/desktop/src/lib`）。
- 设计令牌与视觉规范：`apps/desktop/src/lib/design/tokens.css`、`docs/DESIGN.md`。
- 独立版构建产物：`target/release/znotes-desktop.exe`（只构建 `--no-bundle`，不生成安装包）。
- 用户是产品经理：汇报用中文、讲产品效果与用户影响，不堆代码术语；不要破坏用户真实笔记库（测试用隔离笔记库或只读验证）。

## 1.5 当前三栏架构与状态保持（2026-12-16 重构）

用户确认的结构：**最左功能栏（首页 / 浏览 / 搜索 / 回收站 / 设置）+ 中间页签内容栏 + 最右持久化编辑器**；首页/开屏为「最近编辑 + 编辑器」两栏分屏。

### 修改要点

- `WorkspaceNav.tsx`：左侧 88px 功能栏，5 个页签按钮（图标在上文字在下，设置固定在底部），点击调用 `AppShell` 的 `switchTab`。
- `WorkspaceHome.tsx/.css`：重写为首页左侧「最近编辑」列表，按 `updated_at` 倒序列出全部笔记（含根目录笔记）、父级路径与时间，点击 `openNoteById` 在右侧编辑器打开；空态提供新建。
- `ExplorerTree.tsx/.css`：中间浏览栏有两种常驻模式（内部 `browseMode: 'tree' | 'directory'`）：
  - `tree`：完整目录树（文件夹 + 各级笔记，根目录笔记直接可见），移除旧的「文件夹/完整目录」切换；
  - `directory`：类似文件管理器，只显示当前目录直属项；顶部「‹ 返回上一个目录」按钮（`dirHistory` 栈，根目录禁用）+ 当前路径；`enterDirectory/goBackDirectory` 处理进入与返回；空态有新建按钮。
- `SearchPanel.tsx/.css`：新增 `embedded`/`active` props，搜索从全屏模态改成搜索页签里的嵌入面板；输入自动聚焦，点击结果打开笔记但不关闭搜索；Esc 在嵌入态清空关键词。
- `TrashPanel.tsx`：新增 `active` prop，切回回收站页签时重新拉取列表但不重置本地筛选词。
- `AppShell.tsx`：
  - `activeTab: WorkspaceTab` 取代旧 `viewMode`；`switchTab(next)` 只切换 tab + `publish()`，**不调用** `settleEditor()` / flush / dispose，不卸载编辑器；
  - 三栏布局：`split-main` 内含始终挂载的 `workspace-middle`（首页/浏览/搜索三个 `workspace-tab-panel` 用 `hidden` 切换）与 `workspace-editor`（首页、浏览、搜索共用同一编辑器会话）；回收站/设置首次访问后也保持挂载，用 `hidden` 切换；
  - `restoreLastNote` 不再切到 note 视图，启动默认停在 `home` 并把上次笔记载入右侧；
  - 顶栏去掉旧搜索胶囊和移动端抽屉，保留品牌/面包屑/命令面板/专注写作/新建；
  - `openNoteById` 不再改变页签（只在从回收站/设置打开时切回浏览）；`handleSearchOpen` 打开结果后留在搜索页签。
- `stores/notes.ts`：`patchSavedNote` 保存后同步 `tree` 节点的 `updated_at`，让首页最近编辑排序即时更新。
- 测试：`ExplorerTree.dom.test.ts` 覆盖双模式/进入返回/根目录笔记；`WorkspaceHome.dom.test.ts` 覆盖最近编辑列表；`shell.test.ts`、`shell.dom.test.ts`、`settingsShell.test.ts` 改为新三栏/页签契约；`SearchPanel` 保持原结构断言。

### 如何验证页签状态不重置（真实应用）

1. 隔离测试库启动应用（同 3.4 的临时 vault + fetch 注入）。
2. 首页点最近编辑，在右侧编辑器输入文字（可记住 `window.__ed = document.querySelector('.workspace-editor .ProseMirror')`）。
3. 点功能栏「回收站」：确认 `.split-main` hidden、`.workspace-editor` 不可见但 `window.__ed.isConnected === true`；再点「浏览」：确认同一个 `window.__ed` 仍在、文本还在且自动获得焦点；浏览的文件管理模式与当前子目录路径也保持不变。
4. 搜索页签输入关键词 → 点击结果打开右侧笔记 → 切到首页再切回搜索：输入框值、结果数量不变。
5. 回收站页签输入筛选词 → 切到浏览删除一条笔记 → 回回收站：列表刷新但筛选词仍在。
6. 设置页签切到「编辑」→ 切到浏览再回来：仍停在「编辑」。

## 2. 本次修改：格式工具栏吸附单行与宽度上限

需求：**吸附时工具栏始终是一行，且最大宽度只能占满可用槽位宽度；游离（拖出为浮层）时不限制宽度。**

### 修改的文件与要点

1. `apps/desktop/src/lib/features/editor/Editor.tsx`
   - 新增 `dockedToolbarWidth()`：读取工具栏所在头部槽位（`toolbarSlotEl`）的可用宽度（优先 `clientWidth`，其次 `getBoundingClientRect().width`，再退回编辑区/宿主宽度）。
   - `toolbarMaxWidthForResize()`：
     - 吸附（`toolbarPosition === null`）返回 `dockedToolbarWidth()`，因此拖动右侧边缘调宽最大只能占满槽位；
     - 游离（`toolbarPosition !== null`）返回 `Number.POSITIVE_INFINITY`，宽度没有人为上限。
   - `toolbarAvailableLength()`（横向）：
     - 吸附时 `wrapWidth = min(toolbarWidth ?? slotWidth, slotWidth)`，保证即使记着更大的游离宽度，吸附态也按槽位宽度计算溢出并把低权重工具平滑收进「更多」；
     - 游离时若没有指定宽度直接返回 `Infinity`（全部工具可见），有指定宽度则按该宽度计算，不受槽位限制。
   - 渲染 `znote-toolbar-wrap` 时计算 `renderedToolbarWidth`：横向吸附态把记忆宽度封顶在 `dockedToolbarWidth()`，游离态原样使用；竖向高度逻辑不在此次改动范围内。
   - 删除旧的 `toolbarLeftForResize()`（吸附限宽不再依赖左侧坐标差值）。

2. `apps/desktop/src/lib/features/editor/Editor.css`
   - `.znote-toolbar-wrap.floating` 的 `max-width` 从 `calc(100vw - 16px)` 改为 `none`，游离浮层不设宽度上限。
   - `.znote-toolbar` 显式添加 `flex-wrap: nowrap`，工具只收进「更多」，不换行。

3. `apps/desktop/src/lib/features/shell/AppShell.css`
   - `.editor-header` 从 `flex-wrap: wrap` 改为 `flex-wrap: nowrap`，吸附工具栏与右侧「…」菜单始终在同一行。
   - `.editor-header-toolbar-slot` 从 `flex: 1 1 auto` 改为 `flex: 1 1 0%`，槽位按剩余宽度收缩，不会因工具栏固有宽度把「…」挤到下一行。
   - `.editor-header-toolbar-slot .znote-toolbar-wrap.floating` 增加 `max-width: none`，覆盖槽位的 `max-width: 100%`。

4. 测试：
   - `apps/desktop/src/lib/features/editor/toolbarFloat.dom.test.ts`：新增「吸附拖动上限为槽位宽度 / 游离拖动超过槽位与编辑列上限」用例。
   - `apps/desktop/src/lib/features/editor/toolbarPortal.dom.test.ts`：新增「记忆宽度在吸附时按槽位封顶、游离时不封顶且工具全显示」用例。
   - `apps/desktop/src/lib/features/shell/shell.dom.test.ts`：把旧头部换行断言改为 `flex-wrap: nowrap`，并锁定槽位 `flex: 1 1 0` 与游离 `max-width: none` 的样式契约。

## 3. 如何测试

### 3.1 定向测试（改完先跑相关文件）

在 `apps/desktop` 目录执行：

```powershell
cd D:\code\z-notes\apps\desktop
npx vitest run src/lib/features/editor/toolbarFloat.dom.test.ts src/lib/features/editor/toolbarPortal.dom.test.ts src/lib/features/shell/shell.dom.test.ts
```

### 3.2 全量测试与类型检查（提交前必跑）

```powershell
cd D:\code\z-notes\apps\desktop
npx vitest run
npx tsc --noEmit
```

测试用例数在 `docs/DESIGN.md` 末尾「验收记录」维护，全量通过后同步更新。

### 3.3 构建独立版 exe

先关闭正在运行的旧实例，避免 `znotes-desktop.exe` 被占用导致链接失败：

```powershell
taskkill /IM znotes-desktop.exe /F
cd D:\code\z-notes
apps\desktop\node_modules\.bin\tauri.CMD build --no-bundle
```

产物：`D:\code\z-notes\target\release\znotes-desktop.exe`。只交付这个独立 exe，不做安装包。

### 3.4 真实应用验证（必须，不能只靠单测）

真实布局（是否换行、实际宽度）单测覆盖不到，必须在构建出的 exe 里验证：

1. **隔离测试库**：不要把测试写入用户真实笔记库。用独立的临时 vault（例如 `C:\Users\alice\AppData\Local\Temp\zn-verify-toolbar-vault`），启动参数加入 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222 --remote-allow-origins=*` 与独立的 `WEBVIEW2_USER_DATA_FOLDER`；通过 CDP `Page.enable` + `Page.addScriptToEvaluateOnNewDocument` 包装 `window.fetch`，把 `/open_vault` 请求的 `path` 改到临时 vault 后 `Page.reload`。
2. **检查吸附态单行**：打开一篇笔记（如 1200×800 窗口），读取 `.editor-header`、`.editor-header-toolbar-slot`、`.znote-toolbar-wrap`、`.editor-actions` 的 `getBoundingClientRect()`，确认工具栏与「…」在同一 y 行（`.editor-header` 高度约 65px，工具栏卡片右缘 ≤ 槽位右缘，右侧留 4px gap 给「…」）。
3. **检查吸附限宽**：用 CDP `Input.dispatchMouseEvent` 抓住 `.znote-toolbar-resize` 右缘拖到窗口最右，确认 `.znote-toolbar-wrap` 宽度 = 槽位宽度（例如 578px）、右缘 = 槽位右缘、`.editor-actions` 仍在同一行；拖窄时低权重工具进入「更多」，不出现第二行。
4. **检查游离不限宽**：拖动 `.znote-toolbar-handle` 让工具栏成为 `.floating`，再把右缘拖到窗口最右，确认宽度可以超过槽位宽度甚至编辑列宽度（实测 629px > 槽位 578px、编辑列 612px），且所有工具重新显示。
5. **检查重新吸附**：对游离工具栏的把手触发双击（`dblclick`），确认回到吸附态后渲染宽度重新封顶到槽位宽度、溢出工具回到「更多」、头部仍为单行；`localStorage` 中可保留之前的游离宽度偏好。
6. 截图检查浅色/深色外观；验证完清理临时 vault、临时 WebView 数据与测试脚本，并正常启动一次新的 exe。

### 3.5 文档与提交

- 每次改动同步更新 `docs/DESIGN.md`（视觉/交互规则与验收记录里的测试计数）和 `docs/ACCEPTANCE-LOCAL.md`（可人工复验的步骤）。
- `git add` 相关文件并提交（当前主分支 `main`），提交信息用英文一句话概括，例如：`fix: keep docked toolbar single-line and cap its width to the slot`。
- 最后用消息把新的 `znotes-desktop.exe` 发给用户，并用新版本重启应用。
