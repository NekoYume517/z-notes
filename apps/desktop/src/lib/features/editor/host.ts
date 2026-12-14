/**
 * Lazy entry point for the whole editing surface (N43).
 *
 * The shell must never `import` `Editor.svelte` (and with it ProseMirror,
 * markdown-it and the editor schema) statically: that runtime belongs to a
 * chunk loaded when the first note opens. This module is the single dynamic
 * entry the shell awaits; it also re-exports the pure Markdown <-> editor
 * document bridge and the outline/word-count helpers, so one `import()` gives
 * the shell every 编辑 workflow primitive at once.
 *
 * Module boundary: import this ONLY through `import('../editor/host')` from the
 * shell. A static import from a first-paint module would defeat the split.
 */
export { default as Editor, type EditorHandle } from './Editor';
export {
  editorDocToMarkdown,
  markdownToEditorDoc,
  type ConversionIssue,
  type ConversionResult,
  type MarkdownConversionResult,
} from './md/toEditor';
export {
  buildOutlineTree,
  flattenOutline,
  outlineOf,
  type OutlineHeading,
  type OutlineItem,
  type OutlineRow,
} from './outline/headings';
export { countDocument, type WordCount } from './outline/word-count';
