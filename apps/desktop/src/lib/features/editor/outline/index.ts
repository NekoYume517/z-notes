/**
 * Public surface of the outline + word-count panels (node N15).
 *
 * The panels themselves are lazy; their data helpers are pure and safe to use
 * from the host's document-change handler.
 */
export {
  buildOutlineTree,
  clampHeadingLevel,
  extractHeadings,
  flattenOutline,
  outlineContainsId,
  outlineOf,
  type OutlineHeading,
  type OutlineItem,
  type OutlineRow,
} from './headings';
export {
  createOutlineTracker,
  pickActiveHeading,
  scrollToHeading,
  type HeadingOffset,
  type HeadingScrollTarget,
  type OutlineTracker,
  type OutlineTrackerOptions,
  type TrackedHeading,
} from './active';
export {
  countDocument,
  countText,
  formatNumber,
  formatWordCount,
  type WordCount,
} from './word-count';
export {
  loadOutlinePanel,
  loadWordCount,
  OUTLINE_SIZE_HINT,
  outlinePanelLoader,
  WORD_COUNT_SIZE_HINT,
  wordCountLoader,
} from './lazy';
