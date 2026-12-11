/**
 * Source-mode session state machine (node N15).
 *
 * The host (the editor wiring) owns one {@link EditorView}. This module owns
 * only the *mode transition*, so the round-trip rule lives in one testable
 * place:
 *
 * ```
 * enter(doc)  -> markdown = docToSourceMarkdown(doc)   (rich -> source)
 * update(text)                                        (typing in the source editor)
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
 * A session started with {@link SourceSession.enterMarkdown} (N59 huge notes)
 * has no backing document at all. Leaving it untouched must not parse the
 * multi-megabyte text: `exit()` reports `doc: null` so the host can skip the
 * document replacement (and therefore the autosave dirty flag). Only an
 * explicit `exit(true)` — the user confirmed switching to rich text — pays for
 * the parse.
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
  /**
   * Enter source mode.
   *
   * `originalMarkdown` is the exact text the document was parsed from when the
   * host knows it. The session then starts from those bytes, so merely looking
   * at the source cannot normalise the note: an untouched exit hands back the
   * same document and `dirty` stays false (N73). Without it the shared
   * serializer's spelling is used (see `docToSourceMarkdown`).
   */
  enter(
    doc: PMNode,
    originalMarkdown?: string,
  ): { markdown: string; issues: SourceIssue[] };
  /**
   * Enter source mode with text the host already has (N59).
   *
   * Huge notes open straight in source mode: the shell has the raw Markdown
   * but deliberately never builds a ProseMirror document for it. The session
   * therefore starts without a backing document; leaving source mode parses
   * the draft once, when the user actually asks for the rich view.
   */
  enterMarkdown(markdown: string): { markdown: string; issues: SourceIssue[] };
  update(markdown: string): void;
  /**
   * Treat the text currently displayed as a deliberate save (N88).
   *
   * Only meaningful for a session entered without original bytes, where the
   * displayed text may be a normalised spelling. Choosing "save the displayed
   * text" must count as a real change so the host writes it once, even though
   * the user did not type anything.
   */
  acceptDisplayed(): void;
  /**
   * Parse the current draft without leaving source mode.
   *
   * Hosts use this for the debounced autosave bridge: the editor document can
   * mirror the draft while the user is still typing in the source view. The
   * session state is untouched, so the normal `exit()` round-trip (and its
   * no-loss rule for an unchanged draft) still applies.
   */
  preview(): PMNode;
  /**
   * Leave source mode.
   *
   * Returns `doc: null` when the session was entered with
   * {@link enterMarkdown} and `forceParse` is false: there is no document to
   * hand back and a huge note must not be parsed just because the host is
   * closing, switching note, or unmounting. Pass `forceParse: true` only after
   * an explicit "switch to rich text" confirmation.
   */
  exit(forceParse?: boolean): { doc: PMNode | null; issues: SourceIssue[] };
  cancel(): void;
}

/** Create a fresh session in rich-text mode. */
export function createSourceSession(): SourceSession {
  let mode: SourceModeState = 'rich';
  let markdown = '';
  /**
   * The text the current draft is compared against. `null` means the displayed
   * text was explicitly accepted as a change ({@link acceptDisplayed}) even
   * though there is no original spelling to compare it with (N88).
   */
  let baseline: string | null = '';
  let issues: SourceIssue[] = [];
  let doc: PMNode | null = null;
  /**
   * True for a session seeded with raw Markdown instead of a document.
   *
   * N59 uses it for >5 MB notes: the host has the text but deliberately never
   * builds a ProseMirror document. While this remains true and the text is
   * untouched, `exit()` returns `doc: null` and does not parse.
   */
  let enteredWithoutDoc = false;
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
    enter(next, originalMarkdown) {
      doc = next;
      enteredWithoutDoc = false;
      const result =
        originalMarkdown === undefined
          ? docToSourceMarkdown(next)
          : docToSourceMarkdown(next, originalMarkdown);
      markdown = result.markdown;
      // The baseline is exactly what the user first sees, so "dirty" means
      // "the user typed something", not "the serializer would spell it
      // differently". The host uses this to skip a save for an untouched view
      // even when the original spelling is non-canonical (N73).
      baseline = markdown;
      issues = result.issues;
      mode = 'source';
      return { markdown, issues };
    },
    enterMarkdown(next) {
      // No document is produced here on purpose: a 5 MB note must not be
      // parsed just to show its source. The first edit/exit parses normally,
      // except that an untouched exit (see below) refuses to parse at all.
      doc = null;
      enteredWithoutDoc = true;
      markdown = next;
      baseline = markdown;
      issues = [];
      previewMarkdown = null;
      previewDoc = null;
      mode = 'source';
      return { markdown, issues };
    },
    update(next) {
      if (mode !== 'source') return;
      markdown = next;
    },
    acceptDisplayed() {
      if (mode !== 'source') return;
      // A null baseline makes `dirty` true and `exit()` re-parse the displayed
      // text even when the user typed nothing: the "save the displayed text"
      // choice is an explicit decision to write the canonical spelling (N88).
      baseline = null;
      previewMarkdown = null;
      previewDoc = null;
    },
    preview() {
      if (markdown === baseline && doc !== null) return doc;
      if (previewDoc !== null && previewMarkdown === markdown) return previewDoc;
      const result = sourceMarkdownToEditorDoc(markdown);
      previewMarkdown = markdown;
      previewDoc = result.doc;
      return result.doc;
    },
    exit(forceParse = false) {
      // A session seeded from raw Markdown (N59 >5 MB notes) has no document
      // and must never be parsed by an implicit exit — closing the window,
      // switching note or unmounting. The host has already saved/flushed the
      // raw draft; `forceParse` is only set after the user explicitly
      // confirmed switching to rich text.
      if (enteredWithoutDoc && !forceParse) {
        mode = 'rich';
        issues = [];
        return { doc: null, issues: [] };
      }
      // Viewing the source must never change the document: when the draft is
      // untouched, hand back the exact document that was entered.
      if (markdown === baseline) {
        mode = 'rich';
        issues = [];
        if (doc !== null) return { doc, issues: [] };
      }
      const result = sourceMarkdownToEditorDoc(markdown);
      doc = result.doc;
      enteredWithoutDoc = false;
      issues = result.issues;
      mode = 'rich';
      baseline = markdown;
      previewMarkdown = null;
      previewDoc = null;
      return result;
    },
    cancel() {
      markdown = baseline ?? markdown;
      baseline = markdown;
      issues = [];
      mode = 'rich';
      previewMarkdown = null;
      previewDoc = null;
    },
  };
}
