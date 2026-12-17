/**
 * Markdown sidecar for aligned body paragraphs and headings.
 *
 * Plain Markdown has no paragraph-alignment syntax. Following the existing
 * `<!-- znotes-table … -->` convention, an aligned block is followed directly
 * by one HTML comment line:
 *
 *     居中的段落
 *     <!-- znotes-align center -->
 *
 * Other Markdown readers treat the comment as an invisible HTML block, so the
 * text still reads normally; Z-Notes consumes it on parse and writes it back
 * on save. Only non-default alignments (`center` / `right`) produce a sidecar,
 * so unaligned notes stay byte-identical.
 */
export type BlockAlign = 'center' | 'right';

const SIDECAR_PATTERN = /^<!-- znotes-align (center|right) -->$/;

/** The sidecar line for an aligned block, or `null` for the default (left). */
export function blockAlignSidecar(align: unknown): string | null {
  return align === 'center' || align === 'right'
    ? `<!-- znotes-align ${align} -->`
    : null;
}

/** Recognise an alignment sidecar comment and return its alignment. */
export function parseBlockAlignSidecar(value: string | null | undefined): BlockAlign | null {
  if (typeof value !== 'string') return null;
  const match = SIDECAR_PATTERN.exec(value.trim());
  return match ? (match[1] as BlockAlign) : null;
}
