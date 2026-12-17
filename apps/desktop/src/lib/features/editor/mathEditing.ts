/**
 * Pure textarea editing helpers for the LaTeX math editor: bracket/brace
 * pairing, pair deleting and the state shape used by the textarea (value +
 * selection). Kept DOM-free for unit tests.
 */

export interface LatexTextState {
  value: string;
  start: number;
  end: number;
}

const OPEN_TO_CLOSE: Readonly<Record<string, string>> = {
  '(': ')',
  '[': ']',
  '{': '}',
};

const CLOSERS = new Set<string>([')', ']', '}']);

/**
 * Handle one typed ASCII character in a math source textarea.
 *
 * - opening `(` `[` `{` with no selection inserts `()`, `[]`, `{}` and puts
 *   the caret between them;
 * - with a selection it wraps the selected text and keeps it selected;
 * - typing a closer that already follows the caret moves past it instead of
 *   duplicating it.
 *
 * Returns `null` when the character should be handled by the browser default.
 */
export function applyLatexPairInput(
  state: LatexTextState,
  text: string,
): LatexTextState | null {
  if (text.length !== 1) return null;
  const { value } = state;
  const start = Math.max(0, Math.min(value.length, state.start));
  const end = Math.max(start, Math.min(value.length, state.end));
  const collapsed = start === end;
  const nextChar = value[start];
  const closer = OPEN_TO_CLOSE[text];

  if (collapsed && CLOSERS.has(text) && nextChar === text) {
    return { value, start: start + 1, end: start + 1 };
  }
  if (closer !== undefined) {
    if (!collapsed) {
      const selected = value.slice(start, end);
      const next = value.slice(0, start) + text + selected + closer + value.slice(end);
      return { value: next, start: start + 1, end: end + 1 };
    }
    const next = value.slice(0, start) + text + closer + value.slice(end);
    return { value: next, start: start + 1, end: start + 1 };
  }
  return null;
}

/**
 * Delete an empty auto-inserted bracket pair in one Backspace press.
 * Returns `null` for ordinary Backspace so the textarea handles it natively.
 */
export function applyLatexBackspace(state: LatexTextState): LatexTextState | null {
  const { value } = state;
  const start = Math.max(0, Math.min(value.length, state.start));
  const end = Math.max(start, Math.min(value.length, state.end));
  if (start !== end || start === 0 || start >= value.length) return null;
  const before = value[start - 1];
  const after = value[start];
  if (OPEN_TO_CLOSE[before] !== after) return null;
  const next = value.slice(0, start - 1) + value.slice(start + 1);
  return { value: next, start: start - 1, end: start - 1 };
}

/** Insert plain text at the selection (used for Tab indentation). */
export function insertLatexText(state: LatexTextState, text: string): LatexTextState {
  const { value } = state;
  const start = Math.max(0, Math.min(value.length, state.start));
  const end = Math.max(start, Math.min(value.length, state.end));
  const next = value.slice(0, start) + text + value.slice(end);
  const position = start + text.length;
  return { value: next, start: position, end: position };
}
