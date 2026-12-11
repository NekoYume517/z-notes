/**
 * Markdown input rules for the rich editor (N95).
 *
 * Typing a block-level Markdown trigger at the start of a line converts it as
 * you type — `# ` → heading, `- ` / `* ` → bullet list, `1. ` → ordered list,
 * `> ` → quote, ```` ``` ```` → code block, `---` → rule — without leaving the
 * rich surface. This is implemented as a `handleTextInput` handler rather than
 * the `prosemirror-inputrules` package: the rules are small, we already own the
 * schema, and staying dependency-free keeps the editor's chunk small.
 *
 * Design notes:
 *  * Pure core (`matchMarkdownInput`) returns a `Transaction` or `null` and is
 *    unit-tested without a DOM.
 *  * IME safety lives in the thin `markdownTextInput` wrapper: while a
 *    composition is in flight (`view.composing`) it declines every rule, so a
 *    Chinese/Japanese/… commit is inserted verbatim and never re-shaped.
 *  * Undo is untouched: a conversion is one ordinary document transaction, so
 *    the history plugin records it like any other edit.
 */
import type { EditorState, Transaction } from 'prosemirror-state';

import { buildBlockTransform, type BlockTarget } from './blockTransform';

/**
 * The slice of an `EditorView` the handler needs. Typed structurally so the
 * IME guard is testable with a tiny stub (an `EditorView` satisfies it).
 */
export interface TextInputHost {
  readonly composing: boolean;
  readonly state: EditorState;
  dispatch(tr: Transaction): void;
}

/** One block-trigger rule: a regex over the line, and the target it produces. */
interface BlockRule {
  /** Matched against the whole current line (text before caret + typed text). */
  re: RegExp;
  /** Target for a match; a function so the heading level follows the hashes. */
  target: BlockTarget | ((match: RegExpMatchArray) => BlockTarget);
}

/**
 * The block rules, in match order. Only the line that consists solely of the
 * trigger converts, so ordinary prose containing the same characters is never
 * touched. `---` is checked before the `- ` bullet rule would matter, but the
 * bullet rule requires a following space, so the two never collide.
 */
const BLOCK_RULES: readonly BlockRule[] = [
  { re: /^(#{1,3}) $/, target: (m) => `h${m[1].length}` as BlockTarget },
  { re: /^> $/, target: 'quote' },
  { re: /^[-*] $/, target: 'bullet' },
  { re: /^\d+\. $/, target: 'ordered' },
  { re: /^```$/, target: 'code' },
  { re: /^---$/, target: 'hr' },
];

/**
 * Compute the transaction that applies a Markdown input rule, or `null`.
 *
 * `from`/`to`/`text` mirror ProseMirror's `handleTextInput` arguments: the
 * range the browser is about to replace with `text`. A rule only fires for a
 * collapsed caret at the very end of a paragraph whose entire content is the
 * trigger, which is what keeps it from rewriting mid-sentence text.
 */
export function matchMarkdownInput(
  state: EditorState,
  from: number,
  to: number,
  text: string,
): Transaction | null {
  if (from !== to) return null;
  if (text.length === 0) return null;
  const $from = state.doc.resolve(from);
  const parent = $from.parent;
  // Only inside an ordinary paragraph; never rewrite headings, code, etc.
  if (!parent.isTextblock || parent.type.name !== 'paragraph') return null;
  // The caret must sit at the end of the block, and there must be no text after.
  if ($from.parentOffset !== parent.content.size) return null;

  const before = parent.textBetween(0, $from.parentOffset, '\n', '￼');
  const line = before + text;

  for (const rule of BLOCK_RULES) {
    const match = rule.re.exec(line);
    if (!match) continue;
    const target = typeof rule.target === 'function' ? rule.target(match) : rule.target;
    // Delete the trigger that is already in the document (`before`); the pending
    // `text` is never inserted because we take over the input.
    const tr = buildBlockTransform(state, $from.start(), from, target, state.schema);
    if (tr) return tr;
  }
  return null;
}

/**
 * `handleTextInput` implementation. Dispatches a conversion when a rule fires.
 *
 * Guards on `view.composing` so a composition commit is never intercepted.
 */
export function markdownTextInput(
  view: TextInputHost,
  from: number,
  to: number,
  text: string,
): boolean {
  if (view.composing) return false;
  const tr = matchMarkdownInput(view.state, from, to, text);
  if (!tr) return false;
  view.dispatch(tr);
  return true;
}
