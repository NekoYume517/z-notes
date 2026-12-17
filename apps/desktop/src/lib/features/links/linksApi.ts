// Type-safe IPC accessors for wiki links (N17).
//
// The generated tauri-specta accessors encode the wire shape; this module only
// unwraps the `{ status: "ok" } | { status: "error" }` envelope. Components and
// tests depend on the `LinksApi` interface, which a fake can replace.

import { commands } from '../../ipc/bindings';
import type {
  AppError,
  BacklinkDto,
  LinkCompletionDto,
  NoteDto,
  OutlinkDto,
  UnlinkedMentionDto,
  UnresolvedLinkDto,
} from '../../ipc/bindings';
import { excerpt } from './linkLogic';

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: AppError };

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') {
    throw new Error(envelope.error.message);
  }
  return envelope.data;
}

/** A lazily loaded note summary for the hover preview. */
export interface NotePreview {
  id: number;
  title: string;
  excerpt: string;
}

/** Every link-related backend call the UI needs, fully typed. */
export interface LinksApi {
  listBacklinks(dbPath: string, noteId: number): Promise<BacklinkDto[]>;
  listUnresolvedLinks(dbPath: string, noteId: number): Promise<UnresolvedLinkDto[]>;
  /** Outgoing links of the note (resolved + unresolved). Optional for test doubles. */
  listOutlinks?(dbPath: string, noteId: number): Promise<OutlinkDto[]>;
  /** Other notes mentioning this note's title as plain text. Optional for test doubles. */
  listUnlinkedMentions?(dbPath: string, noteId: number): Promise<UnlinkedMentionDto[]>;
  completeLinks(dbPath: string, query: string, limit: number): Promise<LinkCompletionDto[]>;
  retargetLinks(dbPath: string, noteId: number, oldTitle: string): Promise<number>;
  /** Lazily fetch a note's title and first-block excerpt for the hover card. */
  notePreview(dbPath: string, noteId: number): Promise<NotePreview>;
  /**
   * Resolve a `[[title]]` to its note's title + first-block excerpt, or `null`
   * when no live note has that exact title (or the lookup fails).
   *
   * Optional so lightweight test doubles that only exercise the editor
   * autocomplete need not implement it; the real {@link linksApi} always does.
   * Never throws — a missing note and any backend error both yield `null`, so a
   * hover preview can degrade silently without surfacing an error.
   */
  preview?(dbPath: string, title: string): Promise<NotePreview | null>;
}

/** Build a `LinksApi` over the real generated Tauri commands. */
export function createLinksApi(): LinksApi {
  /** Turn a fetched note into the compact hover-card summary. */
  function toPreview(note: NoteDto): NotePreview {
    const body = note.blocks.find((block) => block.content.trim() !== '');
    return {
      id: note.node.id,
      title: note.node.title,
      excerpt: excerpt(body?.content ?? ''),
    };
  }

  return {
    async listBacklinks(dbPath, noteId) {
      return unwrap(await commands.listBacklinks(dbPath, noteId));
    },
    async listUnresolvedLinks(dbPath, noteId) {
      return unwrap(await commands.listUnresolvedLinks(dbPath, noteId));
    },
    async listOutlinks(dbPath, noteId) {
      return unwrap(await commands.listOutlinks(dbPath, noteId));
    },
    async listUnlinkedMentions(dbPath, noteId) {
      return unwrap(await commands.listUnlinkedMentions(dbPath, noteId));
    },
    async completeLinks(dbPath, query, limit) {
      return unwrap(await commands.completeLinks(dbPath, query, limit));
    },
    async retargetLinks(dbPath, noteId, oldTitle) {
      return unwrap(await commands.retargetLinks(dbPath, noteId, oldTitle));
    },
    async notePreview(dbPath, noteId) {
      return toPreview(unwrap(await commands.getNote(dbPath, noteId)));
    },
    async preview(dbPath, title) {
      const needle = title.trim();
      if (needle.length === 0) return null;
      try {
        // Wiki links resolve by exact (case-insensitive) title, matching how
        // the backlink scanner and the editor hover resolve `[[Title]]`.
        const items = unwrap(await commands.completeLinks(dbPath, needle, 16));
        const exact = items.find(
          (item) => item.title.trim().toLowerCase() === needle.toLowerCase(),
        );
        if (!exact) return null;
        return toPreview(unwrap(await commands.getNote(dbPath, exact.note_id)));
      } catch {
        // Silent degradation: a failed lookup simply shows no card.
        return null;
      }
    },
  };
}

/** Default API wired to the real Tauri commands. */
export const linksApi: LinksApi = createLinksApi();
