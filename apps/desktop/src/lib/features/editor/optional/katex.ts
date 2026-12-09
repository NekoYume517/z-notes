/**
 * KaTeX math renderer (N27, optional).
 *
 * KaTeX (JS + its stylesheet) is pulled in through a dynamic `import()` the
 * first time a math block is rendered, and never before. This module only wires
 * the loader and the render call; it does not import `katex` statically, so the
 * first-paint bundle stays free of it.
 */
import { createLazyLoader } from '../lazy';
import { announceSizeHint, buildFallback, ensureOptionalStyles } from './dom';
import type { RenderStatus } from './types';

/** Rough size label shown in the first-load hint. */
export const KATEX_SIZE_HINT = '约 280 KB（gzip 后约 90 KB）';

/** The slice of KaTeX's API this module relies on. */
export interface KatexLike {
  renderToString(source: string, options?: Record<string, unknown>): string;
}

export interface RenderMathOptions {
  /** Display (block) math by default; pass false for inline. */
  displayMode?: boolean;
}

/**
 * Cached lazy loader for KaTeX. The stylesheet is fetched lazily too so the
 * first paint never blocks on KaTeX fonts/CSS; a failure there still lets the
 * JS render, so the CSS import is best-effort.
 */
export const katexLoader = createLazyLoader<KatexLike>({
  name: 'KaTeX',
  sizeHint: KATEX_SIZE_HINT,
  onFirstLoad: ({ name, sizeHint }) => announceSizeHint(name, sizeHint),
  load: async () => {
    try {
      await import('katex/dist/katex.min.css');
    } catch {
      // Styling is optional; rendering still works without the stylesheet.
    }
    const mod = (await import('katex')) as unknown as { default?: KatexLike } & KatexLike;
    return (mod.default ?? mod) as KatexLike;
  },
});

/**
 * Render `source` as math into `container`. Resolves `rendered` on success or
 * `fallback` (original source shown) if the module/render fails — never throws.
 */
export async function renderMath(
  container: HTMLElement,
  source: string,
  options: RenderMathOptions = {},
): Promise<RenderStatus> {
  ensureOptionalStyles();
  try {
    const katex = await katexLoader.load();
    const html = katex.renderToString(source, {
      displayMode: options.displayMode ?? true,
      throwOnError: false,
      output: 'html',
    });
    container.replaceChildren();
    container.classList.add('znote-optional-math');
    container.innerHTML = html;
    return 'rendered';
  } catch {
    container.classList.remove('znote-optional-math');
    container.replaceChildren(buildFallback(source, 'KaTeX 公式'));
    return 'fallback';
  }
}
