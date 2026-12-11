/**
 * `@tauri-apps/plugin-opener` replacement for the browser build (N70).
 *
 * Web links open in a new tab with `noopener`; local paths cannot be opened
 * from a browser at all, which the shell already treats as an unsupported
 * capability (see the bridge's `open_external` handling).
 */

export async function openUrl(url: string): Promise<void> {
  if (typeof window === 'undefined') return;
  if (!/^(https?:|mailto:|tel:)/i.test(url)) {
    throw {
      code: 'INVALID_QUERY',
      message: '浏览器只能打开网页链接。',
    };
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

export async function openPath(path: string): Promise<void> {
  throw {
    code: 'INVALID_QUERY',
    message: `浏览器无法打开本地文件（${path}），请在桌面端使用该功能。`,
  };
}