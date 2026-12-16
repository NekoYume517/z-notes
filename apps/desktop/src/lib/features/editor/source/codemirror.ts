/**
 * CodeMirror 6 runtime for the Markdown source view (node N15 rework).
 *
 * The project's tech selection makes CodeMirror 6 the source-mode engine
 * (`docs/TECH-SELECTION.md` §1 and §2.2, `docs/MILESTONES.md` M1 item 6). This
 * module is the only place that imports `@codemirror/*`, so the package stays in
 * its own lazily loaded chunk: `./lazy` resolves this module with `import()`
 * the first time the source view opens, and nothing in the first-paint bundle
 * can reach it.
 *
 * The handle below keeps the framework and the dependency at arm's length from
 * the Svelte component: it owns the `EditorView`, and the component only calls
 * `setDoc` / `setReadOnly` / `destroy`. Styling goes through the design tokens
 * (`var(--color-*)` etc.), never literal colors, so the source view follows the
 * light/dark theme like the rest of the editor.
 */
import { Compartment, EditorState } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import {
  LanguageSupport,
  defaultHighlightStyle,
  syntaxHighlighting,
} from '@codemirror/language';
import { commonmarkLanguage, markdownKeymap } from '@codemirror/lang-markdown';
import { computeLineIndentEdits } from './lineIndent';

export interface SourceEditorOptions {
  /** Initial Markdown draft. */
  doc: string;
  /** Render read-only (still selectable/copyable). */
  readOnly?: boolean;
  /** Accessible name for the editing surface. */
  ariaLabel?: string;
  /** Called on every document change with the whole text. */
  onChange?: (doc: string) => void;
}

export interface SourceEditorHandle {
  readonly view: EditorView;
  /** Replace the document when the owner changed it externally. */
  setDoc(doc: string): void;
  setReadOnly(readOnly: boolean): void;
  focus(): void;
  destroy(): void;
}

/** Token-driven theme; the class names are CodeMirror's own. */
const sourceEditorTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--color-bg)',
    color: 'var(--color-text)',
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--text-md)',
  },
  '&.cm-focused': {
    outline: 'var(--focus-ring-width) solid var(--color-focus-ring)',
    outlineOffset: 'calc(-1 * var(--focus-ring-offset))',
  },
  '.cm-scroller': {
    fontFamily: 'inherit',
    lineHeight: 'var(--line-relaxed)',
    overflow: 'auto',
  },
  '.cm-content': {
    padding: 'var(--space-4) var(--space-6)',
    caretColor: 'var(--color-accent)',
  },
  '.cm-line': { padding: '0' },
  '.cm-gutters': {
    backgroundColor: 'var(--color-surface)',
    color: 'var(--color-text-muted)',
    borderRight: 'var(--border-width) solid var(--color-border)',
  },
  '.cm-activeLine': { backgroundColor: 'var(--color-surface-muted)' },
  '.cm-activeLineGutter': { backgroundColor: 'var(--color-surface-muted)' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--color-selection)',
  },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--color-accent)' },
});

/**
 * The CSP nonce Tauri stamps on its own inline `<style>` in `index.html`.
 *
 * The production CSP carries a nonce, and a browser ignores `'unsafe-inline'`
 * as soon as a nonce is present. CodeMirror injects its base theme through a
 * runtime `<style>` tag (style-mod), so without the same nonce that stylesheet
 * is blocked and the editor renders unstyled — the line-number gutter becomes a
 * full-width block stacked above the text. Plain browsers/previews have no
 * nonced element and keep the empty nonce, where `'unsafe-inline'` still
 * applies.
 */
export function readCspNonce(doc?: Document): string {
  if (typeof document === 'undefined') return '';
  const holder = (doc ?? document).querySelector<HTMLElement>('style[nonce], script[nonce]');
  return holder?.nonce ?? '';
}

/** Ctrl+[ / Ctrl+] edit the selected source lines by one list level. */
function indentSourceLines(view: EditorView, direction: 1 | -1): boolean {
  const { state } = view;
  const { from, to } = state.selection.main;
  const changes = computeLineIndentEdits(state.doc.toString(), from, to, direction);
  if (changes.length === 0) return false;
  view.dispatch({ changes });
  return true;
}

/**
 * Mount a CodeMirror source editor into `parent`.
 *
 * The view is created synchronously; the caller owns the returned handle and
 * must call `destroy()` when the component unmounts.
 */
export function createSourceEditor(
  parent: HTMLElement,
  options: SourceEditorOptions,
): SourceEditorHandle {
  const readOnly = new Compartment();
  const state = EditorState.create({
    doc: options.doc,
    extensions: [
      // Runtime-injected styles need Tauri's CSP nonce (see `readCspNonce`).
      EditorView.cspNonce.of(readCspNonce()),
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      drawSelection(),
      syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
      // CommonMark only: the source view shows raw Markdown and needs no
      // embedded HTML/CSS/JS sub-languages, which would triple the chunk.
      new LanguageSupport(commonmarkLanguage),
      keymap.of([
        { key: 'Mod-]', run: (view) => indentSourceLines(view, 1) },
        { key: 'Mod-[', run: (view) => indentSourceLines(view, -1) },
        ...markdownKeymap,
      ]),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({
        'aria-label': options.ariaLabel ?? 'Markdown 源码',
        'aria-multiline': 'true',
        spellcheck: 'false',
        autocapitalize: 'off',
        autocomplete: 'off',
        autocorrect: 'off',
      }),
      readOnly.of([
        EditorState.readOnly.of(options.readOnly === true),
        EditorView.editable.of(options.readOnly !== true),
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) options.onChange?.(update.state.doc.toString());
      }),
      sourceEditorTheme,
    ],
  });

  const view = new EditorView({ state, parent });

  return {
    view,
    setDoc(doc) {
      if (view.state.doc.toString() === doc) return;
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: doc },
      });
    },
    setReadOnly(readOnlyValue) {
      view.dispatch({
        effects: readOnly.reconfigure([
          EditorState.readOnly.of(readOnlyValue),
          EditorView.editable.of(!readOnlyValue),
        ]),
      });
    },
    focus() {
      view.focus();
    },
    destroy() {
      view.destroy();
    },
  };
}
