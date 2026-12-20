/**
 * Explorer tree multi-select / context menu / drag wiring (N22).
 *
 * Like the other component tests in this project, this pins structural
 * contracts from the component source (Vitest cannot mount Svelte components in
 * this setup). The behaviour behind each wiring point lives in the pure sibling
 * modules and is covered in `selection.test.ts`, `dnd.test.ts`,
 * `contextMenu.test.ts` and `batch.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const source = [
  'ExplorerTree.tsx',
  'browseMode.ts',
  'ExplorerHeader.tsx',
  'ExplorerEmpty.tsx',
  'ExplorerRow.tsx',
  'ExplorerRootDrop.tsx',
  'explorerDrag.ts',
  'explorerActions.ts',
  'treeKeyboard.ts',
  'deleteConfirm.ts',
  'multiSelect.ts',
  'quickNew.ts',
  'presenceMap.ts',
  'ExplorerPresenceMarker.tsx',
  'ExplorerTree.css',
]
  .map((name) => readFileSync(resolve(here, name), 'utf8'))
  .join('\n');
const tauriConfig = JSON.parse(
  readFileSync(resolve(here, '../../../../src-tauri/tauri.conf.json'), 'utf8'),
) as {
  app: { windows: Array<{ label: string; dragDropEnabled?: boolean }> };
};

describe('ExplorerTree multi-select wiring', () => {
  it('resolves clicks through the shared selection module', () => {
    expect(source).toContain('applyClick(selection, visibleIds, entry.node.id, mods)');
    expect(source).toContain('aria-multiselectable="true"');
    expect(source).toContain('rowSelected(entry.node.id)');
  });

  it('supports Ctrl+A and Esc on the tree', () => {
    expect(source).toContain("event.key.toLowerCase() === 'a'");
    expect(source).toContain('selectAll(visibleIds)');
    expect(source).toContain("event.key === 'Escape'");
    expect(source).toContain('clearSelection()');
  });
});

describe('ExplorerTree folder quick actions', () => {
  it('puts create-folder and create-note actions on every folder row', () => {
    expect(source).toContain('在此文件夹新建文件夹');
    expect(source).toContain('在此文件夹新建笔记');
    expect(source).toContain('folder-add');
    expect(source).toContain('file-add');
    expect(source).toContain('newFolderIn(node.id)');
  });
});

describe('ExplorerTree batch operations', () => {
  it('exposes a batch toolbar for a multi-row selection', () => {
    expect(source).toContain('selectionCount(selection) >= 2');
    expect(source).toContain('role="toolbar"');
    expect(source).toContain('tagIds(');
    expect(source).toContain('dropNestedIds(');
  });

  it('confirms destructive deletes through the cursor-anchored popover, never window.confirm', () => {
    expect(source).not.toContain('window.confirm');
    expect(source).not.toContain('askConfirm(');
    expect(source).not.toContain('移入回收站？');
    expect(source).not.toContain('删除「');
    expect(source).toContain('usePrompt()');
    expect(source).toContain('askConfirmAt(');
    expect(source).toContain('askDeleteConfirm');
    expect(source).toContain('buildDeleteConfirm');
    expect(source).toContain('30天内可恢复或在回收站中永久删除');
    expect(source).toContain('function deleteIds(ids: number[], point?: ConfirmPoint)');
    expect(source).toContain("input = { kind: 'items', count: roots.length };");
    // The menu closes before the confirmation asks; the popover uses the menu anchor.
    expect(source).toContain('const anchor = menu ? { x: menu.x, y: menu.y } : undefined;');
    expect(source).toContain('await deleteIds(ids, anchor);');
    expect(source).toContain('const anchor = point ?? { x: window.innerWidth / 2, y: window.innerHeight / 2 };');
    // Batch bar passes the click position.
    expect(source).toContain('deleteIds(selectedVisible, {');
  });
});

describe('ExplorerTree drag feel', () => {
  it('keeps a stable drop marker and auto-scrolls at the edges', () => {
    expect(source).toContain('updateAutoScroll');
    expect(source).toContain('autoScrollStep');
    expect(source).toContain('dragScrollStart');
    expect(source).not.toContain('previewShifts');
  });
});

describe('ExplorerTree root-tail drop', () => {
  it('treats the blank area below the last row as a root drop in tree mode', () => {
    expect(source).toContain('function isBelowLastRow(');
    expect(source).toMatch(/if \(browseMode === 'tree' && isBelowLastRow\(event\.clientY\)\) \{/);
    expect(source).toContain("dragOver = { targetId: null, zone: 'root' }");
  });

  it('never treats a pointer inside a row as the root tail', () => {
    expect(source).toContain('return pointerY > lastBottom;');
    expect(source).toContain(
      'dragOver?.targetId === entry.node.id && localY >= 0 && localY <= slot.height',
    );
  });

  it('moves and sorts to the root end when the drop hint has no target row', () => {
    expect(source).toContain('planRootDrop');
    expect(source).toContain('async function applyRootDrop(');
    expect(source).toMatch(
      /if \(hint\.targetId === null\) \{[\s\S]*?void applyRootDrop\(ids\)/,
    );
    expect(source).toMatch(/function onRootDrop\(event: DragEvent\): void \{[\s\S]*?void applyRootDrop\(ids\)/);
  });
});

describe('ExplorerTree subtree drag preview', () => {
  it('expands dragged roots to their visible descendants for the preview', () => {
    expect(source).toContain('subtreeDragIds(visible, dragRoots)');
    expect(source).toContain('dragBadge = dragIds.length');
    expect(source).toContain('dragging && dragRoots.includes(node.id)');
  });

  it('still moves only the top-most rows', () => {
    expect(source).toMatch(/for \(const id of dropNestedIds\(store\.tree, ids\)\)/);
  });
});

describe('ExplorerTree layout edges', () => {
  it('hides horizontal overflow but keeps vertical scrolling', () => {
    expect(source).toMatch(/\.tree \{[^}]*overflow-x: hidden;[^}]*overflow-y: auto;/);
    expect(source).toMatch(/\.row \{[^}]*min-width: 0;[^}]*max-width: 100%;/);
    expect(source).toMatch(/\.label \{[^}]*min-width: 0;[^}]*max-width: 100%;/);
  });

  it('centers the row action group and its icon buttons', () => {
    expect(source).toMatch(
      /\.actions \{[^}]*top: 50%;[^}]*transform: translateY\(-50%\);/,
    );
    expect(source).toMatch(
      /\.actions button \{[^}]*display: inline-flex;[^}]*align-items: center;[^}]*justify-content: center;[^}]*width: 28px;[^}]*height: 28px;[^}]*padding: 0;[^}]*line-height: 0;/,
    );
  });

  it('keeps the explorer on one gutter and text rail with roomier spacing', () => {
    expect(source).toMatch(/\.tree \{[^}]*padding: 6px 14px 14px;/);
    expect(source).toMatch(/\.toolbar \{[^}]*padding: 16px 14px 10px;/);
    expect(source).toMatch(
      /\.label \{[^}]*gap: 10px;[^}]*min-height: 40px;[^}]*padding: 0 36px 0 4px;/,
    );
    expect(source).toMatch(
      /\.row \{[^}]*min-height: 42px;[^}]*border-radius: 10px;/,
    );
    expect(source).toMatch(/\.tree > \.row \+ \.row \{ margin-top: 2px; \}/);
    expect(source).toMatch(/\.row\.selected,[\s\S]*?background: var\(--row-bg\);/);
    expect(source).toMatch(/\.row:hover:not\(\.selected\),[\s\S]*?background: var\(--row-bg\);/);
    // Hidden hover actions must not steal clicks from the row label.
    expect(source).toMatch(/\.actions \{[^}]*pointer-events: none;/);
    expect(source).toMatch(/\.row:hover \.actions, \.row:focus-within \.actions \{[^}]*pointer-events: auto;/);
  });

  it('compacts toolbar, gutters and table columns in a very narrow pane', () => {
    expect(source).toContain('@container (max-width: 360px)');
    expect(source).toContain('@container (max-width: 300px)');
    expect(source).toContain('@container (max-width: 220px)');
    expect(source).toMatch(
      /\.explorer \.toolbar\.directory \{[\s\S]*?grid-template-columns: minmax\(0, 1fr\) minmax\(0, 1fr\);[\s\S]*?'nav actions'[\s\S]*?'crumb crumb'/,
    );
    expect(source).toMatch(
      /\.explorer \.toolbar\.directory \.dir-nav-btn,[\s\S]*?\.explorer \.toolbar\.directory \.toolbar-actions button \{[^}]*flex: 1 1 0;[^}]*width: auto;[^}]*min-width: 0;/,
    );
    expect(source).toMatch(
      /\.explorer \.row\.directory-row \{[\s\S]*?grid-template-columns: minmax\(0, 1fr\);/,
    );
    expect(source).toMatch(
      /\.explorer \.row\.directory-row \.actions \{[\s\S]*?position: absolute;[\s\S]*?inset-inline-end: 4px;[\s\S]*?transform: translateY\(-50%\);/,
    );
    // Wide baseline spacing rules stay intact above the compact overrides.
    expect(source).toContain('.explorer .file-columns {');
    expect(source).toContain('grid-template-columns: minmax(0, 1fr) 148px 148px 92px;');
  });

  it('keeps an 8px pill-to-card gutter as a hard baseline at every narrow step', () => {
    // Every narrow container step keeps the tree side gutters at 8px (never
    // narrower) and the header / directory rows at the same 8px outer inset,
    // so the selected-pill highlight always leaves 8px to the card edge.
    const narrow = source.slice(source.indexOf('@container (max-width: 360px)'));
    expect(narrow).not.toMatch(/\.tree \{[^}]*padding: [^;]* [2-7]px/);
    const treePads = Array.from(narrow.matchAll(/\.explorer \.tree \{[^}]*padding: ([^;]+);/g)).map(
      (m) => m[1].trim(),
    );
    expect(treePads.length).toBeGreaterThanOrEqual(2);
    for (const pad of treePads) {
      const parts = pad.split(/\s+/);
      const horizontal = parts.length === 1 ? parts[0] : parts[1];
      expect(horizontal).toBe('8px');
    }
    const columnPads = Array.from(
      narrow.matchAll(/\.explorer \.file-columns \{[^}]*margin: 0 ([^;]+);/g),
    ).map((m) => m[1].trim());
    expect(columnPads.length).toBeGreaterThanOrEqual(1);
    for (const margin of columnPads) {
      expect(margin.startsWith('8px')).toBe(true);
    }
    // Directory rows keep at least a 6px inner padding on top of the 8px tree
    // gutter, and the 360px step shares the same 8px outer gutter.
    for (const rowPad of Array.from(
      narrow.matchAll(/\.explorer \.row\.directory-row \{[^}]*padding: 0 (\d+)px;/g),
    ).map((m) => Number(m[1]))) {
      expect(rowPad).toBeGreaterThanOrEqual(6);
    }
    expect(narrow).toContain('.explorer .file-columns {\n    margin: 0 8px 2px;');
    expect(narrow).toMatch(/\.explorer \.row\.directory-row \{[^}]*padding: 0 6px;/);
    // Tree-mode toolbar also compacts so its title + three buttons stay inside the card.
    expect(narrow).toContain('.explorer .toolbar:not(.directory) {');
    expect(narrow).toMatch(
      /\.explorer \.toolbar:not\(\.directory\) \.toolbar-actions button \{[^}]*flex: 1 1 0;[^}]*min-width: 0;[^}]*max-width: 40px;[^}]*height: 28px;/,
    );
  });

  it('drops the breadcrumb onto its own row smoothly in a narrow pane', () => {
    expect(source).toContain("@container (max-width: 680px)");
    expect(source).toMatch(
      /\.explorer \.toolbar\.directory \{[\s\S]*?grid-template-areas:[\s\S]*?'nav \. actions'[\s\S]*?'crumb crumb crumb'/,
    );
    expect(source).toContain('animation: breadcrumb-drop var(--duration-slow) var(--ease-standard);');
    expect(source).toMatch(/@keyframes breadcrumb-drop \{[\s\S]*?opacity: 0;[\s\S]*?translate: 0 -8px;/);
    expect(source).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.explorer \.toolbar\.directory \.explorer-breadcrumb \{[\s\S]*?animation: none;/,
    );
  });

  it('renders the breadcrumb as an Explorer-style gray address bar with gray hierarchy', () => {
    const breadcrumb = source.slice(
      source.indexOf('.explorer-breadcrumb {'),
      source.indexOf('.explorer-breadcrumb .breadcrumb-rename {'),
    );
    expect(breadcrumb).toMatch(/background: var\(--color-accent-soft\);/);
    expect(breadcrumb).toMatch(/height: 32px;/);
    expect(breadcrumb).toMatch(/padding: 0 6px;/);
    expect(breadcrumb).toMatch(/border-radius: 8px;/);
    expect(breadcrumb).toMatch(
      /\.explorer-breadcrumb \.crumb \{[\s\S]*?color: var\(--color-text-muted\);/,
    );
    expect(breadcrumb).toMatch(
      /\.explorer-breadcrumb \.crumb\.current \{[\s\S]*?color: var\(--color-text\);/,
    );
    expect(breadcrumb).toMatch(
      /\.explorer-breadcrumb \.crumb-sep \{[\s\S]*?color: var\(--color-text-subtle\);/,
    );
    // The earlier green accent experiment is fully removed.
    expect(source).not.toContain('--crumb-strength');
    expect(source).not.toContain('--crumb-accent');
    expect(source).not.toContain('#22b14c');
  });

  it('offers two persistent browse modes with icon navigation, breadcrumb and a table view', () => {
    expect(source).toContain('browseMode');
    expect(source).toContain("browseMode: 'tree' | 'directory'");
    expect(source).toContain('aria-label="后退"');
    expect(source).toContain('aria-label="前进"');
    expect(source).toContain('aria-label="上一级文件夹"');
    expect(source).toContain('主目录');
    expect(source).toContain('explorer-breadcrumb');
    expect(source).toContain('重命名当前文件夹');
    expect(source).toContain('切换到文件夹形式');
    expect(source).toContain('切换到树状结构');
    expect(source).toContain('browse-mode-toggle');
    expect(source).toContain('名称');
    expect(source).toContain('创建时间');
    expect(source).toContain('修改时间');
    expect(source).toContain('function enterDirectory(');
    expect(source).toContain('function goBackDirectory(');
    expect(source).toContain('function goForwardDirectory(');
    expect(source).toContain('function goUpDirectory(');
    expect(source).toContain('function navigateToDirectory(');
    expect(source).toContain('function renameCurrentFolder(');
    // The chosen mode is remembered across launches in localStorage.
    expect(source).toContain("BROWSE_MODE_STORAGE_KEY = 'znotes.browseMode'");
    expect(source).toContain('function readBrowseMode()');
    expect(source).toContain('function writeBrowseMode(');
    expect(source).toMatch(/let browseMode: 'tree' \| 'directory' = readBrowseMode\(\);/);
    expect(source).toContain('writeBrowseMode(next);');
    // Old text controls / segmented switch are replaced by icon controls.
    expect(source).not.toContain('返回上一个目录');
    expect(source).not.toContain('browse-mode-switch');
    expect(source).not.toContain('browse-subhead');
    expect(source).not.toContain('dir-arrow');
  });
});

describe('ExplorerTree context menu and drag', () => {
  it('mounts the shared ContextMenu and builds items from the selection', () => {
    expect(source).toContain("import ContextMenu from '../../components/ContextMenu'");
    expect(source).toContain('buildMenuItems(menuNodes)');
    expect(source).toContain('openMenu(entry, event)');
  });

  it('opens the context menu from the whole row, not only the label', () => {
    expect(source).toMatch(/<li[\s\S]*?onContextMenu=/);
    expect(source).toContain("closest('input')");
    expect(source).toContain('onCreateNoteInFolder={(id) => {');
    expect(source).toContain('oncreate(id);');
    expect(source).toContain('newFolderIn(node.id)');
    expect(source).toContain('oncreate(newTarget);');
    expect(source).toContain('await newFolderIn(newTarget);');
    expect(source).toContain("case 'new-note':");
    expect(source).toContain("case 'new-folder':");
  });

  it('offers new note / new folder on row menus and on right-clicking blank space', () => {
    expect(source).toContain('openBlankMenu');
    expect(source).toContain('buildBlankMenuItems');
    expect(source).toContain('buildBlankMenuItems({ currentFolder: browseMode === \'directory\' && currentDir !== null })');
    expect(source).toContain(': buildMenuItems(menuNodes)');
    // The host injects the native-picker import/export callbacks.
    expect(source).toContain('askImport: async (parentId) => {');
    expect(source).toContain('runExport: async (scope) => {');
    expect(source).toMatch(/className="explorer"[\s\S]*?onContextMenu=\{/);
    expect(source).toContain("target.closest('.row, input, button')");
    expect(source).toContain("entry.node.node_type === 'folder'");
    expect(source).toContain('entry.node.parent_id ?? host.getParentId()');
    // Both row kinds and blank space route through the shared menu model.
    expect(source).toContain('buildCopyLink, menuNodeFromEntry');
    // Blank-space targets: tree mode notes -> 默认, folders -> root; directory
    // mode notes stay in the current folder (root -> 默认), folders stay there.
    expect(source).toContain('function blankNoteTarget()');
    expect(source).toContain('function blankFolderTarget()');
    expect(source).toContain("return findDefaultFolder(store.tree)?.id ?? null;");
    expect(source).toContain("return host.getBrowseMode() === 'directory' ? host.getCurrentDir() : null;");
    expect(source).toContain('oncreate(blankNoteTarget());');
    expect(source).toContain('await newFolderIn(blankFolderTarget());');
    expect(source).toContain('getCurrentDir: () => currentDir,');
  });

  it('reveals freshly created rows with selection, ancestor expansion and smooth scroll', () => {
    expect(source).toContain('let handledRevealToken = -1;');
    expect(source).toContain('let pendingScrollId: number | null = null;');
    expect(source).toContain('store.revealToken !== handledRevealToken');
    expect(source).toContain('expandAncestors(revealEntry.node.parent_id ?? null)');
    expect(source).toContain("row.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' })");
    expect(source).toContain('treeEl.scrollTo({ top: Math.max(0, top), behavior: reduce ? \'auto\' : \'smooth\' })');
    expect(source).toContain('selection = selectOnly(revealEntry.node.id);');
    // File-manager mode switches to the folder that owns the new row.
    expect(source).toContain("pendingDirMotion = 'forward';");
    expect(source).toContain('dirHistory = [...dirHistory, currentDir];');
  });

  it('animates breadcrumb items in/out without animating the address bar itself', () => {
    expect(source).toContain('data-crumb-motion="exit"');
    expect(source).toContain("data-crumb-id={`crumb-${id}`}");
    expect(source).toContain('const sepId = `sep-${key}`;');
    expect(source).toContain('data-crumb-id={sepId}');
    expect(source).toContain('data-crumb-sep={sepId}');
    expect(source).toMatch(/data-crumb-motion="exit"[\s\S]*?className="crumb ghost"/);
    expect(source).toContain("opacity: 0, translate: '8px 0'");
    expect(source).toContain("opacity: 1, translate: '0 0'");
    expect(source).toContain("opacity: 0, translate: '6px 0'");
    expect(source).toContain('setLeaving(removed)');
    // ExplorerTree no longer animates the whole path: only the tree slides.
    expect(source).not.toContain(".querySelectorAll<HTMLElement>('.explorer-breadcrumb [data-crumb-id]')");
    expect(source).toContain('treeEl.animate(');
  });

  it('renames in place on double-click, F2 and the context menu without a prompt', () => {
    expect(source).toContain("import InlineRename from '../../components/InlineRename'");
    expect(source).toContain('onDoubleClick={');
    expect(source).toContain('startRename(entry)');
    expect(source).toContain("event.key === 'F2'");
    expect(source).toContain('store.renameNode(id, title)');
    expect(source).toContain('onmutate?.()');
    expect(source).not.toContain('renameEntry(');
  });

  it('creates a new folder immediately and opens its row in the in-place rename input', () => {
    expect(source).toContain('nextFolderTitle(store.tree, parent)');
    expect(source).toContain("store.createNode(parent, 'folder', title)");
    expect(source).toContain('editingId = folder.id');
    expect(source).toContain('selection = selectOnly(folder.id)');
    expect(source).not.toMatch(/newFolderIn[\s\S]*?title:\s*'新建文件夹'[\s\S]*?askPrompt/);
  });

  it('plans drops with the canMove-backed dnd helper', () => {
    expect(source).toContain('planBatchDrop(store.tree, roots');
    expect(source).toContain('onDragStart=');
    expect(source).toMatch(/onDragOver=\{\(e\) => \{\s*onTreeDragOver\(e\)/);
    expect(source).toMatch(/onDrop=\{\(e\) => \{\s*onTreeDrop\(e\)/);
    expect(source).toContain('explorerApi.reorderNode');
    expect(source).toContain('row.animate(');
    expect(source).toContain('guideColumns(visible)');
    expect(source).toContain('transform: dragTransform(entry.node.id)');
    expect(source).toContain('className="drag-badge"');
    expect(source).toContain('function hitTestDrag(');
    expect(source).toContain('updateAutoScroll');
    expect(source).toContain('requestAnimationFrame(() => {');
    expect(source).toContain('setDragImage(dragImage, 0, 0)');
  });

  it('animates a pointer-following drag block without losing the current target', () => {
    expect(source).toContain('let dragPoint = { x: 0, y: 0 }');
    expect(source).toContain('let dragTargetPoint = { x: 0, y: 0 }');
    expect(source).toContain('function stepDragMotion(): void');
    expect(source).toContain('requestAnimationFrame(stepDragMotion)');
    expect(source).toContain("dragOver?.targetId === entry.node.id && localY >= 0 && localY <= slot.height");
    expect(source).toMatch(/onDragLeave=\{\(e\) => \{\s*onTreeDragLeave\(e\)/);
  });

  it('eases a released drag home and respects reduced-motion preferences', () => {
    expect(source).toContain('let dragRelease = new Map<number, { x: number; y: number }>()');
    expect(source).toContain('function beginDragRelease(): void');
    expect(source).toContain('@media (prefers-reduced-motion: reduce)');
    expect(source).toContain('animation: nudge-x 220ms var(--ease-standard)');
  });

  it('keeps Tauri native drag/drop off so HTML5 row dragging works on Windows', () => {
    const main = tauriConfig.app.windows.find((window) => window.label === 'main');
    expect(main?.dragDropEnabled).toBe(false);
  });
});

describe('ExplorerTree selection pruning', () => {
  it('drops selected ids that are no longer visible', () => {
    expect(source).toContain(
      'const selectedVisible = selectedInOrder(visibleIds, selection)',
    );
    expect(source).toContain('selection = pruneSelection(selection, visibleIds)');
    // Batch actions and the menu share the visible-only action set.
    expect(source).toContain('moveIds(selectedVisible)');
    expect(source).toContain('deleteIds(selectedVisible,');
  });
});

describe('ExplorerTree multi-select mode and crumb drop', () => {
  it('adds a multi-select toggle in directory mode and checkboxes on every row', () => {
    expect(source).toContain('className={\'multi-select-toggle\'');
    expect(source).toContain("aria-label={multiSelect ? '退出多选模式' : '进入多选模式'}");
    expect(source).toContain('aria-pressed={multiSelect}');
    expect(source).toContain('{browseMode === \'directory\' && onToggleMultiSelect && (');
    expect(source).toContain('className={\'row-check\' + (chosen ? \' checked\' : \'\')}');
    expect(source).toContain('data-crumb-id={`crumb-${id}`}');
    // Smooth checkbox reveal and the marquee overlay.
    expect(source).toContain('.tree.multi-select .row-check');
    expect(source).toContain('opacity var(--duration-base, 160ms) var(--ease-standard)');
    expect(source).toContain('@media (prefers-reduced-motion: reduce)');
    expect(source).toContain('className="marquee-box"');
  });

  it('wires click, Shift/Ctrl entry, marquee selection and batch menus', () => {
    expect(source).toMatch(/import \{ MARQUEE_THRESHOLD, marqueeSelection, rectBetween, rectsIntersect \} from '\.\/multiSelect';/);
    expect(source).toContain('function toggleMultiSelect()');
    expect(source).toContain('function exitMultiSelect()');
    expect(source).toContain('function startMarquee(event: ReactPointerEvent<HTMLUListElement>): void');
    expect(source).toContain('onPointerDown={startMarquee}');
    expect(source).toContain('const next = marqueeSelection(baseline, hits);');
    expect(source).toContain('const next = marqueeSelection(baseline, hitIds(rect));');
    // Marquee works in directory mode with or without multi-select; a plain
    // blank click exits multi-select and a drag onto rows enters it.
    expect(source).toContain("if (browseMode !== 'directory' || event.button !== 0) return;");
    expect(source).toContain('const baseline = multiSelect ? selection : clearSelection();');
    expect(source).toContain('if (!multiSelect && next.selected.size > 0) {');
    expect(source).toContain('} else if (multiSelect) {');
    expect(source).toContain('selection = multiClickSelection(selection, visibleIds, entry.node.id, mods);');
    expect(source).toContain('host.setMultiSelect(true);');
    expect(source).toContain('selection = enterMultiSelection(');
    expect(source).toContain("if (host.isMultiSelect() && host.getBrowseMode() === 'directory') {");
    expect(source).toContain("if (browseMode === 'directory' && multiSelect) {");
    expect(source).toContain('>全选</button>');
    expect(source).toContain('退出多选</button>');
    expect(source).toContain('getMultiSelect: () => browseMode === \'directory\' && multiSelect,');
    expect(source).toContain("if (multiSelect && event.key === 'Escape') {");
    expect(source).toContain("if (multiSelect && event.key === 'F2') {");
  });

  it('places the batch toolbar as a footer at the bottom of the card', () => {
    expect(source).toMatch(/\.batch-bar\s*\{[^}]*flex:\s*none;[^}]*margin:\s*0 14px 12px;[^}]*border-radius:\s*12px;/);
    expect(source).toContain('flex-wrap: nowrap;');
    expect(source).toMatch(/@container \(max-width: 360px\)\s*\{\s*\.explorer \.batch-bar/);
    expect(source).toMatch(/@container \(max-width: 240px\)\s*\{[\s\S]*?\.explorer \.batch-bar \{[^}]*flex-wrap: wrap;/);
    expect(source).toMatch(/@container \(max-width: 240px\)[\s\S]*?\.explorer \.batch-bar button\.danger \{[^}]*flex-basis: 100%;/);
    // The bar is rendered after the list (footer), inside the explorer card.
    const listIndex = source.indexOf('role="tree"');
    const barIndex = source.indexOf('className="batch-bar"');
    expect(listIndex).toBeGreaterThan(-1);
    expect(barIndex).toBeGreaterThan(listIndex);
  });

  it('drags the multi-selection as a batch and drops rows onto ancestor crumbs', () => {
    expect(source).toContain('const multiSelect = getMultiSelect?.() === true;');
    expect(source).toContain("multiSelect={browseMode === 'directory' && multiSelect}");
    expect(source).toContain('onDropCrumb?: (target: number | null) => void;');
    expect(source).toContain('onDropCrumb(crumb.id);');
    expect(source).toContain("drop-target");
    expect(source).toContain('async function applyCrumbDrop(target: number | null, draggedIds: number[]): Promise<void>');
    expect(source).toContain("const ok = await store.moveNode(id, target);");
    expect(source).toContain('run(applyCrumbDrop(target, dragged));');
    expect(source).toContain('.explorer-breadcrumb button.crumb.drop-target');
  });

  it('reuses the newest blank quick note only in 快速新建', () => {
    expect(source).toContain('export function isBlankNoteBody');
    expect(source).toContain('export async function findReusableQuickNote');
    expect(source).toContain("export const QUICK_NOTE_TITLE = '未命名笔记';");
    expect(source).toContain('findReusableQuickNote');
    expect(source).toContain('export function quickNoteCandidates');
  });
});

describe('ExplorerTree breadcrumb sibling-folder menu contract', () => {
  it('turns middle arrows into rotating buttons that open the sibling-folder menu', () => {
    expect(source).toContain("import { createPortal } from 'react-dom'");
    expect(source).toContain('childFolderCrumbs(store.tree, parent)');
    expect(source).toContain(
      'childFolders?: (parentId: number | null) => ReadonlyArray<{ id: number; title: string }>;',
    );
    expect(source).toContain("className={'crumb-sep crumb-sep-toggle' + (isOpen ? ' open' : '')}");
    expect(source).toContain('aria-haspopup="menu"');
    expect(source).toContain('aria-expanded={isOpen}');
    expect(source).toContain('aria-label={`选择「${parent.title}」下的文件夹`}');
    expect(source).toContain('className="crumb-sibling-menu"');
    expect(source).toContain('role="menuitemradio"');
    expect(source).toContain('aria-checked={selected}');
    expect(source).toContain('crumb-sep ghost-sep');
    expect(source).toContain('data-crumb-sep={sepId}');
    // Clicking the arrow rotates the chevron down smoothly; reduced motion off.
    expect(source).toMatch(
      /\.explorer-breadcrumb button\.crumb-sep svg \{[\s\S]*?transition: transform var\(--duration-base, 160ms\) var\(--ease-standard\);/,
    );
    expect(source).toMatch(
      /\.explorer-breadcrumb button\.crumb-sep\.open svg \{[\s\S]*?transform: rotate\(90deg\);/,
    );
    const reduced = source.slice(source.lastIndexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced).toContain('.crumb-sibling-menu');
    expect(source).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.explorer-breadcrumb button\.crumb-sep,[\s\S]*?\.explorer-breadcrumb button\.crumb-sep svg \{[\s\S]*?transition: none;/,
    );
    // Floating menu uses the shared card tokens.
    expect(source).toMatch(
      /\.crumb-sibling-menu \{[\s\S]*?position: fixed;[\s\S]*?background: var\(--color-surface\);[\s\S]*?box-shadow: var\(--shadow-popover\);/,
    );
    expect(source).toMatch(
      /\.crumb-sibling-option\.selected \{[\s\S]*?background: var\(--color-accent-soft\);/,
    );
  });
});

describe('Explorer presence marker contract', () => {
  it('draws a 75%-opaque coloured frame and a 75%-opaque corner dot', () => {
    expect(source).toMatch(
      /\.row-presence \{[\s\S]*?--presence-color: var\(--color-accent\);[\s\S]*?position: absolute;[\s\S]*?pointer-events: none;/,
    );
    expect(source).toMatch(
      /\.row-presence-frame \{[\s\S]*?border: 2px solid var\(--presence-color\);[\s\S]*?border-radius: 10px;[\s\S]*?opacity: 0\.75;[\s\S]*?pointer-events: none;/,
    );
    expect(source).toMatch(
      /\.row-presence-dot \{[\s\S]*?top: -4px;[\s\S]*?width: 10px;[\s\S]*?height: 10px;[\s\S]*?border-radius: 50%;[\s\S]*?background: var\(--presence-color\);[\s\S]*?opacity: 0\.75;[\s\S]*?pointer-events: auto;/,
    );
    expect(source).toMatch(
      /\.row-presence-dot:hover,\s*\.row-presence-dot:focus-visible,\s*\.row-presence\.open \.row-presence-dot \{\s*opacity: 1;/,
    );
  });

  it('renders the portal card with the exact heading, tokens and motion rules', () => {
    expect(source).toContain('正在查看这个笔记的人：');
    expect(source).toContain('createPortal(');
    expect(source).toContain('role="dialog"');
    expect(source).toContain('aria-haspopup="dialog"');
    expect(source).toContain('aria-expanded={open}');
    expect(source).toMatch(
      /\.row-presence-card \{[\s\S]*?position: fixed;[\s\S]*?z-index: var\(--z-overlay, 100\);[\s\S]*?background: var\(--color-surface\);[\s\S]*?box-shadow: var\(--shadow-popover\);[\s\S]*?animation: row-presence-card-in 180ms cubic-bezier\(0\.16, 1, 0\.3, 1\);/,
    );
    expect(source).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.row-presence-dot \{\s*transition: none;[\s\S]*?\.row-presence-card \{\s*animation: none;/,
    );
    // No hard-coded colours in the presence marker styles.
    const presenceCss = source.slice(source.indexOf('/* Explorer presence markers:'));
    expect(presenceCss).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it('keeps the dot from selecting, opening, renaming or dragging its row', () => {
    expect(source).toContain("closest('.actions, .toggle, input, .row-presence')");
    expect(source).toContain("closest('input')");
    expect(source).toContain("closest('.row-presence')");
    expect(source).toContain('onContextMenu={(event) => {');
    expect(source).toContain('event.stopPropagation();');
    expect(source).toContain('event.preventDefault();');
    expect(source).toContain('draggable={false}');
  });

  it('glides markers from folder rows to revealed rows with the shared motion curve', () => {
    expect(source).toContain('capturePresenceOrigins()');
    expect(source).toContain("data-presence-marker={rowId}");
    expect(source).toContain('pendingPresenceOrigins');
    expect(source).toContain("transform: `translate(${dx}px, ${dy}px)`");
    expect(source).toContain('duration: 220, easing: \'cubic-bezier(0.16, 1, 0.3, 1)\'');
    // Capture happens before directory navigation and folder expansion.
    expect(source).toMatch(/function enterDirectory\(id: number\): void \{\s*capturePresenceOrigins\(\);/);
    expect(source).toMatch(/function toggle\(id: number\): void \{\s*const expanding = collapsed\.has\(id\);\s*if \(expanding\) capturePresenceOrigins\(\);/);
  });
});
