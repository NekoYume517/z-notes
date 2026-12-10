/**
 * On-demand boundary for the outline and word-count panels (node N15).
 *
 * Both components are only meaningful once a note is open, so they are reached
 * exclusively through `import()`; the first-paint entry points must never
 * import them statically.
 */
import { createLazyLoader } from '../lazy';

export const OUTLINE_SIZE_HINT = '约 6 KB';
export const WORD_COUNT_SIZE_HINT = '约 3 KB';

export const outlinePanelLoader = createLazyLoader({
  name: '大纲面板',
  sizeHint: OUTLINE_SIZE_HINT,
  load: () => import('./OutlinePanel.svelte'),
});

export const wordCountLoader = createLazyLoader({
  name: '字数统计',
  sizeHint: WORD_COUNT_SIZE_HINT,
  load: () => import('./WordCount.svelte'),
});

/** Load the lazily bundled outline panel component module. */
export function loadOutlinePanel(): ReturnType<typeof outlinePanelLoader.load> {
  return outlinePanelLoader.load();
}

/** Load the lazily bundled word-count component module. */
export function loadWordCount(): ReturnType<typeof wordCountLoader.load> {
  return wordCountLoader.load();
}
