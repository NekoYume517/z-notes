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
const source = ['ExplorerTree.tsx','ExplorerTree.css'].map(name => readFileSync(resolve(here, name), 'utf8')).join('\n');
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

  it('confirms destructive deletes through the dialog, never window.confirm', () => {
    expect(source).not.toContain('window.confirm');
    expect(source).toContain('usePrompt()');
    expect(source).toContain('askConfirm(');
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

describe('ExplorerTree context menu and drag', () => {
  it('mounts the shared ContextMenu and builds items from the selection', () => {
    expect(source).toContain("import ContextMenu from '../../components/ContextMenu'");
    expect(source).toContain('buildMenuItems(menuNodes)');
    expect(source).toContain('openMenu(entry, event)');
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
    expect(source).toContain('deleteIds(selectedVisible)');
  });
});
