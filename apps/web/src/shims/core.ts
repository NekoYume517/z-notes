/**
 * `@tauri-apps/api/core` replacement for the browser build (N70).
 *
 * The generated bindings import `invoke` and `convertFileSrc` from this module.
 * In the desktop build the same specifier resolves to Tauri's real package; in
 * the web build Vite aliases it here, which is the whole platform switch.
 */

import { invoke as bridgeInvoke } from '../lib/bridge';

export type InvokeOptions = Record<string, unknown>;

/** Mirrors Tauri's invoke: command name plus the argument object. */
export function invoke<T>(
  command: string,
  args?: Record<string, unknown>,
  _options?: InvokeOptions,
): Promise<T> {
  return bridgeInvoke<T>(command, args);
}

/**
 * Attachment URLs: the browser cannot read a local `asset:` path, so the value
 * is returned unchanged and the attachment UI degrades to its browser copy.
 */
export function convertFileSrc(path: string, _protocol = 'asset'): string {
  return path;
}
export function isTauri(): boolean {
  return false;
}
