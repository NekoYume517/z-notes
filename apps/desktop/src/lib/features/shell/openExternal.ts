/**
 * Open attachment cards with the operating system default program (N43 rework).
 *
 * The webview must not use `window.open` for this: Tauri 2's `OnNewWindow`
 * handler defaults to `Deny`, so wry marks the event handled and the packaged
 * app silently does nothing. The supported path is `tauri-plugin-opener`:
 *
 * * `asset:` URLs (and Tauri's Windows `http://asset.localhost/...` spelling)
 *   are decoded back to a filesystem path and opened with `openPath`, so PDF /
 *   audio / video cards reach the user's default application;
 * * every other URL (`https:`, `mailto:`, `tel:`) goes through `openUrl`.
 *
 * The pure URL → path conversion is exported so the contract is unit-tested
 * without a Tauri host.
 */
import { openPath, openUrl } from '@tauri-apps/plugin-opener';

/**
 * Decode a Tauri asset URL into the file path it was created from.
 *
 * `convertFileSrc` produces `http://asset.localhost/<encoded>` on Windows and
 * `asset://localhost/<encoded>` (or `${protocol}://localhost/<encoded>`)
 * elsewhere; both encode the whole absolute path with `encodeURIComponent`.
 * Anything that is not an asset URL returns `null`.
 */
export function assetUrlToFilePath(url: string): string | null {
  const raw = (url ?? '').trim();
  if (raw.length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  const protocol = parsed.protocol.toLowerCase();
  const isAsset =
    protocol === 'asset:' ||
    ((protocol === 'http:' || protocol === 'https:') &&
      parsed.hostname.toLowerCase() === 'asset.localhost');
  if (!isAsset) return null;
  // Strip the single separator the URL parser adds in front of the encoded
  // path; the path itself may begin with an encoded slash (`%2F` on POSIX) and
  // that one must survive decoding.
  const encoded = parsed.pathname.replace(/^\/+/, '');
  if (encoded.length === 0) return null;
  try {
    const decoded = decodeURIComponent(encoded);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * Open `url` through the OS. Asset URLs resolve to their file path; everything
 * else is treated as a URL. Rejects so the caller can surface the failure.
 */
export async function openExternal(url: string): Promise<void> {
  const filePath = assetUrlToFilePath(url);
  if (filePath !== null) {
    await openPath(filePath);
    return;
  }
  await openUrl(url);
}
