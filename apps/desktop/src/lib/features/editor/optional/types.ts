/**
 * Shared types for the N27 optional renderers (KaTeX / Mermaid).
 */

/** The two heavyweight, lazily-loaded content kinds the editor understands. */
export type BlockKind = 'math' | 'mermaid';

/**
 * Outcome of a render attempt:
 *  - `rendered` — the heavy module loaded and produced output;
 *  - `fallback` — the module (or the render) failed and the original source was
 *    shown instead, so nothing is ever lost.
 */
export type RenderStatus = 'rendered' | 'fallback';

/** A block the optional layer can try to render, identified by code language. */
export interface OptionalBlockInput {
  /** The fenced-code language, e.g. `mermaid`, `math`, `latex`, `tex`. */
  language?: string | null;
  /** The raw block source. */
  source: string;
}
