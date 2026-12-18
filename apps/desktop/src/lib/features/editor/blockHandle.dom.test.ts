import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorState, NodeSelection, TextSelection } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';

import { editorSchema } from './schema';
import { mergeAdjacentBlockquotes, blockquoteMergePlugin } from './blockquoteMerge';
import {
  blockDragPlugin,
  blockSelectionPlugin,
  blockSelectionTransaction,
  clearBlockDrag,
  clearSelectedBlock,
  selectedBlockPos,
  setBlockDrag,
  setSelectedBlock,
} from './blockHandle';
import BlockHandleMenu, { type BlockMenuAction } from './BlockHandleMenu';

function p(text: string): PMNode {
  return editorSchema.node('paragraph', null, text ? [editorSchema.text(text)] : []);
}

const mounted: Array<{ root: Root; host: HTMLElement }> = [];
afterEach(() => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    entry.root.unmount();
    entry.host.remove();
  }
});

function mountMenu(onaction: (action: BlockMenuAction, pos: number) => void, onclose = () => {}) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const anchor = new DOMRect(100, 100, 22, 24);
  flushSync(() => {
    root.render(
      createElement(BlockHandleMenu, {
        anchor,
        blockPos: 4,
        onaction,
        onclose,
      }),
    );
  });
  mounted.push({ root, host });
  return host;
}

describe('blockSelectionPlugin', () => {
  it('tracks a selected block through set/clear and document mapping', () => {
    const doc = editorSchema.node('doc', null, [p('one'), p('two')]);
    let state = EditorState.create({ schema: editorSchema, doc, plugins: [blockSelectionPlugin] });
    state = state.apply(setSelectedBlock(state.tr, 5));
    expect(selectedBlockPos(state)).toBe(5);

    // Inserting content before the selected block shifts its position.
    const inserted = state.apply(state.tr.insert(0, p('zero')));
    expect(selectedBlockPos(inserted)).toBe(11);

    const cleared = inserted.apply(clearSelectedBlock(inserted.tr));
    expect(selectedBlockPos(cleared)).toBeNull();
  });

  it('clears the selection when the caret moves into a different block', () => {
    const doc = editorSchema.node('doc', null, [p('one'), p('two')]);
    let state = EditorState.create({ schema: editorSchema, doc, plugins: [blockSelectionPlugin] });
    state = state.apply(setSelectedBlock(state.tr, 0));
    const moved = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, 6)),
    );
    expect(selectedBlockPos(moved)).toBeNull();
  });

  it('selects every character of a text block and a node selection for atom blocks', () => {
    const doc = editorSchema.node('doc', null, [
      p('hello'),
      editorSchema.node('hr'),
      editorSchema.node('math_block', { source: 'x^2' }),
    ]);
    const state = EditorState.create({ schema: editorSchema, doc, plugins: [blockSelectionPlugin] });
    const textTr = blockSelectionTransaction(state, 0)!;
    const textState = state.apply(textTr);
    expect(selectedBlockPos(textState)).toBe(0);
    expect(textState.selection.from).toBe(1);
    expect(textState.selection.to).toBe(6);
    expect(textState.selection.empty).toBe(false);

    const hrPos = doc.child(0).nodeSize;
    const hrState = state.apply(blockSelectionTransaction(state, hrPos)!);
    expect(hrState.selection).toBeInstanceOf(NodeSelection);
    expect(hrState.selection.from).toBe(hrPos);
    expect(selectedBlockPos(hrState)).toBe(hrPos);
  });

  it('keeps the block highlight only while the selection still covers the block', () => {
    const doc = editorSchema.node('doc', null, [p('hello')]);
    let state = EditorState.create({ schema: editorSchema, doc, plugins: [blockSelectionPlugin] });
    state = state.apply(blockSelectionTransaction(state, 0)!);
    expect(selectedBlockPos(state)).toBe(0);
    // Typing to replace the selection collapses it inside the block and drops
    // the whole-block highlight.
    const typed = state.apply(state.tr.insertText('x', 1, 6));
    expect(selectedBlockPos(typed)).toBeNull();
  });
});

describe('blockDragPlugin', () => {
  it('lifts the dragged block with a class + live transform decoration', () => {
    const doc = editorSchema.node('doc', null, [p('one'), p('two')]);
    let state = EditorState.create({
      schema: editorSchema,
      doc,
      plugins: [blockDragPlugin],
    });
    type DecoSet = {
      find: () => Array<{ from: number; to: number; type: { attrs: Record<string, string> } }>;
    };
    const decorationsFor = (next: EditorState): DecoSet | null => {
      const render = blockDragPlugin.props.decorations as unknown as (
        this: unknown,
        s: EditorState,
      ) => DecoSet | null;
      return render.call(blockDragPlugin, next);
    };
    state = state.apply(setBlockDrag(state.tr, 5, 40, -45));
    const found = decorationsFor(state)?.find() ?? [];
    expect(found).toHaveLength(1);
    expect(found[0].from).toBe(5);
    expect(found[0].type.attrs.class).toBe('znote-block-dragging');
    expect(found[0].type.attrs.style).toBe('transform: translate(40px, -45px)');

    const cleared = state.apply(clearBlockDrag(state.tr));
    expect(decorationsFor(cleared)).toBeNull();
  });
});

describe('blockquoteMergePlugin', () => {
  it('folds adjacent sibling blockquotes into one', () => {
    const q1 = editorSchema.node('blockquote', null, [p('a')]);
    const q2 = editorSchema.node('blockquote', null, [p('b')]);
    const doc = editorSchema.node('doc', null, [q1, q2, p('c')]);
    const merged = mergeAdjacentBlockquotes(doc);
    expect(merged.childCount).toBe(2);
    expect(merged.firstChild?.type.name).toBe('blockquote');
    expect(merged.firstChild?.childCount).toBe(2);
    expect(merged.firstChild?.textContent).toBe('ab');
  });

  it('appends a merge transaction when an edit leaves adjacent quotes', () => {
    const q = editorSchema.node('blockquote', null, [p('a')]);
    const doc = editorSchema.node('doc', null, [q, p('b')]);
    let state = EditorState.create({ schema: editorSchema, doc, plugins: [blockquoteMergePlugin] });
    // Replace the paragraph after the quote with another blockquote.
    const tr = state.tr.replaceWith(
      5,
      8,
      editorSchema.node('blockquote', null, [p('b')]),
    );
    state = state.apply(tr);
    expect(state.doc.childCount).toBe(1);
    expect(state.doc.firstChild?.type.name).toBe('blockquote');
    expect(state.doc.firstChild?.childCount).toBe(2);
    expect(state.doc.firstChild?.textContent).toBe('ab');
  });
});

describe('BlockHandleMenu', () => {
  it('renders convert + action groups and fires the chosen action', () => {
    const onaction = vi.fn();
    const host = mountMenu(onaction);
    expect(host.querySelectorAll('[data-block-action]').length).toBe(22);
    const labels = Array.from(host.querySelectorAll('.znote-block-menu-label')).map(
      (el) => el.textContent,
    );
    expect(labels.slice(0, 8)).toEqual(['正文', '标题 1', '标题 2', '标题 3', '标题 4', '标题 5', '标题 6', '无序列表']);
    expect(labels).toContain('创建副本');
    expect(labels).toContain('复制块链接');
    expect(labels).toContain('复制嵌入');
    expect(labels).toContain('删除');
    const h2 = host.querySelector<HTMLButtonElement>('[data-block-action="h2"]')!;
    flushSync(() => h2.click());
    expect(onaction).toHaveBeenCalledWith({ kind: 'convert', target: 'h2' }, 4);

    const copyLink = host.querySelector<HTMLButtonElement>('[data-block-action="copy-link"]')!;
    flushSync(() => copyLink.click());
    expect(onaction).toHaveBeenCalledWith({ kind: 'copy-link' }, 4);
    const copyEmbed = host.querySelector<HTMLButtonElement>('[data-block-action="copy-embed"]')!;
    flushSync(() => copyEmbed.click());
    expect(onaction).toHaveBeenCalledWith({ kind: 'copy-embed' }, 4);
  });

  it('moves with arrow keys + Enter and closes on Escape', () => {
    const onaction = vi.fn();
    const onclose = vi.fn();
    const host = mountMenu(onaction, onclose);
    const menu = host.querySelector<HTMLElement>('.znote-block-menu')!;
    flushSync(() => {
      menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    flushSync(() => {
      menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onaction).toHaveBeenCalledWith({ kind: 'convert', target: 'h1' }, 4);
    flushSync(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onclose).toHaveBeenCalled();
  });
});
