/**
 * Mermaid diagram renderer (N27, optional).
 *
 * Mermaid is a very large dependency, so it is only `import()`-ed the first time
 * a diagram block is actually rendered. Nothing here imports it statically.
 */
import { createLazyLoader } from '../lazy';
import { announceSizeHint, buildFallback, ensureOptionalStyles } from './dom';
import type { RenderStatus } from './types';

/** Rough size label shown in the first-load hint. */
export const MERMAID_SIZE_HINT = '约 1.1 MB（gzip 后约 400 KB）';

/** The slice of Mermaid's API this module relies on. */
export interface MermaidLike {
  initialize(config: Record<string, unknown>): void;
  render(id: string, text: string): Promise<{ svg: string }>;
}

let renderSeq = 0;

/**
 * Pick a built-in Mermaid theme from the active document theme, so the diagram
 * follows the surrounding UI without hard-coding any palette value here.
 */
function currentMermaidTheme(): 'default' | 'dark' {
  try {
    if (typeof document !== 'undefined' && document.documentElement.dataset.theme === 'light') {
      return 'default';
    }
  } catch {
    // Fall through to dark.
  }
  return 'dark';
}

/** Cached lazy loader for Mermaid, initialised once on first use. */
export const mermaidLoader = createLazyLoader<MermaidLike>({
  name: 'Mermaid',
  sizeHint: MERMAID_SIZE_HINT,
  onFirstLoad: ({ name, sizeHint }) => announceSizeHint(name, sizeHint),
  load: async () => {
    const mod = (await import('mermaid')) as unknown as { default?: MermaidLike } & MermaidLike;
    const api = (mod.default ?? mod) as MermaidLike;
    api.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: currentMermaidTheme(),
    });
    return api;
  },
});

/**
 * Render `source` as a Mermaid diagram into `container`. Resolves `rendered` on
 * success or `fallback` (original source shown) if parsing/loading fails —
 * never throws.
 */
export async function renderMermaid(
  container: HTMLElement,
  source: string,
): Promise<RenderStatus> {
  ensureOptionalStyles();
  try {
    const mermaid = await mermaidLoader.load();
    renderSeq += 1;
    const id = `znote-mermaid-${Date.now().toString(36)}-${renderSeq}`;
    const { svg } = await mermaid.render(id, source);
    container.classList.add('znote-optional-mermaid');
    container.innerHTML = svg;
    return 'rendered';
  } catch {
    container.classList.remove('znote-optional-mermaid');
    container.replaceChildren(buildFallback(source, 'Mermaid 图表'));
    return 'fallback';
  }
}
