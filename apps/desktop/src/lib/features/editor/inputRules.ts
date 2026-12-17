/**
 * Markdown input rules for the rich editor (N95).
 *
 * Typing a block-level Markdown trigger at the start of a line converts it as
 * you type — `# ` … `###### ` → heading, `- ` / `* ` → bullet list, `1. ` →
 * ordered list, `> ` → quote, ```` ``` ```` → code block, `---` → rule,
 * `- [ ] ` / `- [x] ` (or `[ ] ` / `[x] ` in an empty bullet item) → task list
 * — without leaving the rich surface. This is implemented as a
 * `handleTextInput` handler rather than the `prosemirror-inputrules` package:
 * the rules are small, we already own the schema, and staying dependency-free
 * keeps the editor's chunk small.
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
import type { Node as PMNode } from 'prosemirror-model';
import { TextSelection, type EditorState, type Transaction } from 'prosemirror-state';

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
  { re: /^(#{1,6}) $/, target: (m) => `h${m[1].length}` as BlockTarget },
  { re: /^> $/, target: 'quote' },
  { re: /^[-*] $/, target: 'bullet' },
  { re: /^\d+\. $/, target: 'ordered' },
  { re: /^```$/, target: 'code' },
  { re: /^---$/, target: 'hr' },
];

/** The marker left in a freshly-created bullet item after typing `[ ]`/`[x]`. */
const TASK_MARKER_IN_ITEM = /^\[([ xX]?)\]$/;

/** A task marker typed at the start of a plain paragraph (`[ ] ` / `[x] `). */
const TASK_MARKER_LINE = /^\[([ xX]?)\] $/;

/** Place the caret in the first empty textblock at or after `fromPos`. */
function caretIntoFirstEmptyTextblock(tr: Transaction, fromPos: number): void {
  let target = -1;
  tr.doc.nodesBetween(fromPos, tr.doc.content.size, (node, pos) => {
    if (target > -1) return false;
    if (node.isTextblock && node.content.size === 0) {
      target = pos + 1;
      return false;
    }
    return true;
  });
  if (target > -1) {
    try {
      tr.setSelection(TextSelection.near(tr.doc.resolve(target)));
    } catch {
      // Leave the selection alone when the found position is not resolvable.
    }
  }
}

/**
 * Convert the bullet list around a fresh item whose paragraph currently reads
 * `[ ]` / `[x]` into a task list. The marker text is removed from that item
 * and the pending space is never inserted; every item becomes a task item in
 * one transaction.
 */
function taskConversionInBulletItem(
  state: EditorState,
  $from: EditorState['selection']['$from'],
  text: string,
): Transaction | null {
  const parent = $from.parent;
  if (parent.type.name !== 'paragraph') return null;
  const $fromDepth = $from.depth;
  if ($fromDepth < 3) return null;
  const item = $from.node($fromDepth - 1);
  if (item.type.name !== 'list_item') return null;
  const list = $from.node($fromDepth - 2);
  if (list.type.name !== 'bullet_list') return null;
  const before = parent.textBetween(0, $from.parentOffset, '\n', '￼');
  const line = before + text;
  if (!TASK_MARKER_IN_ITEM.test(before)) return null;
  if (text !== ' ') return null;
  if (!/^\[([ xX]?)\] $/.test(line)) return null;
  const checked = /^\[[xX]\]$/.test(before);
  const currentIndex = $from.index($fromDepth - 2);
  const listStart = $from.before($fromDepth - 2);
  const listEnd = $from.after($fromDepth - 2);
  const schema = state.schema;
  const mixedEmptyParagraph = (): PMNode => schema.nodes.paragraph.create();
  const taskItems: PMNode[] = [];
  let index = 0;
  list.forEach((child) => {
    if (child.type.name !== 'list_item') return;
    const blocks: PMNode[] = [];
    child.forEach((block) => blocks.push(block));
    if (index === currentIndex) {
      if (blocks.length === 0) blocks.push(mixedEmptyParagraph());
      else if (blocks[0].isTextblock) {
        // Strip the marker: the whole paragraph was the typed `[ ]`/`[x]`.
        blocks[0] = blocks[0].type.create(blocks[0].attrs, null, blocks[0].marks);
      }
    }
    taskItems.push(schema.nodes.task_item.create({ checked: index === currentIndex && checked }, blocks));
    index += 1;
  });
  if (taskItems.length === 0) return null;
  const taskList = schema.nodes.task_list.create(null, taskItems);
  const tr = state.tr.replaceWith(listStart, listEnd, taskList);
  caretIntoFirstEmptyTextblock(tr, listStart);
  return tr;
}

/** Convert a plain paragraph whose whole line is `[ ] ` / `[x] ` to a task list. */
function taskConversionInParagraph(
  state: EditorState,
  $from: EditorState['selection']['$from'],
  text: string,
): Transaction | null {
  const parent = $from.parent;
  if (parent.type.name !== 'paragraph') return null;
  const before = parent.textBetween(0, $from.parentOffset, '\n', '￼');
  const line = before + text;
  const match = TASK_MARKER_LINE.exec(line);
  if (!match) return null;
  const checked = match[1].toLowerCase() === 'x';
  const schema = state.schema;
  // Inside an existing task item, the marker belongs to that item: clear it
  // and update the checkbox instead of nesting a second task list.
  if ($from.depth >= 2 && $from.node($from.depth - 1).type.name === 'task_item') {
    const item = $from.node($from.depth - 1);
    const itemPos = $from.before($from.depth - 1);
    const start = $from.start();
    const tr = state.tr;
    tr.delete(start, start + parent.content.size);
    tr.setNodeMarkup(itemPos, undefined, { ...item.attrs, checked });
    tr.setSelection(TextSelection.near(tr.doc.resolve(start)));
    return tr;
  }
  const paraPos = $from.before($from.depth);
  const taskList = schema.nodes.task_list.create(
    null,
    schema.nodes.task_item.create({ checked }, [schema.nodes.paragraph.create()]),
  );
  const tr = state.tr.replaceWith(paraPos, paraPos + parent.nodeSize, taskList);
  caretIntoFirstEmptyTextblock(tr, paraPos);
  return tr;
}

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

  // Task list rules take precedence: `- [ ] ` converts through the bullet item
  // the `- ` rule just created, and a bare `[ ] ` works at paragraph start.
  const inTask = taskConversionInBulletItem(state, $from, text);
  if (inTask) return inTask;
  const plainTask = taskConversionInParagraph(state, $from, text);
  if (plainTask) return plainTask;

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

/**
 * `beforeinput`-driven counterpart of {@link markdownTextInput}.
 *
 * Current ProseMirror versions do not always route plain text insertion
 * through `handleTextInput` (the observer can report the mutation as a text
 * change it applies directly), so the real editor also checks the rule
 * against the pending `insertText` data before the DOM mutates. Returns the
 * conversion transaction (to be dispatched after `preventDefault`) or `null`
 * when the input must proceed normally. Composition input is never touched.
 */
export function markdownBeforeInput(
  view: TextInputHost,
  from: number,
  to: number,
  data: string,
  composing = false,
): Transaction | null {
  if (composing || view.composing) return null;
  if (data.length === 0) return null;
  return matchMarkdownInput(view.state, from, to, data);
}
