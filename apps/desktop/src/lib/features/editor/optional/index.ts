/**
 * Public entry point for the N27 optional renderers.
 *
 * Consumers (a node view, a preview pane, …) hand a block's language and source
 * to `renderOptionalBlock`. If the language is not one this layer owns, it
 * returns `null` and the caller renders the block itself. If it is math or a
 * diagram, the matching heavy package is imported on demand — first use only —
 * with a size hint, and any failure quietly degrades to the original source.
 *
 * Nothing imported here pulls KaTeX or Mermaid eagerly: those live behind
 * `import()` inside their own modules.
 */
import { renderMath } from './katex';
import { renderMermaid } from './mermaid';
import type { BlockKind, OptionalBlockInput, RenderStatus } from './types';

export type { BlockKind, OptionalBlockInput, RenderStatus } from './types';
export { KATEX_SIZE_HINT, katexLoader, renderMath, type KatexLike } from './katex';
export {
  MERMAID_SIZE_HINT,
  mermaidLoader,
  renderMermaid,
  type MermaidLike,
} from './mermaid';
export { buildFallback, ensureOptionalStyles } from './dom';

/** Language aliases that map onto each optional kind. */
const MATH_LANGUAGES = new Set(['math', 'katex', 'tex', 'latex']);
const MERMAID_LANGUAGES = new Set(['mermaid', 'mmd']);

/**
 * Map a fenced-code language to the optional kind it belongs to, or `null` if
 * this layer does not own it. Only the first token is considered, so
 * `mermaid title="x"` and `math` alike resolve.
 */
export function classifyBlock(language?: string | null): BlockKind | null {
  if (!language) return null;
  const lang = language.trim().toLowerCase().split(/\s+/)[0];
  if (!lang) return null;
  if (MERMAID_LANGUAGES.has(lang)) return 'mermaid';
  if (MATH_LANGUAGES.has(lang)) return 'math';
  return null;
}

/**
 * Render a block into `container` when its language is owned by this layer.
 * Returns the render status, or `null` when the block is not optional (the
 * caller should render it normally).
 */
export async function renderOptionalBlock(
  container: HTMLElement,
  input: OptionalBlockInput,
): Promise<RenderStatus | null> {
  const kind = classifyBlock(input.language);
  if (kind === 'mermaid') return renderMermaid(container, input.source);
  if (kind === 'math') return renderMath(container, input.source, { displayMode: true });
  return null;
}
