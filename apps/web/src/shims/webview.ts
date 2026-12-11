/**
 * `@tauri-apps/api/webview` replacement for the browser build (N70).
 *
 * Only referenced as a type by the generated bindings; the runtime class is
 * here so a stray import still resolves when bundling.
 */

export class Webview {
  readonly label = 'main';
}

export function getCurrentWebview(): Webview {
  return new Webview();
}