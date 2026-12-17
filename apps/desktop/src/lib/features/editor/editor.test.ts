/**
 * N13 editor core — pure-logic tests.
 *
 * These exercise the schema and every command through `prosemirror-state`
 * directly (no DOM, no mounted EditorView), plus the keymap contract and the
 * lazy-load boundary (the editor must not be statically imported by the
 * first-paint entry points).
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection, type Command, type Transaction } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';

import { createEmptyDoc, editorSchema } from './schema';
import { REQUIRED_KEYMAP_KEYS, buildKeymap } from './commands/keymap';
import { toggleBold } from './commands/marks';
import { insertHr, insertTable, setHeading } from './commands/block';
import { toggleBulletList, toggleOrderedList, toggleTaskList } from './commands/lists';
import { toggleTaskChecked } from './commands/task';
import { nodeViews } from './nodeviews';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

/** Run a command with a capturing dispatch, returning whether it applied. */
function capture(
  command: Command,
  state: EditorState,
): { ok: boolean; tr: Transaction | undefined } {
  let tr: Transaction | undefined;
  const ok = command(state, (transaction) => {
    tr = transaction;
  });
  return { ok, tr };
}

/** A doc of one paragraph "hello" with "hello" selected (positions 1..6). */
function textState(): EditorState {
  const doc = editorSchema.node('doc', null, [
    editorSchema.node('paragraph', null, [editorSchema.text('hello')]),
  ]);
  const base = EditorState.create({ schema: editorSchema, doc });
  return base.apply(base.tr.setSelection(TextSelection.create(base.doc, 1, 6)));
}

/** A doc of one unchecked task item ("todo") with the cursor inside its text. */
function taskState(): EditorState {
  const doc = editorSchema.node('doc', null, [
    editorSchema.node('task_list', null, [
      editorSchema.node('task_item', { checked: false }, [
        editorSchema.node('paragraph', null, [editorSchema.text('todo')]),
      ]),
    ]),
  ]);
  const base = EditorState.create({ schema: editorSchema, doc });
  let target = 1;
  base.doc.descendants((node, pos) => {
    if (node.isText) {
      target = pos;
      return false;
    }
    return true;
  });
  return base.apply(base.tr.setSelection(TextSelection.create(base.doc, target)));
}

/** A state with the cursor inside the first text node of `doc`. */
function stateWithCursor(doc: PMNode): EditorState {
  let target: number | null = null;
  doc.descendants((node, pos) => {
    if (target === null && node.isText) target = pos;
    return target === null;
  });
  const base = EditorState.create({ schema: editorSchema, doc });
  return base.apply(base.tr.setSelection(TextSelection.create(base.doc, target ?? 1)));
}

function findFirst(root: PMNode, name: string): PMNode | null {
  let found: PMNode | null = null;
  root.descendants((node) => {
    if (found === null && node.type === editorSchema.nodes[name]) found = node;
    return found === null;
  });
  return found;
}

/* -------------------------------------------------------------------------- */
/* Schema                                                                      */
/* -------------------------------------------------------------------------- */

describe('editor schema', () => {
  const requiredNodes = [
    'heading',
    'paragraph',
    'bullet_list',
    'ordered_list',
    'task_list',
    'blockquote',
    'code_block',
    'table',
    'hr',
    'image',
    'attachment',
  ];

  it('defines every required block/node type', () => {
    for (const name of requiredNodes) {
      expect(editorSchema.nodes[name], `missing node: ${name}`).toBeDefined();
    }
  });

  it('defines every required mark', () => {
    for (const name of ['strong', 'em', 'strike', 'code', 'link']) {
      expect(editorSchema.marks[name], `missing mark: ${name}`).toBeDefined();
    }
  });

  it('supports table rows with header and body cells', () => {
    expect(editorSchema.nodes.table_row).toBeDefined();
    expect(editorSchema.nodes.table_header).toBeDefined();
    expect(editorSchema.nodes.table_cell).toBeDefined();
    expect(editorSchema.nodes.task_item).toBeDefined();
  });

  it('builds a valid empty document (one paragraph)', () => {
    const doc = createEmptyDoc();
    expect(doc.type).toBe(editorSchema.nodes.doc);
    expect(doc.childCount).toBe(1);
    expect(doc.firstChild?.type).toBe(editorSchema.nodes.paragraph);
    expect(() => doc.check()).not.toThrow();
  });

  it('provides toDOM for renderable nodes and marks', () => {
    expect(typeof editorSchema.nodes.heading.spec.toDOM).toBe('function');
    expect(typeof editorSchema.nodes.table.spec.toDOM).toBe('function');
    expect(typeof editorSchema.nodes.attachment.spec.toDOM).toBe('function');
    expect(typeof editorSchema.marks.link.spec.toDOM).toBe('function');
  });
});

/* -------------------------------------------------------------------------- */
/* Commands build valid transactions                                           */
/* -------------------------------------------------------------------------- */

describe('commands construct transactions', () => {
  it('setHeading turns the current paragraph into a heading', () => {
    const { ok, tr } = capture(setHeading(editorSchema, 2), textState());
    expect(ok).toBe(true);
    expect(tr?.docChanged).toBe(true);
    const heading = findFirst(tr!.doc, 'heading');
    expect(heading).not.toBeNull();
    expect(Number(heading!.attrs.level)).toBe(2);
    expect(() => tr!.doc.check()).not.toThrow();
  });

  it('setHeading toggles the same heading level back to a paragraph', () => {
    const doc = editorSchema.node('doc', null, [
      editorSchema.node('heading', { level: 2 }, [editorSchema.text('hello')]),
    ]);
    const state = EditorState.create({ schema: editorSchema, doc });
    const { ok, tr } = capture(setHeading(editorSchema, 2), state);
    expect(ok).toBe(true);
    expect(tr?.docChanged).toBe(true);
    expect(findFirst(tr!.doc, 'heading')).toBeNull();
    expect(findFirst(tr!.doc, 'paragraph')).not.toBeNull();
    // A different level still switches the heading level.
    const other = capture(setHeading(editorSchema, 3), state);
    expect(Number(findFirst(other.tr!.doc, 'heading')!.attrs.level)).toBe(3);
  });

  it('toggleBold adds a strong mark across the selection', () => {
    const { ok, tr } = capture(toggleBold(editorSchema), textState());
    expect(ok).toBe(true);
    expect(tr?.docChanged).toBe(true);
    let marked = false;
    tr!.doc.firstChild!.forEach((child) => {
      if (child.isText && editorSchema.marks.strong.isInSet(child.marks)) marked = true;
    });
    expect(marked).toBe(true);
    expect(() => tr!.doc.check()).not.toThrow();
  });

  it('toggleBulletList wraps the block in a bullet list', () => {
    const { ok, tr } = capture(toggleBulletList(editorSchema), textState());
    expect(ok).toBe(true);
    expect(findFirst(tr!.doc, 'bullet_list')).not.toBeNull();
    expect(() => tr!.doc.check()).not.toThrow();
  });

  it('toggleBulletList lifts the same list back to a paragraph', () => {
    const wrapped = capture(toggleBulletList(editorSchema), textState());
    const inner = stateWithCursor(wrapped.tr!.doc);
    const lifted = capture(toggleBulletList(editorSchema), inner);
    expect(lifted.ok).toBe(true);
    expect(findFirst(lifted.tr!.doc, 'bullet_list')).toBeNull();
    expect(findFirst(lifted.tr!.doc, 'paragraph')).not.toBeNull();
    expect(lifted.tr!.doc.textContent).toBe('hello');
    expect(() => lifted.tr!.doc.check()).not.toThrow();
  });

  it('toggleOrderedList wraps and lifts back to a paragraph', () => {
    const wrapped = capture(toggleOrderedList(editorSchema), textState());
    expect(wrapped.ok).toBe(true);
    expect(findFirst(wrapped.tr!.doc, 'ordered_list')).not.toBeNull();
    const lifted = capture(toggleOrderedList(editorSchema), stateWithCursor(wrapped.tr!.doc));
    expect(lifted.ok).toBe(true);
    expect(findFirst(lifted.tr!.doc, 'ordered_list')).toBeNull();
    expect(findFirst(lifted.tr!.doc, 'paragraph')).not.toBeNull();
    expect(() => lifted.tr!.doc.check()).not.toThrow();
  });

  it('toggleTaskList lifts a task list back to plain paragraphs', () => {
    const lifted = capture(toggleTaskList(editorSchema), taskState());
    expect(lifted.ok).toBe(true);
    expect(findFirst(lifted.tr!.doc, 'task_list')).toBeNull();
    expect(findFirst(lifted.tr!.doc, 'task_item')).toBeNull();
    expect(findFirst(lifted.tr!.doc, 'paragraph')).not.toBeNull();
    expect(lifted.tr!.doc.textContent).toBe('todo');
    expect(() => lifted.tr!.doc.check()).not.toThrow();
  });

  it('toggleTaskList wraps the block in a task list with an unchecked item', () => {
    const { ok, tr } = capture(toggleTaskList(editorSchema), textState());
    expect(ok).toBe(true);
    expect(findFirst(tr!.doc, 'task_list')).not.toBeNull();
    const item = findFirst(tr!.doc, 'task_item');
    expect(item).not.toBeNull();
    expect(item!.attrs.checked).toBe(false);
    expect(() => tr!.doc.check()).not.toThrow();
  });

  it('toggleTaskChecked flips the enclosing task item to checked', () => {
    const { ok, tr } = capture(toggleTaskChecked(editorSchema), taskState());
    expect(ok).toBe(true);
    expect(tr?.docChanged).toBe(true);
    const item = tr!.doc.firstChild!.firstChild!;
    expect(item.type).toBe(editorSchema.nodes.task_item);
    expect(item.attrs.checked).toBe(true);
    expect(() => tr!.doc.check()).not.toThrow();
  });

  it('insertHr inserts a horizontal rule', () => {
    const { ok, tr } = capture(insertHr(editorSchema), textState());
    expect(ok).toBe(true);
    expect(findFirst(tr!.doc, 'hr')).not.toBeNull();
    expect(() => tr!.doc.check()).not.toThrow();
  });

  it('insertTable inserts a 3x3 table whose first row is a header', () => {
    const { ok, tr } = capture(insertTable(editorSchema), textState());
    expect(ok).toBe(true);
    const table = findFirst(tr!.doc, 'table');
    expect(table).not.toBeNull();
    expect(table!.childCount).toBe(3);
    const headerRow = table!.child(0);
    expect(headerRow.childCount).toBe(3);
    expect(headerRow.child(0).type).toBe(editorSchema.nodes.table_header);
    expect(() => tr!.doc.check()).not.toThrow();
  });
});

/* -------------------------------------------------------------------------- */
/* Keymap contract                                                             */
/* -------------------------------------------------------------------------- */

describe('keymap', () => {
  const map = buildKeymap(editorSchema);

  it('exposes Ctrl/Cmd+B, I, U, K', () => {
    for (const key of ['Mod-b', 'Mod-i', 'Mod-u', 'Mod-k']) {
      expect(map[key], `missing key: ${key}`).toBeTypeOf('function');
    }
  });

  it('exposes Ctrl/Cmd+Shift+1..6 for headings', () => {
    for (let level = 1; level <= 6; level += 1) {
      expect(map[`Mod-Shift-${level}`], `missing key: Mod-Shift-${level}`).toBeTypeOf('function');
    }
  });

  it('exposes Ctrl/Cmd+Shift+7/8/9 for ordered/bullet/task lists', () => {
    for (const level of [7, 8, 9]) {
      expect(map[`Mod-Shift-${level}`], `missing key: Mod-Shift-${level}`).toBeTypeOf('function');
    }
  });

  it('satisfies every required shortcut in REQUIRED_KEYMAP_KEYS', () => {
    for (const key of REQUIRED_KEYMAP_KEYS) {
      expect(map[key], `missing key: ${key}`).toBeTypeOf('function');
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Node views + lazy-load boundary                                             */
/* -------------------------------------------------------------------------- */

describe('node views', () => {
  it('registers the task item and attachment views', () => {
    expect(nodeViews.task_item).toBeTypeOf('function');
    expect(nodeViews.attachment).toBeTypeOf('function');
  });

  it('registers the syntax-highlighted code block view', () => {
    expect(nodeViews.code_block).toBeTypeOf('function');
  });
});

describe('lazy-load boundary', () => {
  const here = dirname(fileURLToPath(import.meta.url));

  it('main.ts does not statically import the editor', () => {
    const source = readFileSync(resolve(here, '../../../main.ts'), 'utf8');
    expect(source).not.toMatch(/Editor\.svelte/);
    expect(source).not.toMatch(/features\/editor\/Editor/);
  });

  it('index.html does not reference the editor module', () => {
    const html = readFileSync(resolve(here, '../../../../index.html'), 'utf8');
    expect(html).not.toMatch(/features\/editor/);
  });
});
