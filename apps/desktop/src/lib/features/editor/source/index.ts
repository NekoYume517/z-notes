/**
 * Public surface of the Markdown source mode (node N15).
 *
 * Hosts import the pure pieces from here and mount the component through
 * {@link loadSourceMode} (or `<SourceMode>` once they own the lazy chunk).
 */
export {
  docToSourceMarkdown,
  editorDocToSourceMarkdown,
  sourceMarkdownToEditorDoc,
  type EditorDocResult,
  type MarkdownResult,
  type SourceIssue,
  type SourceIssueKind,
} from './convert';
export { createSourceSession, type SourceModeState, type SourceSession } from './session';
export { loadSourceMode, sourceModeLoader, SOURCE_MODE_SIZE_HINT } from './lazy';
