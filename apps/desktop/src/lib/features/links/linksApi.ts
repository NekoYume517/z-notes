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
  completeLinks(dbPath: string, query: string, limit: number): Promise<LinkCompletionDto[]>;
  retargetLinks(dbPath: string, noteId: number, oldTitle: string): Promise<number>;
  /** Lazily fetch a note's title and first-block excerpt for the hover card. */
  notePreview(dbPath: string, noteId: number): Promise<NotePreview>;
}

/** Build a `LinksApi` over the real generated Tauri commands. */
export function createLinksApi(): LinksApi {
  return {
    async listBacklinks(dbPath, noteId) {
      return unwrap(await commands.listBacklinks(dbPath, noteId));
    },
    async listUnresolvedLinks(dbPath, noteId) {
      return unwrap(await commands.listUnresolvedLinks(dbPath, noteId));
    },
    async completeLinks(dbPath, query, limit) {
      return unwrap(await commands.completeLinks(dbPath, query, limit));
    },
    async retargetLinks(dbPath, noteId, oldTitle) {
      return unwrap(await commands.retargetLinks(dbPath, noteId, oldTitle));
    },
    async notePreview(dbPath, noteId) {
      const note = unwrap(await commands.getNote(dbPath, noteId));
      const body = note.blocks.find((block) => block.content.trim() !== '');
      return {
        id: note.node.id,
        title: note.node.title,
        excerpt: excerpt(body?.content ?? ''),
      };
    },
  };
}

/** Default API wired to the real Tauri commands. */
export const linksApi: LinksApi = createLinksApi();
