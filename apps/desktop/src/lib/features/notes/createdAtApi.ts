// IPC seam for editing a node's creation timestamp.
//
// Kept separate from `ExplorerApi` so the many existing fake explorer APIs in
// tests stay valid; the store takes this as an optional second dependency that
// defaults to the real generated Tauri command.

import { commands } from '../../ipc/bindings';
import type { NodeDto } from '../../ipc/bindings';

/** The single backend call needed to correct a note's creation time. */
export interface CreatedAtApi {
  setNodeCreatedAt(dbPath: string, id: number, createdAt: string): Promise<NodeDto>;
}

/** Build a `CreatedAtApi` over the real generated Tauri command. */
export function createCreatedAtApi(): CreatedAtApi {
  return {
    async setNodeCreatedAt(dbPath, id, createdAt) {
      const envelope = await commands.setNodeCreatedAt(dbPath, id, createdAt);
      if (envelope.status === 'error') {
        throw new Error(envelope.error.message);
      }
      return envelope.data;
    },
  };
}

/** Default API wired to the real Tauri command. */
export const createdAtApi: CreatedAtApi = createCreatedAtApi();
