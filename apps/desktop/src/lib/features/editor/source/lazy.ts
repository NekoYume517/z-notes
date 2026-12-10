/**
 * On-demand boundary for the source view (node N15).
 *
 * Nothing may import `SourceMode.svelte` / `SourceEditor.svelte` statically
 * from the first-paint entry points (`main.ts`, `AppShell.svelte`): the mode is
 * only useful once a note is open. The loader below is the sole way in, and it
 * resolves through `import()` so Vite emits the component as its own chunk.
 */
import { createLazyLoader } from '../lazy';

/** Rough cost of the component chunk, shown before the first load. */
export const SOURCE_MODE_SIZE_HINT = '约 40 KB';

/**
 * Rough cost of the CodeMirror runtime (`@codemirror/state` + `view` +
 * `language` + `lang-markdown`), loaded when the source view first mounts.
 */
export const SOURCE_EDITOR_SIZE_HINT = '约 70 KB';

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
