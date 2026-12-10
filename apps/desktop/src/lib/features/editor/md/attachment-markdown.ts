/**
 * Stable Markdown spelling for attachment references (node N48).
 *
 * Attachments are *not* a custom syntax. They use plain CommonMark, which any
 * other tool already understands, and this module is the single place that
 * decides how a stored reference is written and how it is read back:
 *
 * | attachment kind | Markdown                                     |
 * |-----------------|----------------------------------------------|
 * | image           | `![alt](href)`                               |
 * | pdf/audio/video/file | `[filename](href "application/pdf")`    |
 *
 * The link form carries the MIME type in the optional `title` slot, so a
 * re-parse can classify the card without looking at the disk. The destination
 * is the stored href verbatim: it is already relative to the note
 * (`assets/x-1a2b3c4d.pdf`, `../a/assets/x.pdf`), so the file moves with the
 * note and survives export/import unchanged.
 *
 * ## Why `<…>` destinations
 *
 * CommonMark allows a destination to be wrapped in angle brackets, which is
 * the only way to write a path containing spaces (`assets/季度 报告.pdf`)
 * unambiguously. `needsAngleDestination` decides when that is required; it
 * also forces the form for `(`/`)` because a bare destination stops at the
 * first unbalanced `)`, so `assets/图(1).pdf` would be read as
 * `assets/图(1` otherwise.
 *
 * ## Escaping
 *
 * The visible text (image alt / link label) is escaped for the two characters
 * that would end the bracketed run (`[`, `]`). The title is escaped for `"`
 * and `\`. The destination is never backslash-escaped: the parser is
 * configured to keep destinations verbatim (see `parse.ts`), and CommonMark
 * resolves backslash escapes even inside `<…>`, so escaping there would change
 * the stored path.
 *
 * The module is pure and dependency-free so the parser, serializer and tests
 * all share one implementation of the rule.
 */

/** A stored attachment reference, as written to (and read from) Markdown. */
export interface AttachmentMarkdown {
  /** Stored href, relative to the note's directory (`assets/x.pdf`). */
  href: string;
  /** Visible text: image alt text or link label (normally the file name). */
  text: string;
  /** `title` slot: the MIME type for cards, or a caption for an image. */
  title: string | null;
}

/**
 * Characters that are not allowed raw in a destination.
 *
 * `<` and `>` cannot appear at all (they delimit the angle-bracket form), and
 * whitespace splits the destination from the title. Parentheses are handled by
 * the angle-bracket form rather than escaping, because a bare `(` is legal and
 * escaping it would have to survive the parser unchanged.
 */
const UNWRITABLE_DESTINATION = /[\s<>]/;

/** Whether a destination must be wrapped in `<…>` to survive a round-trip. */
export function needsAngleDestination(href: string): boolean {
  return UNWRITABLE_DESTINATION.test(href) || href.includes('(') || href.includes(')');
}

/** Escape text for use as a link label / image alt (only the brackets matter). */
export function escapeLinkText(text: string): string {
  return text.replace(/[\\[\]]/g, (ch) => `\\${ch}`);
}

/** Escape text for use in a `"…"` title slot. */
export function escapeTitle(title: string): string {
  return title.replace(/[\\"]/g, (ch) => `\\${ch}`);
}

/** Render a destination, using the angle-bracket form when required. */
export function renderDestination(href: string): string {
  return needsAngleDestination(href) ? `<${href}>` : href;
}

/** Render the `"title"` suffix (empty when there is no title). */
function renderTitle(title: string | null): string {
  if (title === null || title === '') return '';
  return ` "${escapeTitle(title)}"`;
}

/**
 * Render an attachment as a Markdown image (`![alt](href "title")`).
 *
 * Used for `kind: image` attachments, whose node is the inline `image` node.
 */
export function renderImageMarkdown(reference: AttachmentMarkdown): string {
  return `![${escapeLinkText(reference.text)}](${renderDestination(reference.href)}${renderTitle(reference.title)})`;
}

/**
 * Render a non-image attachment as a Markdown link (`[label](href "mime")`).
 *
 * The label is the stored file name; the title is the MIME type so the reader
 * can rebuild the card kind without touching the file.
 */
export function renderLinkMarkdown(reference: AttachmentMarkdown): string {
  return `[${escapeLinkText(reference.text)}](${renderDestination(reference.href)}${renderTitle(reference.title)})`;
}

/**
 * Render the Markdown for an attachment node.
 *
 * `kind` mirrors the editor's attachment kinds; only `image` takes the image
 * form, everything else is a titled link.
 */
export function renderAttachmentMarkdown(
  reference: AttachmentMarkdown,
  kind: string | null | undefined,
): string {
  return kind === 'image'
    ? renderImageMarkdown(reference)
    : renderLinkMarkdown(reference);
}

/** Read the MIME type a card link carries in its title slot. */
export function mimeFromTitle(title: string | null | undefined): string | null {
  const raw = (title ?? '').trim().toLowerCase();
  if (raw.length === 0) return null;
  // A MIME type is `type/subtype`; anything else is a caption.
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(raw)
    ? raw
    : null;
}

/**
 * Classify a link found in a note body: is it an attachment reference?
 *
 * A reference is a *relative* destination with a file extension. External
 * links (`https:`), in-document anchors (`#…`) and extension-less internal
 * links are not attachments, so the editor leaves them as ordinary links.
 */
export function isAttachmentHref(href: string): boolean {
  const raw = href.trim();
  if (raw.length === 0 || raw.startsWith('#') || raw.startsWith('/')) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return false;
  const lastSegment = raw.split(/[\\/]/).pop() ?? '';
  const dot = lastSegment.lastIndexOf('.');
  return dot > 0 && dot < lastSegment.length - 1;
}
