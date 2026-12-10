/**
 * Source-mode session state machine (node N15).
 *
 * The host (the editor wiring) owns one {@link EditorView}. This module owns
 * only the *mode transition*, so the round-trip rule lives in one testable
 * place:
 *
 * ```
 * enter(doc)  -> markdown = docToSourceMarkdown(doc)   (rich -> source)
 * update(text)                                        (typing in the textarea)
 * exit()      -> doc = sourceMarkdownToEditorDoc(text) (source -> rich)
 * ```
 *
 * Two properties matter:
 *
 * * **One shared document** — `enter` is the only producer of source text and
 *   `exit` the only producer of a document, so the rich view and the source
 *   view can never drift apart.
 * * **No loss without edits** — if the text is unchanged, leaving source mode
 *   hands back the exact document that was entered. A construct the Markdown
 *   layer cannot spell (e.g. an empty task list) therefore cannot degrade just
 *   by looking at the source.
 *
 * `cancel()` discards the draft and returns to the untouched document.
 */
import type { Node as PMNode } from 'prosemirror-model';

import { docToSourceMarkdown, sourceMarkdownToEditorDoc, type SourceIssue } from './convert';

export type SourceModeState = 'rich' | 'source';

export interface SourceSession {
  readonly mode: SourceModeState;
  readonly markdown: string;
  /** True while in source mode with edits not yet written back. */
  readonly dirty: boolean;
  /** Degradations noticed on the last `enter`/`exit`. */
  readonly issues: readonly SourceIssue[];
  /** The rich document currently backing the session. */
  readonly doc: PMNode | null;
  enter(doc: PMNode): { markdown: string; issues: SourceIssue[] };
  update(markdown: string): void;
  /**
   * Parse the current draft without leaving source mode.
   *
   * Hosts use this for the debounced autosave bridge: the editor document can
   * mirror the draft while the user is still typing in the source view. The
   * session state is untouched, so the normal `exit()` round-trip (and its
   * no-loss rule for an unchanged draft) still applies.
   */
  preview(): PMNode;
  exit(): { doc: PMNode; issues: SourceIssue[] };
  cancel(): void;
}

/** Create a fresh session in rich-text mode. */
export function createSourceSession(): SourceSession {
  let mode: SourceModeState = 'rich';
  let markdown = '';
  let baseline = '';
  let issues: SourceIssue[] = [];
  let doc: PMNode | null = null;
  let previewMarkdown: string | null = null;
  let previewDoc: PMNode | null = null;

  return {
    get mode() {
      return mode;
    },
    get markdown() {
      return markdown;
    },
    get dirty() {
      return mode === 'source' && markdown !== baseline;
    },
    get issues() {
      return issues;
    },
    get doc() {
      return doc;
    },
    enter(next) {
      doc = next;
      const result = docToSourceMarkdown(next);
      markdown = result.markdown;
      baseline = markdown;
      issues = result.issues;
      mode = 'source';
      return { markdown, issues };
    },
    update(next) {
      if (mode !== 'source') return;
      markdown = next;
    },
    preview() {
      if (markdown === baseline && doc !== null) return doc;
      if (previewDoc !== null && previewMarkdown === markdown) return previewDoc;
      const result = sourceMarkdownToEditorDoc(markdown);
      previewMarkdown = markdown;
      previewDoc = result.doc;
      return result.doc;
    },
    exit() {
      // Viewing the source must never change the document: when the draft is
      // untouched, hand back the exact document that was entered.
      if (markdown === baseline && doc !== null) {
        mode = 'rich';
        issues = [];
        return { doc, issues: [] };
      }
      const result = sourceMarkdownToEditorDoc(markdown);
      doc = result.doc;
      issues = result.issues;
      mode = 'rich';
      baseline = markdown;
      previewMarkdown = null;
      previewDoc = null;
      return result;
    },
    cancel() {
      markdown = baseline;
      issues = [];
      mode = 'rich';
      previewMarkdown = null;
      previewDoc = null;
    },
  };
}
