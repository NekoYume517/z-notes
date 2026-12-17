// Type-safe IPC accessors for the tag system.
//
// The generated tauri-specta accessors encode the wire shape; this module only
// unwraps the `{ status: "ok" } | { status: "error" }` envelope into a value or
// a thrown error. Components and tests depend on the `TagsApi` interface, which
// a fake can replace.

import { commands } from '../../ipc/bindings';
import type { AppError, TagEntryDto } from '../../ipc/bindings';

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: AppError };

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') {
    throw new Error(envelope.error.message);
  }
  return envelope.data;
}

/** How multiple selected tags combine when filtering notes. */
export type TagFilterMode = 'all' | 'any';

/** Every tag-related backend call the UI needs, fully typed. */
export interface TagsApi {
  listTags(dbPath: string): Promise<TagEntryDto[]>;
  createTag(dbPath: string, path: string, color: string | null): Promise<TagEntryDto[]>;
  renameTag(dbPath: string, oldPath: string, newPath: string): Promise<TagEntryDto[]>;
  deleteTag(dbPath: string, path: string): Promise<TagEntryDto[]>;
  assignTag(dbPath: string, noteId: number, tag: string): Promise<string[]>;
  unassignTag(dbPath: string, noteId: number, tag: string): Promise<string[]>;
  listNoteTags(dbPath: string, noteId: number): Promise<string[]>;
  crossFilterTags(
    dbPath: string,
    tags: string[],
    nodeId: number | null,
    mode?: TagFilterMode,
  ): Promise<number[]>;
}

/** Build a `TagsApi` over the real generated Tauri commands. */
export function createTagsApi(): TagsApi {
  return {
    async listTags(dbPath) {
      return unwrap(await commands.listTags(dbPath));
    },
    async createTag(dbPath, path, color) {
      return unwrap(await commands.createTag(dbPath, path, color));
    },
    async renameTag(dbPath, oldPath, newPath) {
      return unwrap(await commands.renameTag(dbPath, oldPath, newPath));
    },
    async deleteTag(dbPath, path) {
      return unwrap(await commands.deleteTag(dbPath, path));
    },
    async assignTag(dbPath, noteId, tag) {
      return unwrap(await commands.assignTag(dbPath, noteId, tag));
    },
    async unassignTag(dbPath, noteId, tag) {
      return unwrap(await commands.unassignTag(dbPath, noteId, tag));
    },
    async listNoteTags(dbPath, noteId) {
      return unwrap(await commands.listNoteTags(dbPath, noteId));
    },
    async crossFilterTags(dbPath, tags, nodeId, mode = 'all') {
      return unwrap(await commands.crossFilterTags(dbPath, tags, nodeId, mode));
    },
  };
}

/** Default API wired to the real Tauri commands. */
export const tagsApi: TagsApi = createTagsApi();
