// Type-safe IPC accessors for the trash (N21).
//
// The generated tauri-specta accessors encode the wire shape; this module only
// unwraps the `{ status: "ok" } | { status: "error" }` envelope into a value or
// a thrown error. The component depends on the `TrashApi` interface, and
// `createTrashApi` takes the generated `commands` surface by structure so this
// file stays usable before and after the bindings are regenerated.

import type { AppError, NodeDto } from '../../ipc/bindings';

/**
 * Wire shape of `commands::trash::TrashEntryDto`.
 *
 * Kept local until `ipc/bindings.ts` is regenerated; the desktop crate owns the
 * authoritative shape.
 */
export interface TrashEntryDto {
  uid: string;
  node_id: number;
  title: string;
  node_type: string;
  original_parent_id?: number | null;
  original_sort: number;
  original_path: string;
  deleted_at: string;
  node_count: number;
  block_count: number;
}

/** Wire shape of `commands::trash::PurgeReportDto`. */
export interface PurgeReportDto {
  scanned: number;
  purged: number;
}

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: AppError };

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') {
    throw new Error(envelope.error.message);
  }
  return envelope.data;
}

/** The generated command surface this module consumes (structural typing). */
export interface TrashCommandSurface {
  listTrash(dbPath: string): Promise<Envelope<TrashEntryDto[]>>;
  trashNode(dbPath: string, id: number): Promise<Envelope<TrashEntryDto>>;
  restoreTrash(dbPath: string, uid: string): Promise<Envelope<NodeDto>>;
  purgeTrash(dbPath: string, retentionDays: number | null): Promise<Envelope<PurgeReportDto>>;
  purgeTrashEntry(dbPath: string, uid: string): Promise<Envelope<PurgeReportDto>>;
}

/** Every trash-related backend call the UI needs, fully typed. */
export interface TrashApi {
  list(dbPath: string): Promise<TrashEntryDto[]>;
  trash(dbPath: string, id: number): Promise<TrashEntryDto>;
  restore(dbPath: string, uid: string): Promise<NodeDto>;
  purge(dbPath: string, retentionDays?: number | null): Promise<PurgeReportDto>;
  /** Permanently delete one entry regardless of its remaining retention. */
  purgeEntry(dbPath: string, uid: string): Promise<PurgeReportDto>;
}

/** Build a `TrashApi` over the generated Tauri commands. */
export function createTrashApi(surface: TrashCommandSurface): TrashApi {
  return {
    async list(dbPath) {
      return unwrap(await surface.listTrash(dbPath));
    },
    async trash(dbPath, id) {
      return unwrap(await surface.trashNode(dbPath, id));
    },
    async restore(dbPath, uid) {
      return unwrap(await surface.restoreTrash(dbPath, uid));
    },
    async purge(dbPath, retentionDays = null) {
      return unwrap(await surface.purgeTrash(dbPath, retentionDays));
    },
    async purgeEntry(dbPath, uid) {
      return unwrap(await surface.purgeTrashEntry(dbPath, uid));
    },
  };
}
