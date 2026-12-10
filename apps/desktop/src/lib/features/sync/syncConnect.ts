/**
 * Connection-form logic for the sync settings dialog (N83).
 *
 * Kept free of Svelte and Tauri so the validation rules are unit-tested without
 * a WebView. `SyncConnectDialog.svelte` is a thin binding over this module.
 *
 * The server only accepts `ws://` / `wss://` URLs, so a typo is caught before a
 * session is started and the previous configuration is left alone. The token is
 * required but never trimmed into the URL by this module — the backend keeps it
 * in memory only.
 */

/** What the user typed into the connect form. */
export interface ConnectInput {
  serverUrl: string;
  token: string;
}

/** A trimmed copy of the form values, ready to send to `sync_connect`. */
export function normalizeConnectInput(serverUrl: string, token: string): ConnectInput {
  return { serverUrl: serverUrl.trim(), token: token.trim() };
}

/**
 * Validate the form. Returns a human message for the first problem, or `null`
 * when the input is acceptable.
 *
 * Rules mirror the backend's own checks so a rejection is explained up front:
 * non-empty `ws://`/`wss://` URL with a host, and a non-empty token.
 */
export function validateConnectInput(serverUrl: string, token: string): string | null {
  const { serverUrl: url, token: key } = normalizeConnectInput(serverUrl, token);
  if (!url) {
    return '请填写同步服务器地址';
  }
  if (!/^wss?:\/\//i.test(url)) {
    return '服务器地址需以 ws:// 或 wss:// 开头';
  }
  // Whatever follows the scheme must contain a host (not just a slash).
  const authority = url.replace(/^wss?:\/\//i, '').split(/[/?#]/, 1)[0];
  if (!authority) {
    return '服务器地址缺少主机名';
  }
  if (!key) {
    return '请填写访问令牌';
  }
  return null;
}
