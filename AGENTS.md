# AGENTS.md — Z-Notes 修改与测试指南

本文件写给后续接手 Z-Notes 的代理/开发者：说明项目结构、这次「格式工具栏吸附单行与限宽」是怎么改的、以及如何测试和交付。界面设计理念与完整视觉规范见 `docs/DESIGN.md`，人工验收清单见 `docs/ACCEPTANCE-LOCAL.md`。

## 1. 项目速览

- 桌面端：Tauri 2 + Rust（`crates/znotes-core`、`apps/desktop/src-tauri`）。
- 前端：React 19 + TypeScript + Vite + ProseMirror（`apps/desktop/src/lib`）。
- 设计令牌与视觉规范：`apps/desktop/src/lib/design/tokens.css`、`docs/DESIGN.md`。
- 独立版构建产物：`target/release/znotes-desktop.exe`（只构建 `--no-bundle`，不生成安装包）。
- 用户是产品经理：汇报用中文、讲产品效果与用户影响，不堆代码术语；不要破坏用户真实笔记库（测试用隔离笔记库或只读验证）。

## 1.5 当前三栏架构与状态保持（2026-12-16 重构，最新为侧边分栏折叠）

用户确认的结构：**最左功能栏（首页 / 浏览 / 搜索 / 回收站 / 设置）+ 全宽页签内容 + 默认收起的右侧编辑器**。每页默认全宽；点击笔记后编辑器从右侧**分栏展开**（不是悬浮抽屉/遮罩），允许随时关闭。

### 修改要点

- `WorkspaceNav.tsx`：左侧 88px 功能栏，5 个页签按钮（图标在上文字在下，设置固定在底部），点击调用 `AppShell` 的 `switchTab`。
- `WorkspaceHome.tsx/.css`：保留/恢复之前的欢迎页（日期 + Landscape 横幅「我的笔记」/「欢迎使用 Z-Notes」+ 新建笔记 + 快速打开/命令面板 + 最近更新 6 篇）。点击最近一条 → `openNoteById` → 当前页签编辑器分栏展开。
- `ExplorerTree.tsx/.css`：浏览页全宽资源浏览器卡片（`browse-page`，最大宽 1040px 居中），两种常驻模式（内部 `browseMode: 'tree' | 'directory'`）：
  - `tree`：完整目录树（文件夹 + 各级笔记，根目录笔记直接可见），移除旧的「文件夹/完整目录」切换；
  - `directory`：类似文件管理器，只显示当前目录直属项；顶部「‹ 返回上一个目录」按钮（`dirHistory` 栈，根目录禁用）+ 当前路径；`enterDirectory/goBackDirectory` 处理进入与返回；空态有新建按钮；文件夹行左侧不渲染 `.toggle` / 三角箭头，只保留空 `.toggle-spacer` 对齐。浏览模式通过 `localStorage` 的 `znotes.browseMode`（`BROWSE_MODE_STORAGE_KEY`，`readBrowseMode/writeBrowseMode`）记忆，重启后仍停在上次选择（文件管理从根目录开始）；DOM 测试 afterEach 清理该键。
- `SearchPanel.tsx/.css`：新增 `embedded`/`active` props，搜索从全屏模态改成全宽搜索页里的居中卡片（最大 860px）；输入自动聚焦，点击结果展开编辑器并留在搜索页；Esc 在嵌入态清空关键词；底部快捷键提示用 `margin-top:auto` 固定在底部。
- `TrashPanel.tsx`：新增 `active` prop，切回回收站页签时重新拉取列表但不重置本地筛选词。
- `AppShell.tsx`：
  - `activeTab: WorkspaceTab` 取代旧 `viewMode`；`switchTab(next)` 只切换 tab + `publish()`，**不调用** `settleEditor()` / flush / dispose，不卸载编辑器；
  - **侧边分栏折叠**：`workspace-split`  flex 行内包含 `.workspace-content`（width 100%，transition width）与 `.editor-sheet`（flex:1，min-width:0，默认 opacity 0 / visibility hidden / pointer-events none）。编辑器打开时 `.workspace-split.editor-open .workspace-content { width: clamp(300px, 30%, 400px); }`，编辑器占右侧剩余宽度；关闭后内容恢复 100% 全宽。没有遮罩 / 定位浮层；
  - 每个内容页签各自记住编辑器开合：`editorOpenTabs = { home: false, browse: false, search: false }` 默认全收起；`editorOpenFor(tab)` 读取；`markEditorOpen()` 在 `openNoteById` 调用时置 true；`markEditorClosed()` 在 `closeEditor()` 通过 `settleEditor()` flush 成功后置 false；`markEditorOpen` 在从回收站/设置触发打开时切回浏览页签；
  - **分栏宽度调节**：编辑器打开时在 `.workspace-content` 与 `.editor-sheet` 之间渲染现有 `Splitter`（`label="调整内容栏宽度"`），值来自 `LayoutStore.listWidth`（默认 300，范围 `LIST_MIN_WIDTH=176` 到 `min(480, stageWidth - 6 - 360)`），`handleContentResize` 调 `layout.setListWidth(width, { persist: commit })` 持久化到 `znotes.layout`；`.workspace-content` 行内样式 `width: contentWidth`（仅编辑器可见时），拖动期间 `.workspace-split.dragging` 关闭宽度过渡，`.workspace-split .splitter` 复用 6px 竖线、悬停 3px 强调色、`col-resize` 的旧样式，`position: relative` + `::after { content:''; position:absolute; inset: 0 -9px; cursor: col-resize; }` 把触发感应区扩到约 24px（视觉仍 6px）；
  - **标题随正文滚动**：`.editor-header`（格式工具栏 / 「…」 / 关闭按钮）固定；其下新增 `.editor-scroll`（`flex:1 1 auto; min-height:0; overflow-y:auto; padding-inline: var(--writing-gutter); scrollbar-gutter:stable`，`key={editorSessionKey}` 使切换笔记回到顶部）包住 `.editor-title-row`、`CreatedAtField`、保存提示和 `.editor-body`。`.editor-body` 改为 `flex: 1 0 auto; overflow: visible`；`Editor.css` 中 `.znote-editor` 改 `height: auto`、`.znote-surface` 改 `flex: 1 0 auto` 并去掉自身 `overflow-y:auto` / 水平 padding（留白交给 `.editor-scroll`）。`Editor.tsx` 的滚动监听不再用 JSX `onScroll`，改在 `mount()` 里挂到 `rootEl.closest('.editor-scroll') ?? mountEl` 并随清理移除（单独挂载 Editor 的测试仍 dispatch 到 `.znote-surface`，走 `mountEl` 兜底）。
  - 编辑器头部 `EditorActionsMenu` 右侧新增关闭按钮 `.editor-close`（`aria-label="关闭编辑器"`）；
  - `bootstrapVault` 不再调用 `restoreLastNote`（已删除）：启动始终显示全宽欢迎页、编辑器默认收起；`layout.selectNote` 仍记录上次笔记；
  - 其余：顶栏去掉旧搜索胶囊和移动端抽屉，保留品牌/面包屑/命令面板/隐藏中间栏/新建；`handleSearchOpen` 打开结果后留在搜索页签；`restoreFromTrash` 恢复笔记切回浏览并打开编辑器。
  - **顶栏「隐藏中间栏」按钮（原专注写作，已重做）**：`navigation.focused` 作为开关；`const middleHidden = navigation.focused && editorVisible && !!currentDoc`，`.workspace-split` 加 `middle-hidden`；`.workspace-content` 行内宽度 `middleHidden ? 0 : contentWidth` 并加 `inert` / `aria-hidden`，配合 `transition: width … , opacity …` + `.workspace-split.middle-hidden .workspace-content { opacity: 0; pointer-events: none; }` 平滑收起；隐藏时不渲染 `Splitter`；左侧功能栏保留、编辑器头部（工具栏/「…」/关闭）与标题/创建时间行原样可用。Esc、`switchTab`、`closeEditor` 都会把 `navigation.focused` 置回 false；旧的 `.app-shell.writing` / `.panes.writing` 隐藏头部规则已删除。
- `stores/notes.ts`：`patchSavedNote` 保存后同步 `tree` 节点的 `updated_at`，让首页欢迎页最近更新排序即时更新。
- 测试：`ExplorerTree.dom.test.ts` 覆盖双模式/进入返回/根目录笔记；`WorkspaceHome.dom.test.ts` 覆盖欢迎页最近更新与空态；`shell.test.ts`、`shell.dom.test.ts`、`settingsShell.test.ts` 改为全宽页签 + 分栏折叠编辑器契约；`SearchPanel` 保持原结构断言。

### 如何验证状态不重置与折叠（真实应用）

1. 隔离测试库启动应用（同 3.4 的临时 vault + fetch 注入）。
2. 启动应显示全宽欢迎页（`.home-banner h1`），`.workspace-content` 宽约 1112px（1200 窗口）、`.editor-sheet` 约 1px（折叠），`.workspace-split` 无 `editor-open`。
3. 点第一条最近更新：`.workspace-split.editor-open`；`.workspace-content` 宽约 333px、`.editor-sheet` 宽约 778px；编辑器在右侧、无遮罩层。点 `.editor-close` 后恢复 content 1112px / sheet 折叠。
4. 浏览页签编辑器收起时，`.browse-page .explorer` 全宽卡片约 1040px；点笔记 label → 分栏展开（333+778）。在编辑器输入文字（可记住 `window.__ed = document.querySelector('.editor-sheet .ProseMirror')`）。
5. 点功能栏「回收站」：`.workspace-split` 无 editor-open、content 恢复 1112px；再点「浏览」：`.workspace-split.editor-open` 且同一个 `window.__ed` 仍连接、文本保留、获得焦点；浏览模式与当前目录路径保持。
6. 搜索页签编辑器收起时为全宽搜索卡片（860px）；输入关键词 → 点结果 → 分栏展开并定位；关闭后搜索词与结果保留。
7. 首页页签的编辑器状态独立：在浏览打开编辑器后切到首页，仍是全宽欢迎页；切回浏览编辑器仍是展开的。
8. 回收站筛选词在切到浏览删除一条再切回时保留且列表刷新；设置页签切到「编辑」再切走切回仍停在「编辑」。

## 1.6 代码结构整理（2026-12-16，纯结构重构，界面与行为不变）

三个超大文件按职责拆分，所有对外行为、DOM 结构、className、文案与样式规则保持一致：

- **外壳（`features/shell/`）**：`AppShell.tsx`（2626→2212 行）只保留状态编排与业务逻辑；`workspaceModel.ts`（常量/类型/详情偏好存储）、`WorkspaceEditorPane.tsx`（编辑器面板 + 详情面板 + 分享弹层 + 错误页，显式 props）、`ShellTopBar.tsx`（顶栏与面包屑）、`ShellOverlays.tsx`（提示条/新建/导入导出/关闭确认弹窗）。`AppShell.css` 只剩 `@import`，样式按主题拆到 `styles/` 下 9 个分区（`topbar / navigation / whiteboard / editor-pane / detail-panel / editor-states / dialogs / responsive / workspace`），保留原规则顺序，删除了 74 条已不匹配任何 DOM 的旧布局规则；`shell.test.ts` / `shell.dom.test.ts` 的源码读取辅助会按稳定顺序拼接这些 shell 文件并递归内联 CSS `@import`。
- **编辑器（`features/editor/`）**：`Editor.tsx`（3213→2486 行）保留 `createEditorSession` 核心状态机与编辑/协作/工具栏拖拽逻辑；拆出 `EditorToolbar.tsx`（格式工具栏 JSX）、`toolbarConfig.ts`（分组/权重/溢出规划）、`EditorOverlays.tsx`（大文档与导入提示、链接/标签补全菜单、悬停卡片）、`editorCommands.ts`（右键/浮动条命令分发与状态）、`editorActive.ts`（激活态快照）、`editorViewOps.ts`（滚动/选区/文本插入/远程光标与悬停定位）、`editorAttachments.ts`（附件导入与落点）。`nodeviews/wiring.test.ts` 的源码读取拼接 `Editor.tsx` + `EditorOverlays.tsx` + `editorAttachments.ts`。
- **资源浏览器（`features/explorer/`）**：`ExplorerTree.tsx`（1338→530 行）只保留状态编排与渲染协调；`explorerDrag.ts`（拖拽状态机/自动滚动/投放规划）、`explorerActions.ts`（选择/新建/移动/删除/标签/复制链接/菜单动作）、`treeKeyboard.ts`（键盘导航）、`ExplorerRow.tsx`、`ExplorerHeader.tsx`、`ExplorerEmpty.tsx`、`ExplorerRootDrop.tsx`、`browseMode.ts`（浏览模式持久化）。`ExplorerTree.test.ts` 的源码拼接列表已包含全部新模块。

## 1.7 默认文件夹、快速新建与编辑器文件夹选择（2026-12-16）

规则：**根目录只放文件夹，笔记必须放在文件夹内**。每个笔记库根目录有一个名为「默认」的文件夹作为默认落点。

- **后端（Rust）**：新增 `crates/znotes-core/src/default_folder.rs`（`DEFAULT_FOLDER_TITLE = "默认"`、`find_default_folder`、`ensure_default_folder`、`adopt_root_notes`：创建/复用「默认」并把所有根目录笔记（含软删除的）按原相对顺序迁入，不改 `updated_at`，幂等）。`commands::vault::open_vault` 在 `seed_if_empty` 之后调用 `adopt_root_notes`（新库的欢迎/教程笔记也会被归入「默认」）；`commands::notes::create_note` 与 `commands::tree::create_node` 对 `parent_id = None` 的笔记自动落到「默认」；`commands::tree::move_node` 拒绝把笔记移到根目录（返回 `根目录不能放置笔记，请选择文件夹`）；`commands::export::import_tree` 导入完成后调用 `adopt_root_notes` 收拢导入的根目录笔记；`trash::restore_node` 对父级缺失/为空的笔记改放到「默认」。测试：`crates/znotes-core/tests/default_folder.rs`。
- **前端纯逻辑**：`features/explorer/folders.ts`（`findDefaultFolder`、`folderOutline`、`visibleFolderOptions`、`folderPath`）；`treeLogic.canMove` 新增 `root-note` 拒绝（笔记不能移到 `null`）；`NotesStore.moveNode` 维护错误文案并在移动当前打开笔记时同步 `activeNote.node`；`buildBatchMoveOptions` 仅在被移动项全是文件夹时才提供「根节点（顶层）」；`ExplorerTree` 拖拽笔记时不显示根投放区。
- **快速新建**：`WorkspaceNav.tsx` 顶部新增 `data-action="quick-new"` 的「快速新建」按钮（`onquicknew` prop，图标 `file-add`，不进入激活态）；`AppShell.quickNew()` 不弹标题框，默认在建好的「默认」文件夹新建 `未命名笔记`（`notes.createNote(folderId, '未命名笔记', { activate: false })`），非内容页签先切回浏览，`openNoteById` 后聚焦 `.editor-sheet .editor-body .ProseMirror`。`newNote()` / `defaultNewNoteParent()` 对根目录上下文改为解析到「默认」文件夹，不再显示「根目录」位置。
- **编辑器文件夹胶囊**：新增 `features/shell/EditorFolderPicker.tsx/.css`，在 `WorkspaceEditorPane.tsx` 标题行下方渲染 `<EditorFolderPicker key={activeNote.node.id} tree={notes.tree} currentFolderId={activeNote.node.parent_id ?? null} onMove={onMoveToFolder} />`；`AppShell.moveActiveNoteToFolder(folderId)` 调 `notes.moveNode` 并 `publish()`。面板为 fixed 定位的文件夹树（`editor-folder-panel`，`role="menu"`，不含根目录选项），支持展开/折叠、当前项勾选、`ArrowUp/Down` 焦点移动、Esc/外部点击/滚动编辑器关闭；窗口级捕获的 scroll 监听会先忽略来自面板内部（`panelRef.current.contains(target)`）的滚动，避免滚动文件夹列表时误关面板。测试：`folders.test.ts`、`EditorFolderPicker.dom.test.ts` 及 `shell.test.ts` 中的静态契约。真实应用验证时在 launch.bat 里设置 `ZNOTES_VAULT_DIR=<临时 vault 路径>`（`resolve_vault_root` 的测试用覆盖）即可让应用从首次启动就读写隔离库，避免启动瞬间触碰用户真实笔记库；无需再依赖首屏 fetch 注入。快速新建后的正文聚焦用 `focusEditorBodyWhenReady(noteId)` 以 rAF 重试等待懒加载的 ProseMirror 挂载（首开笔记可能超过一帧）。

## 1.8 列表缩进与段落首行缩进（2026-12-16 重做）

调研 Markdown 规范/查看器（CommonMark/GFM、GitHub、VS Code、Obsidian、Typora、markdown-it、remark）后确认：普通段落没有缩进语法（1–3 空格被忽略、块首 4 空格是缩进代码块），因此移除了第一版“段落行首两空格”方案，遵循标准只对列表层级缩进，并新增仅显示用的段落首行缩进设置。

- **标准 Markdown 恢复**：`md/parse.ts`、`md/serialize.ts`、`source/convert.ts`、`schema.ts` 恢复标准解析/序列化（段落/标题不再有 `indent` 属性与行首空格读写；顶层 4 空格恢复为缩进代码块，保存时规范化为围栏代码块）；保留 `schema.ts` 中移除 `list_item` / `task_item` 的 `group: 'block'` 修复。嵌套列表序列化按父项内容列（`serializeListItem` 的 `marker.length + 1`）缩进，普通段落顶格。
- **命令**：`commands/indent.ts` 的 `indentBlock` / `outdentBlock` 只作用于列表项：`sinkItem` / `liftListItem` 处理 `list_item` 与 `task_item`；多选以第一项开始时跳过第一项、把后续选中项嵌套到第一项下（复制内层 transaction steps 到外层并重新解析选区；`indentUnavailableReason` / `outdentUnavailableReason` 给出「仅在列表中可用」「第一项无法缩进」等原因，`selectionInsideList` 供激活态使用）。
- **快捷键**：`commands/keymap.ts` 的 `Tab` / `Shift-Tab` 与 `Mod-[` / `Mod-]` 都使用 `indentBlock` / `outdentBlock`；`REQUIRED_KEYMAP_KEYS` 保留 `Mod-[`、`Mod-]`。普通段落不响应（浏览器默认焦点行为不变）。
- **工具栏 / 右键菜单**：`toolbarConfig.ts` 的 `outdent` / `indent` 权重改为 58 / 57（排在任务列表之后、删除线之前），`ToolbarItem.disabledReason` 支持函数并用 `toolbarDisabledReason` 解析，`EditorToolbar.tsx` / `planEditorToolbar` 渲染动态原因；`contextMenu.ts` 的 `contextMenuDisabledForSelection(state)` 使用 `indentUnavailableReason` / `outdentUnavailableReason`。`editorActive.ts` 增加 `inList`、`canIndent`、`canOutdent`。
- **源码模式**：新增 `source/lineIndent.ts`（纯函数 `computeLineIndentEdits`，只处理列表行，按相邻列表项内容列计算缩进/退格，多行选区整体移动，兼容 CRLF）；`source/codemirror.ts` 绑定 `Mod-]` / `Mod-[` 调用该函数。
- **段落首行缩进（仅显示）**：`stores/settings.ts` 增加 `firstLineIndent` 布尔项（默认 `false`，保存在 `znotes.settings`）；`SettingsPage.tsx` 编辑分区增加 `role="switch"` 开关与说明；`AppShell.tsx` → `WorkspaceEditorPane.tsx` → `Editor.tsx` 传递 `firstLineIndent`；类挂在外层 `.znote-editor.first-line-indent`，CSS 规则 `.znote-editor.first-line-indent .znote-surface > p { text-indent: 2em }`（只影响顶层段落，避免运行时改正文元素 class 盖掉 ProseMirror 的 `ProseMirror` 类）。
- **测试**：`commands/indent.test.ts`（9）、`md/indent.test.ts`（标准缩进语义/内容列/任务列表/源码往返，8）、`source/lineIndent.test.ts`（7）、`editorIndent.dom.test.ts`（7，含运行时开关不丢 `ProseMirror` 类）、设置相关测试与右键/工具栏契约更新；全量 `148` 个测试文件 / `2281` 个用例通过，`tsc --noEmit` 通过。

## 1.10 删除当前笔记自动收起与评论工具栏（2026-12-16）

- **删除当前笔记自动收起**：`AppShell.syncNote()` 在 `notes.activeNote` 变为 `null` 且之前有打开笔记（`showedNoteId !== null`）时，除释放 autosave / 清空 `currentDoc` / 重置 `sourceView` / `editorSessionKey += 1` / `layout.selectNote(null)` 外，还要把 `editorOpenTabs.home / browse / search` 全部置 `false` 并 `navigation.focused = false`。此前只清文档不收起页签展开标记，导致删除当前笔记（或它所在的文件夹）后右侧残留 `editor-placeholder` 空面板；`syncNote` 的测试固定在 `shell.test.ts`。
- **评论工具加入工具栏**：`toolbarConfig.ts` 的 `createToolbarGroups` 接收可选 `comments: { canAdd, panelOpen, count, add, toggle }`，在最后追加「评论」分组（`comment-add` → `comment`，均带图标；`comment` 带 `collab-toggle` 类、`badge` 数量角标、`active` 读取面板开合、`allowReadonly: true`），无协作会话时不追加；权重表加入 `comment: 76`、`comment-add: 75`，参与与普通工具相同的溢出隐藏。`Editor.tsx` 用 `currentToolbarGroups()` 每次渲染按实时协作状态重建分组（toolbar 自然高度计算也调用它），`planEditorToolbar` 删除了旧的 `hasCollab/canComment/commentReserve` 预留逻辑；`EditorToolbar.tsx` 移除独立的 `showComments/comments` 区块，按 `ToolbarItem.extraClass/badge/allowReadonly` 渲染按钮（只读会话评论开关保持可点）；`ToolbarOverflowMenu` 接收 `badge` 并在菜单项显示数量。真实可复现顺序为工具分组（末位评论组）→ 分隔线 → 「更多」按钮，即评论位于更多左边。
- **测试**：新增 `toolbarComments.test.ts`（4：分组顺序/只读无添加/回调与角标/权重隐藏），`collabEditor.dom.test.ts` 增加评论在 `overflow` 之前、点击 `aria-pressed=true`，`shell.test.ts` 增加 `syncNote` 收起全部页签契约；全量 `148` 个测试文件 / `2281` 个用例通过，`tsc --noEmit` 通过。真实应用（隔离笔记库）验证：浏览页打开笔记右键删除并确认后，`.workspace-split` 移除 `editor-open`、`.editor-sheet` 移除 `open` 且 `visibility: hidden; opacity: 0`，内容区恢复 1112px 全宽，无可见占位面板。

## 1.11 页签与文件夹切换动效（2026-12-16）

- **左侧页签切换**：`workspaceModel.ts` 增加 `tabSwitchDirection(from, to)`（页签顺序 `home / browse / search / trash / settings`，往后返回 `'forward'`，往回返回 `'backward'`，同页签 `null`）；`AppShell.tsx` 增加 `tabMotion` 与 `setActiveTab(next)`，`switchTab`、`markEditorOpen`、`restoreFromTrash` 切换页签都走它，`.workspace-content` 渲染 `data-tab-motion={tabMotion ?? undefined}`。`styles/workspace.css` 对 `.workspace-content[data-tab-motion='forward'|'backward'] > .workspace-tab-panel:not([hidden])` 应用 `workspace-tab-in-forward / -backward` 220ms 强缓出（`opacity 0→1` + `translate ±12px→0`），减少动态效果下 `animation: none`。首屏 `tabMotion` 为 `null` 不播放；面板仍 `hidden` 挂载，不卸载状态。
- **文件管理目录切换**：`ExplorerTree.tsx` 的 `createTree` 增加 `pendingDirMotion`，`enterDirectory` 设 `'forward'`、`goBackDirectory` 设 `'backward'`，同时清空 `positions` 避免与行 FLIP 冲突；`animateRows()`（每次渲染后的 `useLayoutEffect`）消费 pending 并用 Web Animations API 对 `.tree` 播放 `opacity 0→1` + `translate ±16px→0`（220ms 强缓出）、对 `.dir-path` 播放 ±8px（180ms）；均检查 `prefers-reduced-motion`，`animate` 不存在时安全跳过；`onModeChange` 清空 pending，切换目录树/文件管理不播放；不移除/重建 `<ul>`，保留键盘焦点。
- **测试**：`shell.test.ts` 增加 `tabSwitchDirection` 方向与 CSS/标记契约（118 个用例）；`ExplorerTree.dom.test.ts` 增加 stub `HTMLElement.prototype.animate` 的进入 +16px / 返回 -16px 断言（23 个用例）；全量 `148` 个测试文件 / `2281` 个用例通过，`tsc --noEmit` 通过。真实应用（隔离笔记库）用 CDP `getAnimations()`/计算样式验证：页签切换动画 `workspace-tab-in-forward/backward` 220ms、中途 `opacity ≈ 0.67` / `translate ≈ ±4px`；进入「默认」目录列表 220ms、路径 180ms 从右侧滑入（同一 `<ul>` 节点未重建），返回时从左侧滑入。

## 1.12 浏览页右键菜单、面包屑逐项动效与窄栏适配（2026-12-16）

- **右键菜单**：`contextMenu.ts` 新增 `buildBlankMenuItems()`（只有「新建笔记」「新建文件夹」）；`buildSingleMenuItems` 的笔记行最前面补上 `new-note` / `new-folder`（顺序 `new-note, new-folder, open, rename, move, copy-link, delete`）。`explorerActions.ts` 的菜单状态增加 `blank?: boolean`，新增 `openBlankMenu(event)` 打开空白菜单；`handleMenuAction` 对空白菜单以 `host.getParentId()` 为目标，对行上新建以「文件夹 → 自身，笔记 → 自身 `parent_id ?? host.getParentId()`」为目标。`ExplorerTree.tsx` 在 `.explorer` 上挂 `onContextMenu`：目标命中 `.row, input, button` 时交给行/按钮自身，其余空白区调 `openBlankMenu` 并刷新；空白时 `menuItems = buildBlankMenuItems()`，行上仍 `buildMenuItems(menuNodes)`。右键空白不清选中、不弹对话框。
- **面包屑逐项动画**：整条动画逻辑从 `ExplorerTree.animateRows()` 移到 `ExplorerHeader.tsx`（`animateRows` 只保留 `.tree` 的 ±16px WAAPI 与行 FLIP）。`ExplorerHeader` 用 `shownRef` 比较上一次路径与当前 `crumbs` 的公共前缀（按 id，根为 `root`）：`leavingRef` 保存被移除的后缀项（DOM 上每项同时渲染前面的 `.crumb-sep` 与 `.crumb.ghost` 残影，带 `data-crumb-motion="exit"`、`aria-hidden`），每个残影用 160ms WAAPI `opacity 1→0, translate 0→6px` 淡出后由各自定时器从 `leavingRef` 移除；新增项（含其 `>`）标 `data-crumb-motion="enter"` 并用 200ms WAAPI `opacity 0→1, translate 8px→0` 入场；地址条 `.explorer-breadcrumb` 自身不调用 `animate`。公共前缀（含根、原地重命名当前项）不动；`prefers-reduced-motion` 时不播放动画也不保留残影。`reveal` 渲染顺序为「公共前缀 → 退场残影 → 入场新项」，保证退场残影停在原位淡出后新项补位。CSS 新增 `.explorer-breadcrumb .crumb.ghost`（`pointer-events: none; user-select: none`），`ExplorerTree.test.ts`/`ExplorerTree.dom.test.ts` 覆盖公共前缀、整条地址条不参与动画、残影与 `>` 的存在/动画/定时移除、减少动效与空白/笔记行/文件夹行右键菜单。
- **窄栏适配**：`ExplorerTree.css` 末尾新增三个窄档容器查询（不动宽屏基准规则）：`@container (max-width: 360px)` 工具栏第一行改 `grid-template-columns: minmax(0,1fr) minmax(0,1fr); grid-template-areas: 'nav actions' 'crumb crumb'`，按钮 `flex: 1 1 0; width: auto; min-width: 0; height: 28px`，工具栏/树/行左右内边距与列间距分别收紧到 6–8px；`@container (max-width: 300px)` 隐藏 `.file-columns`、目录行改单列 `minmax(0,1fr)`、`.actions` 恢复为行右侧绝对定位悬浮（渐变底、hover/focus 才显示）、`.label` 右侧留 32px 防遮挡；`@container (max-width: 220px)` 再收紧到 6px 边距。宽屏（编辑器收起）仍是 14px 边距、148px 时间列、92px 操作列。
- **测试**：`contextMenu.test.ts`（笔记菜单 7 项顺序 + `buildBlankMenuItems`）、`ExplorerTree.dom.test.ts`（新增空白右键两菜单/新建落点/笔记行菜单顺序与落在同文件夹/面包屑入场与退场残影定时移除/减少动效）、`ExplorerTree.test.ts`（源码契约与窄栏规则）；全量 `149` 个测试文件 / `2298` 个用例通过，`tsc --noEmit` 通过。真实应用（隔离笔记库）验证：见 `docs/DESIGN.md` 验收记录「浏览页右键菜单、面包屑逐项动效与窄栏适配」。

## 1.16 文件管理多选、面包屑拖放、整行可点与快速新建复用（2026-12-17）

- **多选模式（仅 `browseMode === 'directory'`）**：新增纯逻辑 `features/explorer/multiSelect.ts`：`rectBetween/rectsIntersect/MARQUEE_THRESHOLD(=4)/marqueeSelection(baseline, hitIds)`（取交集：`a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top`）、`multiClickSelection`（Shift 从 anchor 选连续区间，其余点击 toggle）、`enterMultiSelection`（进入多选时以当前选择或 `fallbackSelectedId` 为基线再加入点击项，结果为空则至少选中点击项）及 `multiSelect.test.ts`（10 例）。`ExplorerHeader.tsx` 在文件管理形态 `.toolbar-actions` 的切换视图按钮前新增 `.multi-select-toggle`（Glyph `select` 图标，新增于 `design/icon/icons.ts`；`aria-pressed`、aria-label/title 「进入多选模式 / 退出多选模式」、激活 `.active`）。`ExplorerTree.tsx` 增加 `multiSelect`/`marquee`/`stopMarquee` 状态与 `toggleMultiSelect/exitMultiSelect/startMarquee`：`resetDirectorySelection`、`setBrowseMode`、`enterDirectory/goBack/goForward/goUp/navigateToDirectory` 及新建 reveal 都会退出多选清理；`startMarquee` 仅在目录模式+多选+空白处 pointerdown（目标不命中 `.row, button, input, .actions`）时在 window 捕获阶段监听 pointermove/up/cancel/keydown(Esc)，rAF 内用 `marqueeSelection` 合并基线并渲染 `.marquee-box`（fixed，accent 边框/淡填充），未移动即松开则清空选择；`<ul>` 加 `multi-select`/`marqueeing` 类。`explorerActions.ts` 的 `selectEntry`：目录模式多选时走 `multiClickSelection` 且不打开/不进入，非多选但带 Ctrl/Cmd/Shift 时 `host.setMultiSelect(true)` + `enterMultiSelection`；`openMenu` 多选时保留现有选择（selection 为空才选点击行）；`openBlankMenu` 多选且已选非空时改弹批量菜单（ids=选中项）。`treeKeyboard.ts` 多选下 Esc → `exitMultiSelect`，F2/方向键忽略。`ExplorerRow.tsx` 在多选模式下渲染 `.row-check`（`aria-checked` 按 chosen），双击在多选下只阻止默认不打开；`ExplorerTree.css` 用绝对定位复选框 + `.label` 的 `padding-left` 过渡实现平滑出现（`.tree.multi-select .row.directory-row .label { padding-left: 26px }`，`@media (prefers-reduced-motion: reduce)` 关闭过渡），多选时隐藏行 `.actions`；批量条在多选时额外显示「全选」「退出多选」。`explorerDrag.ts` 的 `onDragStart` 在多选模式下始终以选中集合为拖动源（`getMultiSelect`），保持 `planBatchDrop/planRootDrop` 批量移动与预览计数。
- **面包屑拖放**：`ExplorerHeader.tsx` 新增 `onDropCrumb(target)`；对非最后一级的 `<button class="crumb">` 绑定 `onDragOver/onDragEnter`（preventDefault + 高亮 `drop-target`）、`onDragLeave`（relatedTarget 仍在内部则忽略，否则清除）、`onDrop`（stopPropagation、清除、回调 crumb.id）；高亮态 `.explorer-breadcrumb button.crumb.drop-target`（`--color-accent-soft` 底 + `--color-accent` 字 + 内描边，过渡 120–160ms，减少动态时关闭）。`ExplorerTree.tsx` 的 `applyCrumbDrop(target, draggedIds)`：`dropNestedIds` 去重后逐个 `store.moveNode(id, target)`，任一失败（例如把笔记拖到「主目录」，store 给出「根目录不能放置笔记，请选择文件夹」）即停并保留 `store.error`，成功后清空选择/退出多选、`onmutate` 与 `refreshTree`；当前 crumb 传 `target === currentDir` 直接忽略；拖放在 crumb 的 onDrop 已 `stopPropagation`，不影响点击导航/原地重命名；饼屑逐项动画不因拖拽触发。
- **整行可点（目录模式）**：`ExplorerRow.tsx` 在 `<li>` 上加 `onClick`：仅 `directory && !editing`，目标命中 `.actions`/`input`/非 `.label` 的 `button` 时忽略，否则调 `onSelect(entry, e)`；目录模式下 `button.label` 的 `onClick` 不再直接调用（让事件冒泡到 `<li>` 统一处理，只触发一次；树模式保持 label 点击）；目录行 `cursor: pointer`。
- **快速新建复用空白笔记**：新增 `features/explorer/quickNew.ts`：`QUICK_NOTE_TITLE = '未命名笔记'`、`isBlankNoteBody(blocks)`（仅允许 `paragraph` 且 content trim 为空；任何其它块类型视为非空）、`quickNoteCandidates(tree)`（`默认` 文件夹下未删除、标题为默认的笔记按 `created_at` 新→旧、再按 id 新→旧）、`findReusableQuickNote(tree, readNote)`（依次读取候选块，返回第一份空白的；读取失败跳过）。`NotesStore` 新增 `reveal(id)`（设置 revealNodeId/token 并选中，供列表高亮滚动）与 `readNote(id)`（通过 API `getNote` 只读不改会话）。`AppShell.quickNew()` 改为：`settleEditor()` 后先 `findReusableQuickNote(notes.tree, (id) => notes.readNote(id))`，有则 `notes.reveal` + `openNoteById` + `focusEditorBodyWhenReady`，否则用 `QUICK_NOTE_TITLE` 在默认文件夹新建；`createNoteQuickly`（所有普通新建入口）不使用复用逻辑。
- **测试**：`multiSelect.test.ts`（10）、`quickNew.test.ts`（11）、`ExplorerTree.multiSelect.dom.test.ts`（8 多选 + 4 整行可点）、`ExplorerTree.crumbDrop.dom.test.ts`（5）、`ExplorerTree.test.ts` 新增 4 组源码契约、`shell.test.ts` 更新 quickNew 契约。全量 `154` 个测试文件 / `2381` 个用例通过，`tsc --noEmit` 通过。真实应用验证见 `docs/DESIGN.md`。

## 1.18 编辑器元信息单行与归属文件夹完整路径（2026-12-17）

- **文件夹链路径**：`features/explorer/folders.ts` 拆出内部 `folderTitles(entries, folderId)`（从 `folderId` 沿 `parent_id` 向上收集到顶级文件夹的标题，空白标题回退「未命名」，带环保护；根/缺失返回 `[]`），`folderPath` 改为 `['根目录', ...folderTitles(...)].join(' / ')`（不变）；新增导出 `folderChainPath(entries, folderId)` → `folderTitles(...).join(' / ')`（顶级到当前、` / ` 连接且斜杠两侧各留一个空格、不带根目录：`默认`、`默认 / 新建文件夹`、`日记 / 2026年 / 12月`、`工作 / 论文`；根或缺失返回 `''`）。
- **文件夹胶囊**：`features/shell/EditorFolderPicker.tsx` 的标签从「当前文件夹 `node.title`」改为 `folderChainPath(tree, currentFolderId) || '选择文件夹'`（如 `默认 / 新建文件夹`），`aria-label` 为 `所在文件夹：<链路径>`、`title` 仍为 `folderPath(...) + '（点击更换文件夹）'`（`根目录 / 默认 / 新建文件夹（点击更换文件夹）`）；下拉选项仍显示各自文件夹名、悬停显示完整路径，当前项勾选逻辑不变。`EditorFolderPicker.css` 给 `.editor-folder-bar` 加 `min-width: 0`、`.editor-folder-trigger-chevron` 加 `flex: none`，使胶囊可在行内收缩并在内部省略。
- **单行元信息区**：`features/shell/WorkspaceEditorPane.tsx` 在 `.editor-title-row` 之后、保存横幅之前新增 `<div className="editor-meta-row">`，内依次渲染 `<EditorFolderPicker key={activeNote.node.id} …/>`、`<CreatedAtField key={activeNote.node.id} …/>` 与 `{!sourceView && people && <span className="online-chip" role="status" title={people}>{people}</span>}`（三者同行；在线状态胶囊固定在元信息行最右侧，`online-chip` 不再放在标题行）。`features/shell/styles/editor-pane.css` 新增 `.editor-meta-row`（`display:flex; flex:none; flex-wrap:nowrap; align-items:center; gap:var(--space-3); width:min(100%, var(--reading-width)); min-width:0; margin-inline:auto; padding:0`），`.editor-meta-row .editor-folder-bar { flex:0 1 auto; min-width:0; width:auto; margin-inline:0; padding:0 }`，`.editor-meta-row .created-at-field { flex:0 0 auto; flex-direction:row; align-items:center; width:auto; margin-inline:0 }`，`.editor-meta-row .created-at-parts { flex:none; flex-wrap:nowrap; margin-inline-start:0; white-space:nowrap }`，`.editor-meta-row .created-at-control/.created-at-trigger { flex:none }`，`.editor-meta-row .online-chip { flex:0 1 auto; min-width:0; margin-inline-start:auto }`（基础 `.online-chip` 保留 `max-width:45%; overflow:hidden; white-space:nowrap; text-overflow:ellipsis`）。`CreatedAtField.css` / `CreatedAtField.tsx` 仅更新注释（两段日期时间仍在 `.created-at-parts` 内同行排列）。`Editor.tsx` 的 `onlinePeople()` 改为 `collabSession ? presenceSummary(collabPresence) : ''`（协作房间打开时即使没有同伴也返回「仅你在线」，无房间时不显示）；`Editor.css` 的隐藏规则改为 `.znote-collab .remote-cursors .presence-rail {display:none}`（更高特异性压过 `RemoteCursors.css` 的 `.remote-cursors .presence-rail`，正文内不再漏出旧的在线状态 rail）。
- **测试**：`folders.test.ts` 新增 `folderChainPath` 3 例（链路径/空白标题回退未命名/根与缺失与环；带空格分隔符断言 `日记 / 2026年 / 12月`、`工作 / 论文`、`日记 / 未命名`、`B / A`）；`EditorFolderPicker.dom.test.ts` 新增 2 例（嵌套链 `日记 / 2026年 / 12月` 不带根目录前缀、aria-label/title、下拉选项名与完整路径 title；缺失文件夹回退「选择文件夹」、根回退、空白标题 `日记 / 未命名`）；`CreatedAtField.dom.test.ts` 断言 `.created-at-parts` 内两个 `.created-at-control`（日期在前、时间在后）；`shell.dom.test.ts` 的「folder pill, date, time and online status on one meta line」契约断言 `.editor-meta-row` 位置在标题行之后、正文之前，顺序为 `EditorFolderPicker` → `CreatedAtField` → `online-chip`（保留 `!sourceView && people` 条件），标题行不含 `online-chip`，不含 `save-banner`，nowrap/align-items/width/margin-inline 与 folder-bar、created-at-field、created-at-parts、online-chip（`flex:0 1 auto` / `min-width:0` / `margin-inline-start:auto`）的 flex 规则；`collabEditor.dom.test.ts` 断言协作会话无同伴时 `onlinePeople()` 返回「仅你在线」、有同伴时含同伴名；`editorSpacing.test.ts` 锁定 `.znote-collab .remote-cursors .presence-rail {display:none}`；`shell.test.ts` 断言 `className="editor-meta-row"`。全量 `154` 个测试文件 / `2400` 个用例通过，`tsc --noEmit` 通过。真实应用验证见 `docs/DESIGN.md` 验收记录。

## 1.19 代码块语法高亮、语言预设与自定义类型（2026-12-17）

- **依赖与高亮引擎**：`apps/desktop/package.json` / `pnpm-lock.yaml` 新增 `highlight.js@11.13.0`（`highlight.js/lib/common`，含 37 种常用语言与别名）。新增 `features/editor/codeHighlight.ts`：把 highlight.js 输出的 HTML 片段在离屏 DOM 中解码为 UTF-16 文本偏移区间（`highlightCodeRanges(code, language)`，实体 `&lt;`/`&amp;` 解码后偏移精确；嵌套 span 以自身 class 为准，不叠加外层 `.hljs-tag`，避免外层颜色按 CSS 顺序压过内层；支持 `hljs-title function_`、`hljs-title class_` 等复合 class），结果按 `language + text` 做上限 240 条的 LRU 缓存；再以 ProseMirror `Decoration.inline` 装饰写入 `code_block` 文本（`codeHighlightPlugin`，`PluginKey('codeHighlight')`，仅在 `tr.docChanged` 时重建，注册在 `Editor.tsx` 的 `EditorState` plugins 中、`slashController.plugin` 之后）。纯文本 / 空语言 / 未注册自定义语言不产生装饰、不报错。
- **语言预设与自定义类型**：新增纯逻辑 `features/editor/codeLanguages.ts`：`CODE_LANGUAGE_PRESETS` 共 23 个预设（纯文本 `''`、JavaScript `js`、TypeScript `ts`、Python `python`、HTML `html`、CSS `css`、JSON `json`、Shell / Bash `bash`、SQL `sql`、Markdown `markdown`、YAML `yaml`、Java `java`、Go `go`、Rust `rust`、C `c`、C++ `cpp`、C# `csharp`、PHP `php`、Ruby `ruby`、Swift `swift`、Kotlin `kotlin`、Diff `diff`、Lua `lua`，各带别名如 `py`/`md`/`yml`/`c++`/`c#`/`sh`）；`languageFromParams(params)` 取围栏 info 首个空白分隔 token；`paramsWithLanguage(params, language)` 替换首个 token 并保留后续额外参数（`ts title="a"` → `python title="a"`，切到纯文本移除语言 token、保留/清理多余空白）；`normalizeCustomLanguage(value)` 去反引号/控制字符、trim、空白折叠为 `-`、截断 40 字符；`findLanguagePreset` / `languageLabel` / `isPlainTextLanguage` / `highlightLanguageFor`（已知别名/标签归一到预设 id；自定义 token 原样传给 highlight.js，已注册别名如 `objectivec` 仍高亮）/ `filterLanguagePresets`（空查询返回全部，子串匹配 id/标签/别名，完全匹配排第一）/ `customLanguageCandidate`（仅当查询不完全匹配预设时返回规范化自定义类型）。
- **代码块 NodeView**：新增 `features/editor/nodeviews/codeBlock.ts` + `CodeBlock.css`，在 `nodeviews/index.ts` 注册为 `code_block`（并导出 `createCodeBlockNodeView`）。结构 `div.znote-code-block[data-language]` > `div.znote-code-header`（`contenteditable=false`、`role=toolbar`、`aria-label=代码块工具栏`）+ `pre.znote-code-pre` > `code.znote-code-content.hljs[.language-*]`（`contentDOM` 为 `code`，保留 ProseMirror 编辑能力）。header 左侧 `.znote-code-lang`（语言标签 `.znote-code-lang-label` + chevron-down，`aria-haspopup=menu`、`aria-expanded`、`aria-label="代码语言：<label>"`、`title="代码语言：<label>（点击更换）"`），右侧 `.znote-code-copy`（复制按钮，复制纯代码 `current.textContent`，成功（Clipboard API 失败回退 `execCommand('copy')`）后切为 check 图标 +「已复制」/`aria-label=已复制`，1500ms 后恢复「复制」，`destroy` 清理定时器）。`update(next)` 同步 label/class/data-language 并保留同一 NodeView；`stopEvent` 拦截 header 内事件；`ignoreMutation` 忽略属性与 header 变化；`destroy` 关闭菜单并移除监听器。选择语言时通过 `setNodeMarkup(pos, undefined, { ...current.attrs, params: paramsWithLanguage(...) })` 更新文档，撤销/重做、自动保存、Markdown 序列化（` ```${params} `）与重新打开全部走既有 `params` 通路；NodeView `selectRange`/普通文本编辑保持原 NodeView 不重建。header `mousedown` 对按钮 `preventDefault`，复制不抢正文焦点/选区。
- **语言菜单**：点击语言按钮在 `document.body` 挂载 `div.znote-code-lang-menu`（`role=menu`、`aria-label=选择代码语言`，fixed 定位、`z-index: var(--z-overlay)`、宽 `min(260px, calc(100vw - 16px))`、高 `min(340px, calc(100vh - 16px))`，8px 视口夹取，下方空间不足时翻到按钮上方，入场 `code-lang-menu-in` 160ms，`prefers-reduced-motion` 关闭）。顶部 `.znote-code-lang-search`（placeholder `搜索或输入自定义类型…`，打开即聚焦），下方 `.znote-code-lang-options`（可滚动）列出过滤后的预设与「使用自定义类型 “xxx”」`.custom` 项；预设项为 `role=menuitemradio` + `aria-checked`（当前语言按 id/别名归一比较，匹配项带 check），键盘 ↑/↓ 移动 `.active`（并 `scrollIntoView({block:'nearest'})`）、Enter 选择当前项（无匹配时即自定义项）、Esc 关闭并恢复焦点（记录打开前焦点，否则回语言按钮），外部 `pointerdown`、窗口 `scroll`（忽略面板内部滚动）、`resize` 关闭；点击选项后关闭菜单、`view.focus()`；`destroy` 移除菜单与全部监听。
- **样式与配色**：`design/tokens.css` 浅色与深色主题各新增 16 个 `--code-syntax-*` 令牌（keyword / string / number / comment / function / type / attr / tag / builtin / meta / operator / punctuation / variable / regexp / deleted / added），浅色示例 `#cf222e/#116329/#0550ae/#6e7781/#8250df/#953800/#0f766e/#bf3989`，深色对应 `#ff7b72/#a5d6ff/#79c0ff/#8b949e/#d2a8ff/#ffa657/#56d4dd/#f778ba`，所有 token 对代码背景对比度 ≥ 4.5；`design/skin.test.ts` 的中性灰断言排除 `--code-syntax-*`（与 selection/danger 同为有意语义色），由 `codeBlockStyles.test.ts` 单独校验两套主题与 token 映射。`nodeviews/CodeBlock.css` 定义卡片（边框/12px 圆角/`margin: 0 0 var(--space-3)`/`min-width:0`/overflow hidden）、34px header（`--color-surface-muted` 底 + 下边框，语言/复制按钮 24px 高、透明底、悬停抬起表面色、focus-visible 焦点环）、代码区（`pre.znote-code-pre` 覆盖旧 `.znote-surface pre` 的 padding/border/radius，`overflow-x:auto`、`white-space:pre`、`tab-size:2`，长行横向滚动不换行；`code` `overflow-wrap:normal`、`white-space:pre`）；`.hljs-*` class 映射到 `--code-syntax-*`（keyword/doctag/literal/template-tag→keyword，string/template-string/char→string，number/symbol/bullet→number，comment/quote 斜体→comment，title/function→function，title.class_/type/class→type，attr/attribute/property/params→attr，name/selector-tag/selector-class/selector-id→tag，tag→punctuation，built_in/builtin-name→builtin，meta→meta，operator→operator，punctuation→punctuation，regexp→regexp，deletion→deleted，addition→added，variable/template-variable/subst→variable）。
- **图标**：`design/icon/icons.ts` 新增 `chevron-down` 与 `copy` 图标（现有 `check` 用于已复制/选中勾）。
- **测试**：`features/editor/codeLanguages.test.ts`（7：预设唯一与覆盖/别名解析/params 读写保留额外参数/自定义规范化/显示标签与高亮语言/过滤与完全匹配前置/自定义候选）、`features/editor/codeHighlight.test.ts`（7：JS token 分类/Python·TS·HTML·CSS·JSON 语法差异/别名与实体偏移/嵌套 class 不叠加外层/范围升序不重叠/纯文本·空·未知不产生/缓存；插件在属性变化后刷新装饰）、`features/editor/nodeviews/codeBlock.dom.test.ts`（8：结构·高亮 span·复制按钮/纯文本与自定义降级/菜单预设·搜索精确前置·切换刷新与 Markdown 围栏/自定义类型与 `title` 额外参数保留/Esc·外部·resize·scroll 关闭与内部滚动忽略/方向键与 Enter/复制反馈/代码块内继续编辑不重建 NodeView）、`features/editor/codeBlockStyles.test.ts`（5：浅深 16 token 定义/不同 token 与主题换色/hljs 映射/卡片与 pre 滚动与窄栏标签省略契约/菜单 fixed 与 reduced-motion）；`editor.test.ts` 新增 `nodeViews.code_block` 注册断言；`design/skin.test.ts` 排除 syntax token。全量 `158` 个测试文件 / `2428` 个用例通过，`tsc --noEmit` 通过。真实应用验证见 `docs/DESIGN.md` 验收记录。

## 1.17 批量栏置底、回收站批量操作与空白框选手势（2026-12-17）

- **底部批量工具栏**：`ExplorerTree.tsx` 把 `.batch-bar` 从列表上方（`.error`/`.file-columns`/`.tree` 之前）移到 `.explorer` 卡片最底部（用于框选提示的 `.marquee-box` 浮层之后、关闭标签之前），成为 `flex: none` 的页脚，不覆盖最后一行；显示条件改为 `selectionCount(selection) >= 2 || (browseMode === 'directory' && multiSelect && selectionCount(selection) >= 0)`：目录多选模式始终显示（0 项时「移动 / 加标签 / 删除」`disabled`，「全选 / 退出多选」可用），非多选 ≥2 项才显示且不渲染「全选 / 退出多选」，树模式多选不会出现空栏（该条件仅目录模式生效；树模式 Ctrl 多选 ≥2 时仍出现原有「已选 N 项 / 移动 / 加标签 / 删除」，测试 `bottom batch toolbar` 已锁定）。删除按钮沿用按钮坐标传给 `deleteIds(selectedVisible, { x, y })` 弹确认浮层。`ExplorerTree.css` 重写基础 `.batch-bar`：`display:flex; flex:none; align-items:center; flex-wrap:nowrap; gap:6px; margin:0 14px 12px; padding:8px 10px; border:1px solid var(--color-border); border-radius:12px; background:var(--color-surface-muted); box-shadow:var(--shadow-xs); min-width:0`；`.batch-count` 不收缩；`.batch-bar button { flex:1 1 0; min-width:0; height:30px; padding:0 8px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:500 }`，`:disabled { opacity:.45 }`，`.danger` 保留危险红底红字；文件末尾追加 `@container (min-width:361px) { .explorer .batch-bar { flex-wrap: nowrap } }`（压过 `@scope` 里的 `.batch-bar { flex-wrap: wrap }`）、`@container (max-width:360px)`（margin 8px、padding 6px、gap 4px、按钮 28px 高 / 11.5px）与 `@container (max-width:240px)`（计数独占一行、按钮 `flex: 1 1 calc(50% - 2px)` 两列换行，`button.danger { flex-basis: 100% }` 让「删除」独占底部整行，形成 2＋2＋1 网格）。
- **空白框选（非多选也可）+ 空白点击退出多选**：`ExplorerTree.tsx` 的 `startMarquee` 条件放宽为 `if (browseMode !== 'directory' || event.button !== 0) return;`（不限 `multiSelect`，仍排除 `.row, button, input, .actions` 目标）；基线 `const baseline = multiSelect ? selection : clearSelection();`（非多选拖动从空基线开始，不带之前单击打开的行）。`apply()` 与 `onUp()` 中计算 `next = marqueeSelection(baseline, hits)`，当 `!multiSelect && next.selected.size > 0` 时立即 `multiSelect = true; editingId = null; menu = null;`（拖动过程中 rAF 内即时进入多选，复选框滑入、底部批量栏显示「已选 N 项」），随后 `selection = next`。`onUp()` 未移动（未超过 `MARQUEE_THRESHOLD`）时：`multiSelect` 为真则整体退出多选（`multiSelect=false; selection=clearSelection(); editingId=null; menu=null; store.selectNode(null)`，与 `exitMultiSelect` 等效，隐藏复选框与底部栏、保留列表与滚动）；非多选时为无操作。拖动超过阈值后走框选（多选模式下继续框选不退出）；`onCancel` / Esc 清理不变。测试见 `ExplorerTree.multiSelect.dom.test.ts`（新增：多选模式空白纯点击退出多选并清空、多选模式空白拖动仍框选、非多选空白拖动框到行即时进入多选且松手保持、非多选空白拖动未框到行不进入、非多选空白纯点击无操作、底部批量栏位置/0 项禁用/全选启用/非多选 ≥2 项/树模式多选不出现空栏）。
- **回收站工具栏**：`TrashPanel.tsx` 删除 `purge()` 与「清理过期内容」按钮，改为「全部恢复」（`button.trash-restore-all` 中性描边）与「全部永久删除」（`button.danger` 危险红）；两者 `disabled={!!busy || !entries.length}`，操作中显示「正在恢复… / 正在删除…」。`restoreAll(point)`：`askConfirmAt('恢复回收站中的全部 N 项？', { x, y, detail: '恢复后条目会回到原来的位置。', confirmLabel: '全部恢复', danger: false })`；确认后遍历 `entries` 快照逐个 `api.restore(dbPath, entry.uid)`，成功项 `setEntries(filter)` 并 `onrestore?.(node)`，失败收集标题与原因继续其余项，结束后 `setError('有 N 项未能恢复：标题、…（原因）')`；`purgeAll(point)`：`askConfirmAt('永久删除回收站中的全部 N 项？', { x, y, detail: '此操作不可撤销，将被永久删除。', confirmLabel: '全部永久删除' })`，遍历 `entries` 逐个 `api.purgeEntry(dbPath, entry.uid)`，成功项移除，失败收集后 `setError('有 N 项未能永久删除：标题、…（原因）')`。二者都作用于回收站全部条目而非 `visible`（本地筛选不影响）。`usePrompt.tsx` 的 `ConfirmAtOptions`/`AnchorConfirmRequest` 增加 `danger?: boolean`（默认 `true` 维持删除/永久删除红色危险；普通确认传 `danger: false`），`ConfirmPopover.tsx` 增加 `danger = true` prop，确认按钮 `className={danger ? 'danger' : 'primary'}`；`ConfirmPopover.css` 增加 `.confirm-popover-actions .primary`（`--color-accent` 底 + `--color-accent-contrast` 字、悬停 `--color-accent-hover`）。`TrashPanel.css` 合并 `.trash-toolbar button.trash-restore-all, .trash-toolbar button.danger` 基础样式（36px 高、10px 圆角、字重 600），`.trash-restore-all` 表面底 + 边框（悬停灰底、按下 `--color-accent-soft`），`.trash-toolbar button.danger` 浅红底红字；窄容器（≤560px）两者占满整行；focus-visible 与 reduced-motion 列表加入 `.trash-restore-all`。打开页签时静默 `api.purge(dbPath, retentionDays)` 的自动过期清理与 `TrashApi.purge` 保留不变。
- **测试**：`ExplorerTree.multiSelect.dom.test.ts` 19 个用例（原 12 + 新增 7）；`ExplorerTree.test.ts` 增加源码契约（底部顺序、`flex: none` / 12px 圆角、`@container 360/240`、`startMarquee` 放宽条件与即时进入多选、`next.selected.size > 0`、`else if (multiSelect)` 退出分支）；`TrashPanel.dom.test.ts` 替换为 6 个新用例（工具栏双按钮/无「清理过期内容」/挂载静默 sweep、全部恢复确认与过滤无关/逐项回调/空态禁用、全部恢复部分失败继续并报错、全部永久删除确认/危险按钮/过滤无关/空态禁用、全部永久删除部分失败、空库禁用）；`dangerStyles.test.ts` 更新回收站断言（`className="danger"` 的「全部永久删除」按钮、含「全部恢复」、不含「清理过期内容」）；`ExplorerTree.test.ts` 同时锁定 2＋2＋1 窄栏规则。全量 `154` 个测试文件 / `2393` 个用例通过，`tsc --noEmit` 通过。真实应用验证见 `docs/DESIGN.md` 验收记录。

## 1.15 回收站：自动保留 30 天 + 手动永久删除任意条目（2026-12-17）

- **Rust 核心**：`crates/znotes-core/src/trash.rs` 新增 `pub fn purge_entry(conn: &Connection, db_path: impl AsRef<Path>, uid: &str) -> TrashResult<PurgeReport>`：空 uid → `TrashError::Invalid`；用 `load_record`（哈希路径 + 旧 `<uid>.toml` 回退）找快照，找不到 → `TrashError::NotFound`；按 `record.node_id`/`get_node_by_uid` 找节点，若存在且 `deleted` 为真则 `crate::tree::hard_delete_node`（外键级联删子树与块），随后删除快照文件，返回 `{ scanned: 1, purged: 1 }`；不检查 `deleted_at`/保留期。新增 core 测试 `purge_entry_physically_removes_one_item_and_leaves_siblings`、`purge_entry_ignores_retention_and_is_not_found_afterwards`、`purge_entry_handles_legacy_snapshot_names`。
- **Tauri 命令与绑定**：`apps/desktop/src-tauri/src/commands/trash.rs` 新增 `#[tauri::command] pub fn purge_trash_entry(db_path: String, uid: String) -> Result<PurgeReportDto, AppError>`，并在 `apps/desktop/src-tauri/src/bindings.rs` 的 `collect_commands!` 中注册；通过 `cargo run --manifest-path apps/desktop/src-tauri/Cargo.toml --bin export_bindings` 重新生成 `apps/desktop/src/lib/ipc/bindings.ts`（新增 `commands.purgeTrashEntry`，其余仅为同步的文档注释）。自动清理仍沿用启动后台 sweep（`spawn_startup_trash_cleanup`/`cleanup_expired`）。
- **前端**：`features/trash/trashApi.ts` 的 `TrashCommandSurface` 加 `purgeTrashEntry(dbPath, uid)`，`TrashApi` 加 `purgeEntry(dbPath, uid)`，`createTrashApi` 对应解包。`TrashPanel.tsx`：`usePrompt()` 解构 `askConfirmAt`；新增 `purgeEntry(entry, point)`：`askConfirmAt('永久删除' + (文件夹|笔记) + '“' + title + '”？', { x, y, detail: '此操作不可撤销，将被永久删除。', confirmLabel: '永久删除' })`，确认后 `api.purgeEntry(dbPath, entry.uid)` 并从 `entries` 移除该项，错误写入 `error`；每行 `.trash-row-side` 在 `.trash-restore` 后新增 `button.trash-purge`（`aria-label="永久删除 标题"`，onClick 用 `event.clientX || 按钮中心`、`event.clientY || 按钮底边` 作坐标）；加载 effect 在 `active` 为真时先静默 `api.purge(dbPath, retentionDays)` 再 `api.list(dbPath)`（不改变既有 30 天保留与列表行为）。`TrashPanel.css` 新增 `.trash-purge`（危险红 `--color-danger-soft`/`--color-danger`、同「恢复」32px 高、窄容器 `flex-wrap` 换行）。整页「清理过期内容」按钮继续走原 `askConfirm` 居中 Dialog。
- **测试**：`TrashPanel.dom.test.ts` 新增 5 个用例；`cargo test -p znotes-core --test trash` 20 通过；`cargo check -p znotes-desktop` 通过；全量 `150` 个测试文件 / `2336` 个用例通过，`tsc --noEmit` 通过。真实应用验证见 `docs/DESIGN.md` 验收记录「回收站手动永久删除」。

## 1.14 删除确认浮层（光标处弹出，2026-12-17）

- **组件**：新增 `apps/desktop/src/lib/components/ConfirmPopover.tsx` + `ConfirmPopover.css`（`role="alertdialog"`、`aria-labelledby`/`aria-describedby`、`tabIndex=-1`、`.confirm-popover` fixed 定位 + `clampMenuPosition` 视口夹取，默认尺寸 300×132 兜底；挂载 `cancelButton.focus()`（安全默认）、Tab/Shift+Tab 在两按钮间强制循环、`document` 捕获阶段 `pointerdown` 外部取消、捕获阶段 `keydown Escape` `preventDefault + stopPropagation` 后取消、卸载时 `previous?.isConnected && previous.focus()`；`settle()` 用 `settled` ref 防重复；事件监听通过 `settleRef` 调最新回调）。样式全部用令牌：13px 圆角、`--color-surface`、`--color-border`、`--shadow-lg`、`--z-modal`，`@media (prefers-reduced-motion: no-preference)` 下 `zn-reveal 130ms var(--ease-arrive)`；取消按钮中性 `--color-surface-muted`，确认按钮 `.danger` 为 `--color-danger-soft` 底 + `--color-danger` 字、悬停 `color-mix(in srgb, var(--color-danger) 16%, var(--color-danger-soft))`。
- **Hook**：`usePrompt.tsx` 新增 `askConfirmAt(heading, { x, y, detail?, confirmLabel?, cancelLabel? }) => Promise<boolean>`，独立 `anchorRequest`/`anchorPending` state（新请求先 resolve(false) 旧请求、卸载 resolve(false)），`dialog` 返回 Fragment `<>{request && <Dialog …/>}{anchorRequest && <ConfirmPopover …/>}</>`；原有 `askConfirm`/`askPrompt` 与 `buildConfirmConfig(message, confirmLabel, '取消', true)` 行保持不动（标签/回收站清理仍用居中 Dialog）。
- **文案纯函数**：新增 `apps/desktop/src/lib/features/explorer/deleteConfirm.ts`：`TRASH_RECOVERY_DETAIL = '30天内可恢复或在回收站中永久删除'`、`buildDeleteConfirm({ kind: 'folder'|'note'|'items'|'notes', title?, count? })` → `{ heading, detail }`；folder `文件夹“xxx”将会被放入回收站`、note `笔记“xxx”将会被放入回收站`、items `选中的 N 项将会被放入回收站`、notes `选中的 N 条笔记将会被放入回收站`，空标题 `未命名`。
- **接入**：`explorerActions.ts` 的 `ExplorerActionsHost.askConfirm` 换成 `askDeleteConfirm(input, point)`，`deleteIds(ids, point?)` 按 `roots.length===1` 且 `node_type==='folder'` → folder、否则 note、多条 → items 构造文案并以 `point ?? 视口中心` 调 `askDeleteConfirm`；`handleMenuAction` 在 `host.setMenu(null)` 前保存 `anchor = menu ? { x: menu.x, y: menu.y } : undefined`，`case 'delete'` 传 `deleteIds(ids, anchor)`；`ExplorerTree.tsx` 用 `buildDeleteConfirm` + `askConfirmAt(copy.heading, { x, y, detail })` 实现 `askDeleteConfirm`，批量条删除按钮 onClick 取 `event.clientX || 按钮中点`、`event.clientY || 按钮底边` 传给 `deleteIds(selectedVisible, { x, y })`。`NoteList.tsx` 同样改为 `askConfirmAt` + `buildDeleteConfirm`（`kind: 'note'` / `'notes'`），`act()` 在 `setMenu(undefined)` 前抓 `anchor = menu ? { x: menu.x, y: menu.y } : undefined`，批量条按钮传点击坐标。
- **测试**：新增 `ConfirmPopover.dom.test.ts`（8：结构/无遮罩无下拉/按钮顺序与 danger、定位与边界夹取、初始焦点取消与 Tab 循环、按钮回调、Esc 取消且不泄漏、外部/内部 pointerdown、焦点归还、自定义标签）、`deleteConfirm.test.ts`（6：四种文案/空标题/特殊字符）、`ExplorerTree.dom.test.ts` 新增「delete confirmation popover」6 个用例（文件夹/笔记/批量文案与坐标、取消/Esc/外部不删、确认删除并清空选择/`onmutate`、批量条、边界夹取）、`NoteList.dom.test.ts` 新增 3 个用例；更新 `ExplorerTree.test.ts`/`NoteList.test.ts`/`Dialog.test.ts`/`dangerStyles.test.ts` 契约。全量 `150` 个测试文件 / `2331` 个用例通过，`tsc --noEmit` 通过。真实应用验证见 `docs/DESIGN.md` 验收记录「删除确认浮层」。

## 1.13 新建快速化、默认文件夹路由与新建后滚动高亮（2026-12-17）

- **新建笔记不再弹窗**：删除 `features/notetypes/`（`CreateNote.tsx`、`CreateNote.test.ts`、`noteTypes.css`），`ShellOverlays.tsx` 移除 `pendingCreate/createSelectedNote/onCloseCreate` 与 `CreateNote` 渲染；`AppShell.tsx` 删除 `pendingCreate`/`createSelectedNote`，新增 `createNoteQuickly(target, failureNotice)`：校验 `dbPath`、`creating` 防连点、内容页签保护（非内容页签切到 `browse`）、`target ?? findDefaultFolder(notes.tree)?.id ?? null` 落点（`null` 交给后端自动建「默认」）、`settleEditor()` 先保存当前笔记、`notes.createNote(folderId, '未命名笔记', { activate: false })`、`openNoteById`、`focusEditorBodyWhenReady`；`newNote(parent = defaultNewNoteParent())` 与 `quickNew()`（固定 `null` → 默认）都委托给它。`handleKeydown` 不再因 `pendingCreate` 拦截快捷键。
- **空白右键目标**：`explorerActions.ts` 新增 `blankNoteTarget()`（文件管理模式当前目录非根时取 `host.getCurrentDir()`，其余——树模式与目录模式根——取 `findDefaultFolder(store.tree)?.id ?? null`）与 `blankFolderTarget()`（文件管理模式 `host.getCurrentDir()`，树模式 `null` 根）；`ExplorerActionsHost` 新增 `getCurrentDir`，`ExplorerTree` 传入 `() => currentDir`。不再使用 `host.getParentId()`（它受选中行影响）。行上右键逻辑不变（文件夹→自身，笔记→自身 `parent_id ?? getParentId()`）。
- **新建后高亮 + 平滑滚动**：`NotesStore` 新增 `revealNodeId` / `revealToken`（`createNode` 与 `createNote` 每次刷新树后递增 token 并记录新节点 id；两者加入 `observe` 列表）。`ExplorerTree` 在 `render` 开头消费新 token：树模式 `expandAncestors(parent_id)` 展开祖先、`selection = selectOnly(id)`；目录模式若新行的 `parent_id` 与 `currentDir` 不同则切换目录（把旧目录压入 `dirHistory`、清空 `dirForward`、`editingId/menu/positions` 清理、`pendingDirMotion = 'forward'`），同目录则仅选中。`animateRows()` 在所有动画/FLIP 之后执行挂起的 `pendingScrollId`：用 `row.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' })`（没有 `scrollIntoView` 时退回 `treeEl.scrollTo` 居中，jsdom 两者都没有则静默不崩），浏览页签隐藏时不消费、显示后再滚动。高亮沿用既有 `.row.selected` 选中胶囊，不新增高亮样式。
- **8px 高亮底线**：`ExplorerTree.css` 窄档 `@container (max-width: 360px/300px/220px)` 中 `.explorer .tree` 的左右 padding 固定 8px（`4px 8px 10px`、`2px 8px 8px`），不再出现 6px/2px；`.label` 右侧保留 `30px`/`28px`；表头 `.file-columns` 与目录行共用 8px 外侧留白（`margin: 0 8px 2px`、行在 `.tree` 内 8px 起）并对齐内边距 6px（≤300px 表头与行都改单列 `minmax(0,1fr)`，表头保留「名称」、隐藏 `.col-actions`，行 `.actions` 绝对定位悬浮在行右侧 `inset-inline-end: 4px`）；工具列 `360px` 档工具栏两行、**选中/悬停胶囊左右距卡片边缘恒为 8px**。
- **测试**：`ExplorerTree.dom.test.ts` 新增空白右键目标（树模式→默认/根、目录模式根与子目录、选中行无关）、树模式折叠祖先自动展开并选中+平滑滚动（含 reduced-motion `auto`）、目录模式跨目录切换+面包屑+滚动、同目录不切换+滚动；`ExplorerTree.test.ts` 源码契约（8px 基线、`blankNoteTarget/blankFolderTarget`、reveal/滚动）；`notesStore.test.ts` 覆盖 `revealNodeId/revealToken`；`shell.test.ts` 更新 `createNoteQuickly`/`quickNew`/`newNote` 契约并断言不再存在 `pendingCreate/CreateNote`。全量 `148` 个测试文件 / `2306` 个用例通过，`tsc --noEmit` 通过。真实应用验证见 `docs/DESIGN.md` 验收记录。

## 1.9 列表与块间距（2026-12-16）

- **统一块间距**：`Editor.css` 的 `.znote-surface > *` 给顶层块 `margin-block: 0 var(--space-3)`（12px），但 `.znote-surface ul, .znote-surface ol { margin: 0 }`（特异性更高）曾把顶层列表的下边距覆盖为 0，导致列表与段落/相邻列表贴在一起。新增 `.znote-surface > ul, .znote-surface > ol { margin-block: 0 var(--space-3); }` 放在列表重置之后，顶层无序/有序/任务列表统一保留 12px 下边距；嵌套列表仍保持 0 间距紧贴父项。引用块外层也改为 `margin: 0 0 var(--space-3)`，内部段落 `margin-block: 0 var(--space-3)` 且 `:last-child { margin-bottom: 0 }`（此前内部段落沿用浏览器默认 16px 上下边距），使引用块与段落/列表/代码块共享同一 12px 节奏。
- **任务列表对齐**：`.znote-task-list` 的 `padding-left` 从 `var(--space-1)` 改为 `0`；`.znote-task-checkbox` 的 `margin` 改为 `calc(var(--space-1) + 2px) 0 0`，清掉浏览器默认左右/下边距；配合 `.znote-task-item` 的 `gap: var(--space-2)`，16px 勾选框 + 8px 间距 = 24px（`--space-5`），与无序/有序列表的 `padding-left: var(--space-5)` 正文左缘完全一致，嵌套混合列表每层内容统一右移 24px；勾选框顶部 6px 使其在 16px 字号 / 1.75 行高的 27.19px 单行内视觉居中。
- **验证**：新增 `src/lib/features/editor/editorSpacing.test.ts`（读取 `Editor.css` 与 `tokens.css` 固定块间距/对齐/引用节奏三条契约）；真实应用隔离笔记库用 WebView2 CDP 测量顶层混合块间隙均为 12px、任务勾选框与正文左缘对齐（偏移 24px）、单行高度均 27.19px，并验证工具栏新建任务列表的真实 nodeview 样式（`ul` padding-left 0 / margin-bottom 12px、checkbox `6px 0 0`、gap 8px、正文偏移 24px）。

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
