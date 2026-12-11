/**
 * IPC seam for note types (node N84).
 *
 * The menu component is deliberately IPC-free; this module is the one boundary
 * between the UI and the two `#[tauri::command]`s (`get_note_type`,
 * `set_note_type`). It unwraps the generated `{ status: "ok" | "error" }`
 * envelope and parses the wire spellings into the frontend `NoteType` union, so
 * the shell and the tests only ever see typed values.
 *
 * The command surface is injected as a narrow interface rather than importing
 * `commands` directly, which lets the DOM test drive the real menu against a
 * fake backend without a WebView.
 */

import { commands } from '../../ipc/bindings';
import type { AppError, NoteDto } from '../../ipc/bindings';

import { parseNoteType, type NoteType } from './types';
import type { SwitchWarning } from './switchPlan';

/** The committed outcome of a type switch, with the migrated note. */
export interface NoteTypeSwitchResult {
  /** The type the note had before the switch. */
  from: NoteType;
  /** The type the note has now. */
  to: NoteType;
  /** Lossy-switch warnings (empty for lossless switches). */
  warnings: SwitchWarning[];
  /** The note after the switch, with its migrated blocks. */
  note: NoteDto;
}

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: AppError };

/** The two generated command accessors this feature needs. */
export interface NoteTypeCommands {
  getNoteType(
    dbPath: string,
    id: number,
  ): Promise<Envelope<string>>;
  setNoteType(
    dbPath: string,
    id: number,
    noteType: string,
  ): Promise<
    Envelope<{
      from: string;
      to: string;
      warnings: Array<{ code: string; message: string }>;
      note: NoteDto;
    }>
  >;
}

/** Every note-type backend call the UI needs, fully typed. */
export interface NoteTypeApi {
  /** Read the stored type of a note. */
  getNoteType(dbPath: string, noteId: number): Promise<NoteType>;
  /** Switch a note's type and receive the migrated body + warnings. */
  setNoteType(
    dbPath: string,
    noteId: number,
    target: NoteType,
  ): Promise<NoteTypeSwitchResult>;
}

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') {
    throw new Error(envelope.error.message);
  }
  return envelope.data;
}

/** Build a `NoteTypeApi` over the real generated Tauri commands. */
export function createNoteTypeApi(backend: NoteTypeCommands = commands): NoteTypeApi {
  return {
    async getNoteType(dbPath, noteId) {
      return parseNoteType(unwrap(await backend.getNoteType(dbPath, noteId)));
    },
    async setNoteType(dbPath, noteId, target) {
      const data = unwrap(await backend.setNoteType(dbPath, noteId, target));
      return {
        from: parseNoteType(data.from),
        to: parseNoteType(data.to),
        warnings: data.warnings.map((warning) => ({
          code: warning.code,
          message: warning.message,
        })),
        note: data.note,
      };
    },
  };
}

/** Default API wired to the real Tauri commands. */
export const noteTypeApi: NoteTypeApi = createNoteTypeApi();