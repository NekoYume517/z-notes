// Pure helpers for the hover-preview card (N72).
//
// The card can be driven two ways: by a resolved note id (backlinks panel,
// editor hover) or by the raw `[[title]]` text (search results and any surface
// that only knows the link's title). Both go through `loadPreview`, which owns
// the "never throw, never block" contract: a missing note, an absent `preview`
// capability, and any backend failure all resolve to `null` so the caller can
// hide the card instead of showing an error.
//
// This module is DOM-free and IPC-free (it only reads a `LinksApi`) so every
// branch is unit-tested without mounting a component.

import type { LinksApi, NotePreview } from './linksApi';

/** What a hover wants a preview for. */
export type PreviewRequest =
  | { kind: 'title'; title: string }
  | { kind: 'id'; noteId: number };

/** Shown when a note exists but has no non-empty body block yet. */
export const EMPTY_PREVIEW = '（暂无正文）';

type PreviewApi = Pick<LinksApi, 'notePreview'> & Partial<Pick<LinksApi, 'preview'>>;

/**
 * Resolve a preview for `request`, degrading every failure to `null`.
 *
 * A `title` request resolves through `api.preview` (exact title lookup); an `id`
 * request uses `api.notePreview` directly. A blank title or a missing `preview`
 * capability short-circuits to `null` without touching the backend. No branch
 * ever throws or rejects.
 */
export async function loadPreview(
  api: PreviewApi,
  dbPath: string,
  request: PreviewRequest,
): Promise<NotePreview | null> {
  try {
    if (request.kind === 'title') {
      const title = request.title.trim();
      const lookup = api.preview;
      if (title.length === 0 || typeof lookup !== 'function') {
        return null;
      }
      return (await lookup(dbPath, title)) ?? null;
    }
    return await api.notePreview(dbPath, request.noteId);
  } catch {
    // Silent degradation: no error surface, no blocked interaction.
    return null;
  }
}

/**
 * The excerpt line to render, with an explicit empty state.
 *
 * Collapses to {@link EMPTY_PREVIEW} when there is no preview or its excerpt is
 * blank, so the card always shows *something* rather than an empty paragraph.
 */
export function previewExcerptLabel(preview: NotePreview | null): string {
  const text = preview ? preview.excerpt.trim() : '';
  return text.length > 0 ? text : EMPTY_PREVIEW;
}

/**
 * Strip editor-only noise from a raw Markdown excerpt before rendering it in
 * the hover card: trailing block-id markers (` ^b-1655f904`, ` ^abc`) and
 * attachment width hints (`#znotes-w=320`) are not body text.
 */
export function sanitizePreviewMarkdown(source: string | null | undefined): string {
  return String(source ?? '')
    .replace(/#znotes-w=\d+/g, '')
    .replace(/(^|\s)\^[A-Za-z0-9][A-Za-z0-9_-]*(?=\s|$)/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * The Markdown source to render in the hover card. Returns an empty string
 * when the preview is missing or the excerpt has no visible content, so the
 * card can show {@link EMPTY_PREVIEW} instead of an empty block.
 */
export function previewMarkdownSource(preview: NotePreview | null): string {
  if (!preview) return '';
  return sanitizePreviewMarkdown(preview.excerpt);
}
