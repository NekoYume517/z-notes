/**
 * Floating LaTeX formula editor (one editor open at a time).
 *
 * The source field is a CodeMirror 6 editor configured with the open-source
 * `codemirror-lang-latex` language package and CodeMirror's official
 * `@codemirror/autocomplete` (`closeBrackets` for bracket pairing/skipping and
 * `autocompletion` for the completion popup). Rendering the live preview is
 * delegated to KaTeX through the shared `paintMath` helper.
 *
 * Product behaviour kept from the original popup:
 *  - fixed card anchored under (or above) the formula, clamped to the viewport;
 *  - live preview on every change;
 *  - Enter commits inline formulas, Ctrl/Cmd+Enter commits block formulas,
 *    Escape cancels (first Escape closes an open completion list), clicking
 *    outside commits;
 *  - `aria-label`/footer copy and the design-token look stay the same.
 */
import { EditorState, Prec } from '@codemirror/state';
import { EditorView, drawSelection, keymap } from '@codemirror/view';
import {
  acceptCompletion,
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionStatus,
} from '@codemirror/autocomplete';
import {
  defaultKeymap,
  history,
  historyKeymap,
  insertNewlineAndIndent,
} from '@codemirror/commands';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { latex } from 'codemirror-lang-latex';

import { clampContextMenuPosition } from './contextMenu';
import { readCspNonce } from './cspNonce';
import { mathCompletionSource } from './mathCompletion';
import { paintMath } from './mathRender';

export type MathKind = 'inline' | 'block';

export interface MathEditorOptions {
  kind: MathKind;
  source: string;
  /** Formula node in the document; the popup anchors to its rect. */
  anchor: HTMLElement;
  /** Called with the trimmed source when the edit is committed. */
  onCommit: (source: string) => void;
  /** Called when a user action (commit/cancel) should return focus to the editor. */
  onFocusBack: () => void;
}

export interface MathEditorHandle {
  readonly owner: HTMLElement;
  focus(): void;
  close(commit: boolean, focusEditor?: boolean): void;
}

interface ActiveMathEditor {
  owner: HTMLElement;
  focus: () => void;
  close: (commit: boolean, focusEditor?: boolean) => void;
}

let activeMathEditor: ActiveMathEditor | null = null;

/** Close whichever formula editor is open (used when opening another one). */
export function closeActiveMathEditor(commit = true): void {
  const active = activeMathEditor;
  activeMathEditor = null;
  active?.close(commit, false);
}

/** True when the popup owned by `owner` is currently open. */
export function isMathEditorOpen(owner?: HTMLElement): boolean {
  if (!activeMathEditor) return false;
  return owner ? activeMathEditor.owner === owner : true;
}

const mathHighlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--code-syntax-keyword)' },
  { tag: [tags.typeName, tags.className, tags.tagName], color: 'var(--code-syntax-type)' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--code-syntax-string)' },
  { tag: tags.number, color: 'var(--code-syntax-number)' },
  { tag: [tags.comment, tags.quote], color: 'var(--code-syntax-comment)', fontStyle: 'italic' },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
    color: 'var(--code-syntax-function)',
  },
  { tag: tags.variableName, color: 'var(--code-syntax-variable)' },
  { tag: tags.operator, color: 'var(--code-syntax-operator)' },
  { tag: tags.punctuation, color: 'var(--code-syntax-punctuation)' },
  { tag: tags.bracket, color: 'var(--code-syntax-punctuation)' },
  { tag: tags.atom, color: 'var(--code-syntax-builtin)' },
  { tag: tags.attributeName, color: 'var(--code-syntax-attr)' },
  { tag: tags.meta, color: 'var(--code-syntax-meta)' },
]);

const mathEditorTheme = EditorView.theme({
  '&': {
    backgroundColor: 'transparent',
    color: 'var(--color-text)',
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--text-sm)',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: 'inherit',
    lineHeight: 'var(--line-normal)',
    overflow: 'auto',
  },
  '.cm-content': {
    padding: 'var(--space-2)',
    minHeight: '20px',
    caretColor: 'var(--color-accent)',
  },
  '.cm-line': { padding: '0' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--color-accent)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--color-selection)',
  },
});

function edgeClamp(
  x: number,
  y: number,
  w: number,
  h: number,
): { left: number; top: number } {
  const viewportWidth = window.innerWidth || 1024;
  const viewportHeight = window.innerHeight || 768;
  return clampContextMenuPosition(x, y, w, h, viewportWidth, viewportHeight, 8);
}

/** Open the floating formula editor. Commits and closes any previous one. */
export function openMathEditor(options: MathEditorOptions): MathEditorHandle {
  closeActiveMathEditor(true);

  const { kind, anchor } = options;
  const displayMode = kind === 'block';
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

  const inputHost = document.createElement('div');
  inputHost.className = 'znote-math-editor-input';
  inputHost.setAttribute('aria-label', 'LaTeX 公式源码');

  const preview = document.createElement('div');
  preview.className = 'znote-math-editor-preview';
  preview.dataset.kind = kind;
  preview.setAttribute('aria-live', 'polite');

  const footer = document.createElement('div');
  footer.className = 'znote-math-editor-footer';
  footer.textContent = displayMode
    ? '↑↓ 联想 · Enter 换行 · Ctrl+Enter 保存 · Esc 取消'
    : '↑↓ 联想 · Enter 保存 · Shift+Enter 换行 · Esc 取消';

  panel.append(header, inputHost, preview, footer);
  document.body.appendChild(panel);

  let closed = false;
  let previewSeq = 0;

  const updatePreview = (): void => {
    const seq = ++previewSeq;
    void paintMath(preview, view.state.doc.toString(), displayMode, () => !closed && seq === previewSeq);
  };

  const placePanel = (): void => {
    if (closed) return;
    const rect = anchor.getBoundingClientRect();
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
  };

  const handle: MathEditorHandle = {
    owner: anchor,
    focus: () => {
      view.focus();
    },
    close: (commit: boolean, focusEditor = false) => {
      if (closed) return;
      closed = true;
      cleanup();
      if (commit) options.onCommit(view.state.doc.toString().trim());
      if (focusEditor) options.onFocusBack();
    },
  };

  /** Key bindings that run before the default keymap (completion keys are highest). */
  const formulaKeymap = Prec.high(
    keymap.of([
      {
        key: 'Mod-Enter',
        run: () => {
          if (view.composing) return false;
          handle.close(true, true);
          return true;
        },
      },
      {
        key: 'Enter',
        run: () => {
          if (view.composing) return false;
          if (kind !== 'inline') return false;
          handle.close(true, true);
          return true;
        },
      },
      {
        key: 'Shift-Enter',
        run: (target) => {
          if (target.composing) return false;
          if (kind !== 'inline') return false;
          return insertNewlineAndIndent(target);
        },
      },
      {
        key: 'Escape',
        run: () => {
          if (view.composing) return false;
          handle.close(false, true);
          return true;
        },
      },
      {
        key: 'Tab',
        run: (target) => {
          if (target.composing) return false;
          if (acceptCompletion(target)) return true;
          if (completionStatus(target.state) !== null) return true;
          target.dispatch(target.state.replaceSelection('  '));
          return true;
        },
      },
    ]),
  );

  const state = EditorState.create({
    doc: options.source,
    extensions: [
      EditorView.cspNonce.of(readCspNonce()),
      EditorView.lineWrapping,
      drawSelection(),
      history(),
      // Official CodeMirror bracket pairing/skipping/deletion.
      closeBrackets(),
      keymap.of([...closeBracketsKeymap]),
      keymap.of([...historyKeymap]),
      keymap.of([...defaultKeymap]),
      formulaKeymap,
      // Open-source LaTeX grammar + syntax highlighting (Lezer).
      latex({
        autoCloseTags: true,
        enableLinting: false,
        enableTooltips: false,
        enableAutocomplete: false,
        autoCloseBrackets: false,
      }),
      syntaxHighlighting(mathHighlightStyle),
      mathEditorTheme,
      autocompletion({
        override: [mathCompletionSource()],
        activateOnTyping: true,
        defaultKeymap: true,
        icons: false,
        tooltipClass: () => 'znote-math-completions',
      }),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged || closed) return;
        updatePreview();
        placePanel();
      }),
    ],
  });

  const view = new EditorView({ state, parent: inputHost });
  view.dispatch({ selection: { anchor: view.state.doc.length } });

  const onDocumentPointerDown = (event: PointerEvent): void => {
    const target = event.target;
    if (!(target instanceof Node)) return;
    if (panel.contains(target) || anchor.contains(target)) return;
    handle.close(true, false);
  };
  const onScroll = (event: Event): void => {
    const target = event.target;
    if (target instanceof Node && panel.contains(target)) return;
    placePanel();
  };
  const onResize = (): void => {
    placePanel();
  };
  const stopKeydown = (event: KeyboardEvent): void => {
    event.stopPropagation();
  };

  function cleanup(): void {
    document.removeEventListener('pointerdown', onDocumentPointerDown, true);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', onResize);
    panel.removeEventListener('keydown', stopKeydown);
    previewSeq += 1;
    view.destroy();
    panel.remove();
    if (activeMathEditor === active) activeMathEditor = null;
  }

  document.addEventListener('pointerdown', onDocumentPointerDown, true);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', onResize);
  panel.addEventListener('keydown', stopKeydown);

  const active: ActiveMathEditor = {
    owner: anchor,
    focus: () => {
      view.focus();
    },
    close: (commit, focusEditor) => handle.close(commit, focusEditor),
  };
  activeMathEditor = active;

  placePanel();
  view.focus();
  updatePreview();

  return handle;
}
