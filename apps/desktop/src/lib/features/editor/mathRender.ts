/**
 * Shared KaTeX rendering for formula nodes and the live preview.
 *
 * Rendering is delegated entirely to KaTeX (the official open-source TeX
 * renderer, loaded lazily through `katexLoader`): valid and invalid input take
 * the same `katex.renderToString` path, and parse errors are shown using
 * KaTeX's own error output (`throwOnError: false` produces a `.katex-error`
 * span carrying the original source and the parser message). Nothing here
 * parses or lays out TeX itself; only the empty-source placeholder and the
 * async staleness guard live in this module.
 */
import { katexLoader, restoreKatexInlineStyles } from './optional/katex';

/** The placeholder shown for an empty formula source. */
export const EMPTY_MATH_PLACEHOLDER = '输入 LaTeX 公式';

/**
 * Render `source` with KaTeX and paint it into `container`.
 *
 * `current` is checked after the lazy KaTeX load resolves so a slow render
 * can never overwrite newer input. KaTeX's official error mode keeps the
 * source visible in a `.katex-error` span; `container` also receives the
 * `znote-math-error` class for the token-driven error colour.
 */
export async function paintMath(
  container: HTMLElement,
  source: string,
  displayMode: boolean,
  current: () => boolean = () => true,
): Promise<void> {
  if (!current()) return;
  if (source.trim() === '') {
    container.classList.remove('znote-math-error');
    const placeholder = document.createElement('span');
    placeholder.className = 'znote-math-placeholder';
    placeholder.textContent = EMPTY_MATH_PLACEHOLDER;
    container.replaceChildren(placeholder);
    return;
  }
  try {
    const katex = await katexLoader.load();
    if (!current()) return;
    const html = katex.renderToString(source, {
      displayMode,
      throwOnError: false,
      errorColor: 'var(--color-danger)',
      strict: 'ignore',
    });
    container.classList.toggle('znote-math-error', html.includes('katex-error'));
    container.innerHTML = html;
    // Tauri's production CSP carries a style nonce, which makes the browser
    // ignore inline `style="..."` attributes parsed from HTML. KaTeX positions
    // fractions/matrices/limits through exactly those attributes, so apply
    // them through CSSOM to keep KaTeX's own layout intact.
    restoreKatexInlineStyles(container);
  } catch (error) {
    if (!current()) return;
    // Even a loader-level failure falls back to the plain source without
    // crashing the editor.
    container.classList.add('znote-math-error');
    const sourceEl = document.createElement('span');
    sourceEl.className = 'znote-math-error-source';
    sourceEl.textContent = source;
    sourceEl.title = error instanceof Error ? error.message : String(error);
    container.replaceChildren(sourceEl);
  }
}
