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
const source = readFileSync(resolve(here, 'ExplorerTree.svelte'), 'utf8');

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

describe('ExplorerTree batch operations', () => {
  it('exposes a batch toolbar for a multi-row selection', () => {
    expect(source).toContain('selectionCount(selection) >= 2');
    expect(source).toContain('role="toolbar"');
    expect(source).toContain('tagIds(');
    expect(source).toContain('dropNestedIds(');
  });

  it('confirms destructive deletes through the dialog, never window.confirm', () => {
    expect(source).not.toContain('window.confirm');
    expect(source).toContain('buildConfirmConfig');
    expect(source).toContain('askConfirm(');
  });
});

describe('ExplorerTree context menu and drag', () => {
  it('mounts the shared ContextMenu and builds items from the selection', () => {
    expect(source).toContain("import ContextMenu from '../../components/ContextMenu.svelte'");
    expect(source).toContain('buildMenuItems(menuNodes)');
    expect(source).toContain('openMenu(entry, event)');
  });

  it('plans drops with the canMove-backed dnd helper', () => {
    expect(source).toContain('planDrop(store.tree, ids[0]');
    expect(source).toContain('ondragstart');
    expect(source).toContain('ondragover');
    expect(source).toContain('ondrop');
    expect(source).toContain('explorerApi.reorderNode');
  });
});

describe('ExplorerTree selection pruning', () => {
  it('drops selected ids that are no longer visible', () => {
    expect(source).toContain(
      'const selectedVisible = $derived(selectedInOrder(visibleIds, selection))',
    );
    expect(source).toContain('selection = pruneSelection(selection, visibleIds)');
    // Batch actions and the menu share the visible-only action set.
    expect(source).toContain('moveIds(selectedVisible)');
    expect(source).toContain('deleteIds(selectedVisible)');
  });
});
