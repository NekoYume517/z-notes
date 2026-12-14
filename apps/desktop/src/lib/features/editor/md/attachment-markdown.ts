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
 * unambiguously. `needsAngleDestination` decides when that is required:
 *
 * | destination contains        | spelling                     |
 * |-----------------------------|------------------------------|
 * | whitespace                  | `<…>`                        |
 * | an unbalanced `(` or `)`    | `<…>`                        |
 * | balanced parentheses        | bare (`a(b)c.md`)            |
 * | `<` or `>`                  | bare (`a>b.md`)              |
 *
 * Parentheses matter only when they do not balance: a bare destination ends
 * at the first `)` that closes the link, so `assets/图(1.pdf` is truncated,
 * while `assets/图(1).pdf` and `https://…/Foo_(bar)` parse whole. `<` and `>`
 * are legal *inside* a bare destination but cannot appear between the angle
 * brackets at all, so they must never trigger the `<…>` form: `[x](<a>b.md>)`
 * is not a link.
 *
 * ## Degraded destination
 *
 * Whitespace *and* `<`/`>` together leave no spelling that keeps the href
 * byte-identical: `<…>` cannot hold `<`/`>`, and a bare destination cannot
 * hold whitespace. Windows file names cannot contain `<`/`>`, so attachment
 * hrefs never reach this case; an ordinary URL can. {@link renderDestination}
 * then percent-encodes the whitespace (`%20`) — and, when the parentheses are
 * unbalanced, those too — and writes the destination bare. This is **lossy**:
 * re-parsing yields the `%20`-encoded string, not the original href, because
 * the parser keeps destinations verbatim (see `parse.ts`).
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

/* -------------------------------------------------------------------------- */
/* Display width fragment                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The editor-only display width is persisted as a trailing URL fragment,
 * `#znotes-w=<integer px>`, on the stored `src` / `href`:
 *
 *     ![图](assets/a.jpg#znotes-w=420)
 *     [clip.mp4](assets/a.mp4#znotes-w=600 "video/mp4")
 *
 * Why a fragment: the destination stays a valid Markdown path, so any other
 * viewer still opens the file and simply ignores the fragment, and export keeps
 * the ordinary spelling. Only the exact trailing marker is recognised — an
 * unrelated query or fragment (`?x=1`, `#section`) is left untouched, including
 * when it precedes the width marker (`assets/a.jpg?x=1#znotes-w=420`).
 */
const WIDTH_FRAGMENT = /#znotes-w=(\d+)$/;

/** Read a stored display width in px, or `null` when none is recorded. */
export function parseWidthRef(ref: string): number | null {
  const match = WIDTH_FRAGMENT.exec(ref);
  if (!match) return null;
  const width = Number(match[1]);
  return Number.isFinite(width) && width > 0 ? width : null;
}

/**
 * Remove a trailing `#znotes-w=<px>` fragment, keeping every other part of the
 * reference (query, unrelated fragment and the path itself) byte-identical.
 */
export function stripWidthRef(ref: string): string {
  return ref.replace(WIDTH_FRAGMENT, '');
}

/**
 * Store a display width on a reference.
 *
 * An existing width is replaced (never doubled) and `null` removes the marker,
 * returning the plain reference. Values are persisted as whole pixels.
 */
export function withWidthRef(ref: string, width: number | null): string {
  const base = stripWidthRef(ref);
  if (width === null || !Number.isFinite(width) || width <= 0) return base;
  return `${base}#znotes-w=${Math.round(width)}`;
}

/** Whitespace splits a bare destination from the title slot. */
const WHITESPACE = /\s/;

/**
 * Whether any prefix of `href` has more `)` than `(`, or the totals differ.
 *
 * A bare destination ends at the first `)` that closes the link, so only an
 * *unbalanced* run is unreadable: `a)b.md` truncates to `a`, while
 * `a(b)c.md` and `Foo_(bar)` parse whole. Balanced parentheses are therefore
 * left bare, which keeps URLs like the Wikipedia one byte-stable on save.
 */
export function hasUnbalancedParens(href: string): boolean {
  let depth = 0;
  for (const ch of href) {
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth < 0) return true;
    }
  }
  return depth !== 0;
}

/** Whether a destination must be wrapped in `<…>` to survive a round-trip. */
export function needsAngleDestination(href: string): boolean {
  // `<`/`>` are legal inside a bare destination but cannot appear between the
  // angle brackets, so they must never select that form. A destination that
  // holds them together with whitespace or an unbalanced parenthesis has no
  // exact spelling; `renderDestination` degrades it instead.
  if (href.includes('<') || href.includes('>')) return false;
  return WHITESPACE.test(href) || hasUnbalancedParens(href);
}

/** Escape text for use as a link label / image alt (only the brackets matter). */
export function escapeLinkText(text: string): string {
  return text.replace(/[\\[\]]/g, (ch) => `\\${ch}`);
}

/** ASCII punctuation, the only characters a backslash may escape in CommonMark. */
const ASCII_PUNCTUATION = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

/**
 * Resolve CommonMark backslash escapes in a link label / image alt.
 *
 * markdown-it keeps the *raw* label on an image token's `content` — for
 * `![a\[b\]](x.png)` it hands back `a\[b\]`, not the visible `a[b]`. Writing
 * that raw label through {@link escapeLinkText} escapes every backslash again,
 * so each save grew another layer of backslashes (`a\\\[b\\\]`, then
 * `a\\\\\\[b\\\\\\]`, …) and the alt text changed.
 *
 * This is the inverse of {@link escapeLinkText} over the CommonMark escape
 * domain: a backslash before ASCII punctuation yields that punctuation, while a
 * backslash before anything else is a literal backslash and is kept as-is.
 * Applying it once, at parse time, gives the serializer the visible text, so
 * `parse → serialize` is a fixed point and repeated round-trips are stable.
 */
export function unescapeLinkText(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length && ASCII_PUNCTUATION.test(text[i + 1])) {
      out += text[i + 1];
      i += 1;
    } else {
      out += ch;
    }
  }
  return out;
}

/** Escape text for use in a `"…"` title slot. */
export function escapeTitle(title: string): string {
  return title.replace(/[\\"]/g, (ch) => `\\${ch}`);
}

/**
 * Render a destination, using the angle-bracket form when required.
 *
 * A destination holding both whitespace and `<`/`>` (or an unbalanced
 * parenthesis alongside them) has no exact spelling — see the module docs —
 * so it is written bare with the whitespace (and any unbalanced parentheses)
 * percent-encoded. That is a lossy downgrade: the re-parsed href contains
 * `%20` / `%28` / `%29` where the original had the literal character.
 */
export function renderDestination(href: string): string {
  if (needsAngleDestination(href)) return `<${href}>`;
  if (!href.includes('<') && !href.includes('>')) return href;
  // Lossy fallback: only reachable with `<`/`>` present, never for a Windows
  // attachment path. Encode what a bare destination cannot hold: whitespace,
  // and parentheses only when they are unbalanced (balanced ones are legal
  // bare and are left as written).
  let out = href.replace(/\s/g, '%20');
  if (hasUnbalancedParens(out)) out = out.replace(/\(/g, '%28').replace(/\)/g, '%29');
  return out;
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
  // The display-width fragment is editor UI state, not part of the path, so a
  // width-bearing reference classifies exactly like the bare file reference.
  const raw = stripWidthRef(href.trim());
  if (raw.length === 0 || raw.startsWith('#') || raw.startsWith('/')) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return false;
  const lastSegment = raw.split(/[\\/]/).pop() ?? '';
  const dot = lastSegment.lastIndexOf('.');
  return dot > 0 && dot < lastSegment.length - 1;
}
