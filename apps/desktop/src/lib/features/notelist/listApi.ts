// Type-safe IPC accessors for the virtualized note list (N9).
//
// Wraps the generated `listNotesPage` command (paged rows + vault-wide total)
// and the small set of mutations the list itself offers. The generated
// tauri-specta accessors encode the wire shape, so this module only unwraps the
// `{ status: "ok" } | { status: "error" }` envelope. Components and tests depend
// on the `NoteListApi` interface, which a fake can replace.

import { commands } from '../../ipc/bindings';
import type {
  AppError,
  ListNotesPageInputDto_Deserialize,
  NoteDto,
  NoteListPageDto,
} from '../../ipc/bindings';

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: AppError };

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') {
    throw new Error(envelope.error.message);
  }
  return envelope.data;
}

/** Every backend call the note list needs, fully typed. */
export interface NoteListApi {
  /** One page of note summaries plus the total note count. */
  listNotes(
    dbPath: string,
    page: ListNotesPageInputDto_Deserialize,
  ): Promise<NoteListPageDto>;
  createNote(
    dbPath: string,
    parentId: number | null,
    title: string,
    content: string | null,
  ): Promise<NoteDto>;
  updateNoteTitle(dbPath: string, id: number, title: string): Promise<NoteDto>;
  deleteNode(dbPath: string, id: number): Promise<boolean>;
}

/** Build a `NoteListApi` over the real generated Tauri commands. */
export function createNoteListApi(): NoteListApi {
  return {
    async listNotes(dbPath, page) {
      return unwrap(await commands.listNotesPage(dbPath, page));
    },
    async createNote(dbPath, parentId, title, content) {
      return unwrap(await commands.createNote(dbPath, parentId, title, content, 'text'));
    },
    async updateNoteTitle(dbPath, id, title) {
      return unwrap(await commands.updateNoteTitle(dbPath, id, title));
    },
    async deleteNode(dbPath, id) {
      return unwrap(await commands.deleteNode(dbPath, id));
    },
  };
}

/** Default API wired to the real Tauri commands. */
export const noteListApi: NoteListApi = createNoteListApi();
