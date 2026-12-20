/**
 * Node views for Docmost LaTeX math (`math_inline` / `math_block`).
 *
 * The formula itself is rendered by KaTeX through the shared `paintMath`
 * helper (lazy chunk, official KaTeX error output). Clicking a formula — or
 * selecting it after insertion — opens the floating CodeMirror-based editor
 * from `../mathEditor`, which owns the open-source LaTeX language support,
 * completions, bracket pairing and the live KaTeX preview.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { EditorView, NodeView } from 'prosemirror-view';

import { MATH_OPEN_EVENT } from '../mathEditorOpen';
import {
  closeActiveMathEditor,
  isMathEditorOpen,
  openMathEditor,
} from '../mathEditor';
import { paintMath } from '../mathRender';
import { observeNearViewport } from '../lazyVisibility';
import './Math.css';

type MathKind = 'inline' | 'block';

function createMathNodeView(
  kind: MathKind,
  node: PMNode,
  view: EditorView,
  getPos: () => number | undefined,
): NodeView {
  let current = node;
  let destroyed = false;
  let renderSeq = 0;
  let near = false;

  const displayMode = kind === 'block';
  const dom = document.createElement(displayMode ? 'div' : 'span');
  dom.className = displayMode ? 'znote-math-block' : 'znote-math-inline';
  dom.setAttribute('contenteditable', 'false');
  dom.setAttribute('role', 'button');
  dom.tabIndex = 0;

  const renderHost = document.createElement(displayMode ? 'div' : 'span');
  renderHost.className = 'znote-math-render';
  dom.appendChild(renderHost);

  function renderPlaceholder(source: string): void {
    renderSeq += 1;
    dom.dataset.mathState = 'lazy';
    const placeholder = document.createElement(displayMode ? 'div' : 'span');
    placeholder.className = 'znote-math-placeholder';
    const text = source.trim();
    placeholder.textContent = text ? (text.length > 80 ? `${text.slice(0, 80)}…` : text) : '公式';
    renderHost.replaceChildren(placeholder);
  }

  function renderSource(): void {
    const source = String(current.attrs.source ?? '');
    if (!near) {
      // Offscreen: keep a lightweight source placeholder and never load
      // KaTeX / lay out the formula until the block approaches the viewport.
      renderPlaceholder(source);
      return;
    }
    dom.dataset.mathState = 'ready';
    const seq = ++renderSeq;
    void paintMath(renderHost, source, displayMode, () => !destroyed && seq === renderSeq);
  }

  function sync(next: PMNode): void {
    const source = String(next.attrs.source ?? '');
    dom.dataset.source = source;
    dom.setAttribute('aria-label', `${displayMode ? '公式块' : '行内公式'}：${source || '空'}，点击编辑`);
    dom.title = '点击编辑公式';
    renderSource();
  }

  function openEditor(): void {
    if (destroyed || isMathEditorOpen(dom)) return;
    const source = String(current.attrs.source ?? '');
    openMathEditor({
      kind,
      source,
      anchor: dom,
      onCommit: (value) => {
        if (destroyed) return;
        const pos = getPos();
        if (typeof pos !== 'number') return;
        const previous = String(current.attrs.source ?? '');
        if (value !== previous) {
          view.dispatch(
            view.state.tr.setNodeMarkup(pos, undefined, {
              ...current.attrs,
              source: value,
            }),
          );
        }
      },
      onFocusBack: () => {
        if (!destroyed) view.focus();
      },
    });
  }

  dom.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    openEditor();
  });
  dom.addEventListener(MATH_OPEN_EVENT, openEditor);
  dom.addEventListener('keydown', (event) => {
    const key = (event as KeyboardEvent).key;
    if (key === 'Enter' || key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      openEditor();
    }
  });

  const visibility = observeNearViewport(
    dom,
    () => {
      if (destroyed) return;
      near = true;
      renderSource();
    },
    { rootMargin: '900px 0px' },
  );

  sync(current);

  return {
    dom,
    update(updated: PMNode): boolean {
      if (updated.type !== current.type) return false;
      current = updated;
      sync(updated);
      return true;
    },
    stopEvent(event: Event): boolean {
      if (event.type === 'contextmenu') return false;
      return event.target instanceof Node && dom.contains(event.target);
    },
    ignoreMutation(): boolean {
      return true;
    },
    destroy(): void {
      destroyed = true;
      renderSeq += 1;
      visibility.destroy();
      dom.removeEventListener(MATH_OPEN_EVENT, openEditor);
      // Close the popup only when this (now removed) node owned it; a popup
      // belonging to another formula must stay open.
      if (isMathEditorOpen(dom)) closeActiveMathEditor(false);
    },
  };
}

export function createMathInlineNodeView(
  node: PMNode,
  view: EditorView,
  getPos: () => number | undefined,
): NodeView {
  return createMathNodeView('inline', node, view, getPos);
}

export function createMathBlockNodeView(
  node: PMNode,
  view: EditorView,
  getPos: () => number | undefined,
): NodeView {
  return createMathNodeView('block', node, view, getPos);
}
