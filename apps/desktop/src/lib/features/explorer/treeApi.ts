// Thin IPC accessors for the explorer tree and note CRUD.
//
// The generated tauri-specta command accessors already encode the wire shape,
// so this module only unwraps the `{ status: "ok" } | { status: "error" }`
// envelope into a value or a thrown error. Components and the store depend on
// the `ExplorerApi` interface, which tests can replace with a fake.

import type { NoteType } from '../notetypes/types';
import { commands } from '../../ipc/bindings';
import type {
  AppError,
  ListNotesInputDto_Deserialize,
  NodeDto,
  NoteDto,
  NotePageDto,
  TreeEntryDto,
} from '../../ipc/bindings';

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: AppError };

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') {
    throw new Error(envelope.error.message);
  }
  return envelope.data;
}

/** Every backend call the explorer / note list needs, fully typed. */
export interface ExplorerApi {
  listTree(dbPath: string): Promise<TreeEntryDto[]>;
  createNode(
    dbPath: string,
    parentId: number | null,
    nodeType: string,
    title: string,
  ): Promise<NodeDto>;
  renameNode(dbPath: string, id: number, title: string): Promise<NodeDto>;
  moveNode(dbPath: string, id: number, newParentId: number | null): Promise<NodeDto>;
  reorderNode(dbPath: string, id: number, newSort: number): Promise<NodeDto>;
  deleteNode(dbPath: string, id: number): Promise<boolean>;
  createNote(
    dbPath: string,
    parentId: number | null,
    title: string,
    content: string | null,
    noteType?: NoteType,
  ): Promise<NoteDto>;
  getNote(dbPath: string, id: number): Promise<NoteDto>;
  updateNoteTitle(dbPath: string, id: number, title: string): Promise<NoteDto>;
  listNotes(dbPath: string, page: ListNotesInputDto_Deserialize): Promise<NotePageDto>;
}

/** Build an `ExplorerApi` over the real generated Tauri commands. */
export function createExplorerApi(): ExplorerApi {
  return {
    async listTree(dbPath) {
      return unwrap(await commands.listTree(dbPath));
    },
    async createNode(dbPath, parentId, nodeType, title) {
      return unwrap(await commands.createNode(dbPath, parentId, nodeType, title));
    },
    async renameNode(dbPath, id, title) {
      return unwrap(await commands.renameNode(dbPath, id, title));
    },
    async moveNode(dbPath, id, newParentId) {
      return unwrap(await commands.moveNode(dbPath, id, newParentId));
    },
    async reorderNode(dbPath, id, newSort) {
      return unwrap(await commands.reorderNode(dbPath, id, newSort));
    },
    async deleteNode(dbPath, id) {
      return unwrap(await commands.deleteNode(dbPath, id));
    },
    async createNote(dbPath, parentId, title, content, noteType = 'text') {
      return unwrap(await commands.createNote(dbPath, parentId, title, content, noteType));
    },
    async getNote(dbPath, id) {
      return unwrap(await commands.getNote(dbPath, id));
    },
    async updateNoteTitle(dbPath, id, title) {
      return unwrap(await commands.updateNoteTitle(dbPath, id, title));
    },
    async listNotes(dbPath, page) {
      return unwrap(await commands.listNotes(dbPath, page));
    },
  };
}

/** Default API wired to the real Tauri commands. */
export const explorerApi: ExplorerApi = createExplorerApi();
