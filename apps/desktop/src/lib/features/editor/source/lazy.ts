/**
 * On-demand boundary for the source view (node N15).
 *
 * Nothing may import `SourceMode.svelte` / `SourceEditor.svelte` statically
 * from the first-paint entry points (`main.ts`, `AppShell.svelte`): the mode is
 * only useful once a note is open. The loader below is the sole way in, and it
 * resolves through `import()` so Vite emits the component as its own chunk.
 */
import { createLazyLoader } from '../lazy';

/**
 * Rough download cost of the source view, shown before the first load.
 *
 * That is not the `SourceMode.svelte` chunk alone (~6 KB gzip): entering source
 * mode also pulls the shared Markdown parse/serialize runtime and its other
 * static imports. The figure is the whole static-import closure of the loader
 * entry (gzip of every JS + CSS chunk it reaches, transitively):
 *
 *   `vite build --manifest` → for the manifest entry
 *   `src/lib/features/editor/source/SourceMode.svelte`, gzip each `file`, every
 *   transitive `imports` entry and every `css` file, and sum → ~137 KB gzip
 *   (uncompressed ~350 KB across ~6 chunks).
 */
export const SOURCE_MODE_SIZE_HINT = '约 137 KB（gzip 后）';

/**
 * Rough download cost of the CodeMirror runtime (`@codemirror/state` + `view` +
 * `language` + `lang-markdown`), loaded when the source view first mounts.
 *
 * Measured the same way: the static-import closure of
 * `src/lib/features/editor/source/codemirror.ts` in `vite build --manifest`
 * gzips to ~98 KB (a single ~304 KB chunk plus a small helper).
 */
export const SOURCE_EDITOR_SIZE_HINT = '约 98 KB（gzip 后）';

export const sourceModeLoader = createLazyLoader({
  name: 'Markdown 源码模式',
  sizeHint: SOURCE_MODE_SIZE_HINT,
  load: () => import('./SourceMode.svelte'),
});

export const sourceEditorLoader = createLazyLoader({
  name: 'CodeMirror 源码编辑器',
  sizeHint: SOURCE_EDITOR_SIZE_HINT,
  load: () => import('./codemirror'),
});

/** Load the lazily bundled source-mode component module. */
export function loadSourceMode(): ReturnType<typeof sourceModeLoader.load> {
  return sourceModeLoader.load();
}

/** Load the lazily bundled CodeMirror runtime module. */
export function loadSourceEditor(): ReturnType<typeof sourceEditorLoader.load> {
  return sourceEditorLoader.load();
}
