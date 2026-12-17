/**
 * Tauri stamps a CSP nonce on its own inline `<style>` in `index.html`. The
 * production CSP carries that nonce, and a browser ignores `'unsafe-inline'` as
 * soon as a nonce is present. CodeMirror injects its base theme through a
 * runtime `<style>` tag (style-mod), so every CodeMirror view must pass the
 * same nonce — otherwise its stylesheet is blocked. Plain browsers/previews
 * have no nonced element and keep the empty nonce, where `'unsafe-inline'`
 * still applies.
 */
export function readCspNonce(doc?: Document): string {
  if (typeof document === 'undefined') return '';
  const holder = (doc ?? document).querySelector<HTMLElement>('style[nonce], script[nonce]');
  return holder?.nonce ?? '';
}
