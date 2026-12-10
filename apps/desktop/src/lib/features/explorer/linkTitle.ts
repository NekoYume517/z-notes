// Neutral wiki-link title sanitiser (N22 rework).
//
// A raw note title cannot be dropped straight into `[[…]]`: a literal `[[` or
// `]]` inside it would close or re-open the span the Markdown scanner looks for,
// and a line break would split it across blocks — either way the copied /
// inserted link no longer round-trips.
//
// This helper is the single source of truth shared by two call sites that must
// agree on the rules:
//   * `features/explorer/contextMenu.ts` — the "复制链接" action;
//   * `features/editor/linkPlugin.ts` — inserting `[[Title]]` from autocomplete.
//
// It is deliberately dependency-free (no ProseMirror, no Svelte) so the menu can
// import it without dragging the editor's link plugin (and its ProseMirror
// runtime) into the tree/note-list bundle.

/**
 * Make a candidate title safe to wrap in `[[…]]`.
 *
 * Bracket pairs (either direction) are replaced with a space, as are line
 * breaks (`\n`, `\r\n`, U+2028/2029); runs of whitespace then collapse so the
 * result reads naturally. Trims the ends.
 */
export function sanitizeLinkTitle(title: string): string {
  return title
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .replace(/\[\[|\]\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
