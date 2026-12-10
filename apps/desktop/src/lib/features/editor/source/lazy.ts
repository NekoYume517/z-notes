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
export const SOURCE_MODE_SIZE_HINT = '约 8 KB';

export const sourceModeLoader = createLazyLoader({
  name: 'Markdown 源码模式',
  sizeHint: SOURCE_MODE_SIZE_HINT,
  load: () => import('./SourceMode.svelte'),
});

/** Load the lazily bundled source-mode component module. */
export function loadSourceMode(): ReturnType<typeof sourceModeLoader.load> {
  return sourceModeLoader.load();
}
