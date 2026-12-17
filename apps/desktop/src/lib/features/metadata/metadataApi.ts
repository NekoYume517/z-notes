// Type-safe IPC accessors for note metadata (attribute definitions + values).
//
// The generated tauri-specta accessors encode the wire shape; this module only
// unwraps the `{ status: "ok" } | { status: "error" }` envelope. Components and
// tests depend on the `MetadataApi` interface, which a fake can replace.

import { commands } from '../../ipc/bindings';
import type { AppError, AttributeDto, NoteAttributeValueDto } from '../../ipc/bindings';

type Envelope<T> = { status: 'ok'; data: T } | { status: 'error'; error: AppError };

function unwrap<T>(envelope: Envelope<T>): T {
  if (envelope.status === 'error') {
    throw new Error(envelope.error.message);
  }
  return envelope.data;
}

/** Every metadata-related backend call the panel needs, fully typed. */
export interface MetadataApi {
  /** All global attribute (property) definitions, ordered by name. */
  listAttributes(dbPath: string): Promise<AttributeDto[]>;
  /** Create a new global attribute definition. */
  createAttribute(
    dbPath: string,
    name: string,
    attrType: string,
    options: string[],
  ): Promise<AttributeDto>;
  /** Assign a value on a note's node; `null` clears it. */
  setAttributeValue(
    dbPath: string,
    nodeId: number,
    attributeId: number,
    value: string | null,
  ): Promise<void>;
  /** Every attribute definition paired with its value on the note. */
  noteAttributes(dbPath: string, noteId: number): Promise<NoteAttributeValueDto[]>;
}

/** Build a `MetadataApi` over the real generated Tauri commands. */
export function createMetadataApi(): MetadataApi {
  return {
    async listAttributes(dbPath) {
      return unwrap(await commands.listAttributes(dbPath));
    },
    async createAttribute(dbPath, name, attrType, options) {
      return unwrap(await commands.createAttribute(dbPath, name, attrType, options));
    },
    async setAttributeValue(dbPath, nodeId, attributeId, value) {
      unwrap(await commands.setAttributeValue(dbPath, nodeId, attributeId, value));
    },
    async noteAttributes(dbPath, noteId) {
      return unwrap(await commands.noteAttributes(dbPath, noteId));
    },
  };
}

/** Default API wired to the real Tauri commands. */
export const metadataApi: MetadataApi = createMetadataApi();
