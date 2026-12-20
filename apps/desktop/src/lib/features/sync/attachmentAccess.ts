/**
 * Browser-only lookup of the server coordinates used to load attachments.
 *
 * The shared shell runs in both builds. On the desktop, attachments resolve
 * locally through `createAssetResolver` (Tauri's `asset:` protocol), so this
 * returns `null` immediately. In the browser build `invoke` is aliased to the
 * HTTP bridge, whose `attachment_server_info` case returns the signed-in
 * session's server origin and access token (refreshing it when needed).
 */
import { invoke, isTauri } from '@tauri-apps/api/core';

import {
  normalizeAttachmentServerInfo,
  type AttachmentServerInfo,
} from './attachmentUrl';

/** Fetch the server attachment coordinates in the browser build. */
export async function fetchAttachmentServerInfo(): Promise<AttachmentServerInfo | null> {
  if (isTauri()) return null;
  try {
    const raw = await invoke<unknown>('attachment_server_info', {});
    return normalizeAttachmentServerInfo(raw);
  } catch {
    return null;
  }
}
