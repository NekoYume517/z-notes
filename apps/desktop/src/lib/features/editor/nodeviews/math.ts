/**
 * Node views for Docmost LaTeX math (`math_inline` / `math_block`).
 *
 * Each node renders with KaTeX (loaded lazily through the shared `katexLoader`,
 * so nothing heavy reaches the first-paint bundle). Clicking a formula — or
 * selecting it with the keyboard after insertion — opens a fixed floating
 * editor anchored to the formula with:
 *
 *  - a monospace source textarea;
 *  - a live preview that re-renders on every input (errors stay visible and
 *    recover as soon as the LaTeX is fixed);
 *  - LaTeX command completion / association (including Chinese keywords) and
 *    automatic bracket/brace pairing.
 *
 * Enter commits an inline formula; Ctrl/Cmd+Enter commits a block formula;
 * Escape cancels; clicking outside commits. Only one editor is open at a time.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { EditorView, NodeView } from 'prosemirror-view';

import {
  LATEX_COMPLETIONS,
  applyLatexCompletion,
  filterLatexCompletions,
  latexCompletionQueryAt,
  type LatexCompletionItem,
} from '../latexCompletions';
import {
  applyLatexBackspace,
  applyLatexPairInput,
  insertLatexText,
  type LatexTextState,
} from '../mathEditing';
import { katexLoader } from '../optional/katex';
import { clampContextMenuPosition } from '../contextMenu';
import { MATH_OPEN_EVENT } from '../mathEditorOpen';
import './Math.css';

type MathKind = 'inline' | 'block';

interface ActiveMathEditor {
  owner: HTMLElement;
  focus: () => void;
  close: (commit: boolean, focusEditor?: boolean) => void;
}

let activeMathEditor: ActiveMathEditor | null = null;

function closeActiveEditor(commit: boolean): void {
  const active = activeMathEditor;
  activeMathEditor = null;
  active?.close(commit, false);
}

function edgeClamp(x: number, y: number, w: number, h: number): { left: number; top: number } {
  const viewportWidth = window.innerWidth || 1024;
  const viewportHeight = window.innerHeight || 768;
  return clampContextMenuPosition(x, y, w, h, viewportWidth, viewportHeight, 8);
}

/**
 * Paint `source` into `container` with KaTeX. `current` is checked after the
 * lazy load resolves so a stale async render can never overwrite newer input.
 */
async function paintMath(
  container: HTMLElement,
  source: string,
  displayMode: boolean,
  current: () => boolean,
): Promise<void> {
  if (!current()) return;
  if (source.trim() === '') {
    container.classList.remove('znote-math-error');
    const placeholder = document.createElement('span');
    placeholder.className = 'znote-math-placeholder';
    placeholder.textContent = '输入 LaTeX 公式';
    container.replaceChildren(placeholder);
    return;
  }
  try {
    const katex = await katexLoader.load();
    if (!current()) return;
    const html = katex.renderToString(source, {
      displayMode,
      throwOnError: true,
      output: 'html',
    });
    container.classList.remove('znote-math-error');
    container.innerHTML = html;
  } catch (error) {
    if (!current()) return;
    const message = error instanceof Error ? error.message : String(error);
    container.classList.add('znote-math-error');
    const sourceEl = document.createElement('span');
    sourceEl.className = 'znote-math-error-source';
    sourceEl.textContent = source;
    const messageEl = document.createElement('span');
    messageEl.className = 'znote-math-error-message';
    messageEl.textContent = `公式错误：${message}`;
    container.replaceChildren(sourceEl, messageEl);
  }
}

function createMathNodeView(
  kind: MathKind,
  node: PMNode,
  view: EditorView,
  getPos: () => number | undefined,
): NodeView {
  let current = node;
  let destroyed = false;
  let renderSeq = 0;
  let editor: ActiveMathEditor | null = null;

  const displayMode = kind === 'block';
  const dom = document.createElement(displayMode ? 'div' : 'span');
  dom.className = displayMode ? 'znote-math-block' : 'znote-math-inline';
  dom.setAttribute('contenteditable', 'false');
  dom.setAttribute('role', 'button');
  dom.tabIndex = 0;

  const renderHost = document.createElement(displayMode ? 'div' : 'span');
  renderHost.className = 'znote-math-render';
  dom.appendChild(renderHost);

  function renderSource(): void {
    const source = String(current.attrs.source ?? '');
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
    if (destroyed) return;
    if (activeMathEditor?.owner === dom) {
      activeMathEditor.focus();
      return;
    }
    closeActiveEditor(true);

    const source = String(current.attrs.source ?? '');
    const panel = document.createElement('div');
    panel.className = 'znote-math-editor';
    panel.dataset.kind = kind;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', displayMode ? '编辑公式块' : '编辑行内公式');
    panel.style.visibility = 'hidden';

    const header = document.createElement('div');
    header.className = 'znote-math-editor-header';
    const title = document.createElement('span');
    title.className = 'znote-math-editor-title';
    title.textContent = displayMode ? '公式块' : '行内公式';
    const hint = document.createElement('span');
    hint.className = 'znote-math-editor-kind';
    hint.textContent = 'LaTeX';
    header.append(title, hint);

    const input = document.createElement('textarea');
    input.className = 'znote-math-editor-input';
    input.rows = displayMode ? 4 : 1;
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.setAttribute('aria-label', 'LaTeX 公式源码');
    input.placeholder = '输入 LaTeX，例如 \\frac{a}{b}';
    input.value = source;

    const preview = document.createElement('div');
    preview.className = 'znote-math-editor-preview';
    preview.dataset.kind = kind;
    preview.setAttribute('aria-live', 'polite');

    const footer = document.createElement('div');
    footer.className = 'znote-math-editor-footer';
    footer.textContent = displayMode
      ? '↑↓ 联想 · Enter 换行 · Ctrl+Enter 保存 · Esc 取消'
      : '↑↓ 联想 · Enter 保存 · Shift+Enter 换行 · Esc 取消';

    panel.append(header, input, preview, footer);
    document.body.appendChild(panel);

    let completionEl: HTMLDivElement | null = null;
    let completionItems: readonly LatexCompletionItem[] = [];
    let completionActive = 0;
    let suppressCompletion = false;
    let previewSeq = 0;
    let closed = false;

    function state(): LatexTextState {
      const value = input.value;
      const start = input.selectionStart ?? value.length;
      const end = input.selectionEnd ?? start;
      return { value, start, end };
    }

    function setState(next: LatexTextState): void {
      input.value = next.value;
      input.setSelectionRange(next.start, next.end);
      updatePreview();
      if (!suppressCompletion) refreshCompletion();
    }

    function updatePreview(): void {
      const seq = ++previewSeq;
      void paintMath(preview, input.value, displayMode, () => !closed && seq === previewSeq);
    }

    function hideCompletion(): void {
      completionItems = [];
      completionActive = 0;
      completionEl?.remove();
      completionEl = null;
    }

    function placeCompletion(): void {
      if (!completionEl) return;
      const rect = input.getBoundingClientRect();
      const width = completionEl.offsetWidth || 320;
      const height = completionEl.offsetHeight || 220;
      const viewportWidth = window.innerWidth || 1024;
      const viewportHeight = window.innerHeight || 768;
      let top = rect.bottom + 4;
      if (top + height > viewportHeight - 8) {
        top = Math.max(8, rect.top - height - 4);
      }
      const pos = edgeClamp(rect.left, top, width, height);
      completionEl.style.left = `${Math.round(pos.left)}px`;
      completionEl.style.top = `${Math.round(pos.top)}px`;
      completionEl.style.width = `${Math.min(320, Math.max(160, viewportWidth - 16))}px`;
    }

    function renderCompletion(): void {
      if (completionItems.length === 0) {
        hideCompletion();
        return;
      }
      if (!completionEl) {
        completionEl = document.createElement('div');
        completionEl.className = 'znote-math-completions';
        completionEl.setAttribute('role', 'listbox');
        completionEl.setAttribute('aria-label', 'LaTeX 命令补全');
        document.body.appendChild(completionEl);
      }
      completionEl.replaceChildren();
      completionItems.forEach((entry, index) => {
        const option = document.createElement('button');
        option.type = 'button';
        option.className = 'znote-math-completion' + (index === completionActive ? ' active' : '');
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', String(index === completionActive));
        option.dataset.latex = entry.label;
        const label = document.createElement('span');
        label.className = 'znote-math-completion-label';
        label.textContent = entry.label;
        const detail = document.createElement('span');
        detail.className = 'znote-math-completion-detail';
        detail.textContent = entry.detail;
        option.append(label, detail);
        option.addEventListener('mousedown', (event) => event.preventDefault());
        option.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          acceptCompletion(index);
        });
        completionEl!.appendChild(option);
      });
      const active = completionEl.querySelector<HTMLElement>('.active');
      active?.scrollIntoView?.({ block: 'nearest' });
      placeCompletion();
    }

    function refreshCompletion(): void {
      if (closed) return;
      const { value, start } = state();
      const query = latexCompletionQueryAt(value, start);
      if (!query) {
        hideCompletion();
        return;
      }
      const items = filterLatexCompletions(query.query, 12);
      if (items.length === 0) {
        hideCompletion();
        return;
      }
      completionItems = items;
      completionActive = 0;
      renderCompletion();
    }

    function acceptCompletion(index: number): void {
      const entry = completionItems[index];
      if (!entry) return;
      const { value, start } = state();
      const next = applyLatexCompletion(value, start, entry);
      if (!next) return;
      suppressCompletion = true;
      hideCompletion();
      setState(next);
      input.focus();
    }

    function moveCompletion(delta: 1 | -1): void {
      if (completionItems.length === 0) return;
      completionActive =
        (completionActive + delta + completionItems.length) % completionItems.length;
      renderCompletion();
    }

    function placePanel(): void {
      const rect = dom.getBoundingClientRect();
      const width = panel.offsetWidth || 380;
      const height = panel.offsetHeight || 220;
      const viewportWidth = window.innerWidth || 1024;
      const viewportHeight = window.innerHeight || 768;
      let left = rect.left;
      let top = rect.bottom + 8;
      if (top + height > viewportHeight - 8) {
        const above = rect.top - height - 8;
        top = above >= 8 ? above : Math.max(8, viewportHeight - height - 8);
      }
      if (left + width > viewportWidth - 8) left = viewportWidth - width - 8;
      const pos = edgeClamp(left, top, width, height);
      panel.style.left = `${Math.round(pos.left)}px`;
      panel.style.top = `${Math.round(pos.top)}px`;
      panel.style.width = `${Math.min(420, Math.max(220, viewportWidth - 16))}px`;
      panel.style.visibility = 'visible';
      placeCompletion();
    }

    function closeEditor(commit: boolean, focusEditor = false): void {
      if (closed) return;
      closed = true;
      cleanup();
      const value = input.value.trim();
      if (commit && !destroyed) {
        const pos = getPos();
        if (typeof pos === 'number') {
          const previous = String(current.attrs.source ?? '');
          if (value !== previous) {
            view.dispatch(
              view.state.tr.setNodeMarkup(pos, undefined, {
                ...current.attrs,
                source: value,
              }),
            );
          }
        }
      }
      if (focusEditor && !destroyed) view.focus();
    }

    function onDocumentPointerDown(event: PointerEvent): void {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panel.contains(target) || completionEl?.contains(target) || dom.contains(target)) {
        return;
      }
      closeEditor(true, false);
    }

    function onScroll(event: Event): void {
      const target = event.target;
      if (target instanceof Node && (panel.contains(target) || completionEl?.contains(target))) {
        return;
      }
      if (!closed) {
        placePanel();
      }
    }

    const onResize = (): void => {
      if (!closed) placePanel();
    };

    function cleanup(): void {
      document.removeEventListener('pointerdown', onDocumentPointerDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      hideCompletion();
      panel.remove();
      if (activeMathEditor === editor) activeMathEditor = null;
      editor = null;
    }

    input.addEventListener('input', () => {
      suppressCompletion = false;
      updatePreview();
      refreshCompletion();
    });

    input.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.isComposing || event.keyCode === 229) return;
      const open = completionItems.length > 0 && completionEl !== null;
      if (open) {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          if (event.ctrlKey || event.metaKey || event.altKey) return;
          event.preventDefault();
          moveCompletion(event.key === 'ArrowDown' ? 1 : -1);
          return;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          if (event.ctrlKey || event.metaKey || event.altKey) return;
          event.preventDefault();
          acceptCompletion(completionActive);
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          hideCompletion();
          return;
        }
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        closeEditor(false, true);
        return;
      }
      if (event.key === 'Enter') {
        if (kind === 'inline' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault();
          closeEditor(true, true);
          return;
        }
        if (kind === 'block' && (event.ctrlKey || event.metaKey) && !event.shiftKey) {
          event.preventDefault();
          closeEditor(true, true);
          return;
        }
        return;
      }
      if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        setState(insertLatexText(state(), '  '));
        return;
      }
      if (
        event.key === 'Backspace' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey
      ) {
        const next = applyLatexBackspace(state());
        if (next) {
          event.preventDefault();
          setState(next);
        }
        return;
      }
      if (
        event.key.length === 1 &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.isComposing
      ) {
        const next = applyLatexPairInput(state(), event.key);
        if (next) {
          event.preventDefault();
          setState(next);
        }
      }
    });

    editor = {
      owner: dom,
      focus: () => {
        input.focus();
        const end = input.value.length;
        input.setSelectionRange(end, end);
      },
      close: closeEditor,
    };
    activeMathEditor = editor;

    document.addEventListener('pointerdown', onDocumentPointerDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);

    placePanel();
    input.focus();
    const end = input.value.length;
    input.setSelectionRange(end, end);
    updatePreview();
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

  sync(current);
  const initial = current;
  void initial;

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
      dom.removeEventListener(MATH_OPEN_EVENT, openEditor);
      if (editor) {
        const currentEditor = editor;
        editor = null;
        if (activeMathEditor === currentEditor) activeMathEditor = null;
        currentEditor.close(false, false);
      }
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

/** Exposed for tests: the built-in completion count. */
export const LATEX_COMPLETION_COUNT = LATEX_COMPLETIONS.length;
