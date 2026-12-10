/**
 * Document statistics (node N15, "大纲与字数").
 *
 * Counting rules, stated once so the UI cannot drift:
 *
 * * **CJK by character** — every Han / Hiragana / Katakana / Hangul code point
 *   is one word ("字"). Punctuation is a character but not a word.
 * * **Latin (and other alphabetic scripts) by word** — a run of letters or
 *   digits is one word; an apostrophe or hyphen *inside* a run keeps it open,
 *   so `don't` and `well-known` each count once, and `2026` counts once.
 * * **`characters`** is every non-whitespace code point: CJK, Latin, digits and
 *   punctuation. `words` is `cjkCharacters + latinWords`.
 * * **Code blocks are excluded** from both numbers and reported separately
 *   (`codeCharacters` / `codeWords`), so a pasted snippet does not inflate the
 *   prose count; inline code is prose and stays counted.
 *
 * Astral characters (emoji, rare CJK extensions) are iterated as whole code
 * points, so a surrogate pair never counts twice.
 */
import type { Node as PMNode } from 'prosemirror-model';

export interface WordCount {
  /** Non-whitespace code points outside code blocks. */
  characters: number;
  /** CJK characters + Latin/alphabetic word runs outside code blocks. */
  words: number;
  cjkCharacters: number;
  latinWords: number;
  /** Characters inside code blocks, counted separately (not in `characters`). */
  codeCharacters: number;
  /** Words inside code blocks, counted separately (not in `words`). */
  codeWords: number;
}

const CJK_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD_CHAR_PATTERN = /[\p{L}\p{N}]/u;
const SPACE_PATTERN = /\s/u;

function isCjk(codePoint: string): boolean {
  return CJK_PATTERN.test(codePoint);
}

function isWordChar(codePoint: string): boolean {
  // CJK is checked first by the caller, so this is effectively "non-CJK letter
  // or digit" in practice.
  return !isCjk(codePoint) && WORD_CHAR_PATTERN.test(codePoint);
}

/** Count one run of text that is already known to be prose (or code). */
function countRun(text: string): Omit<WordCount, 'codeCharacters' | 'codeWords'> {
  let characters = 0;
  let cjkCharacters = 0;
  let latinWords = 0;
  let inWord = false;

  for (const codePoint of text) {
    if (SPACE_PATTERN.test(codePoint)) {
      inWord = false;
      continue;
    }
    characters += 1;
    if (isCjk(codePoint)) {
      cjkCharacters += 1;
      inWord = false;
      continue;
    }
    if (isWordChar(codePoint)) {
      if (!inWord) {
        latinWords += 1;
        inWord = true;
      }
      continue;
    }
    // An apostrophe/hyphen inside a word keeps it together (`don't`,
    // `well-known`); any other punctuation or symbol ends the run.
    if (codePoint === "'" || codePoint === '’' || codePoint === '-') continue;
    inWord = false;
  }

  return {
    characters,
    words: cjkCharacters + latinWords,
    cjkCharacters,
    latinWords,
  };
}

/** Count a plain text string (no code-block separation). */
export function countText(text: string): Omit<WordCount, 'codeCharacters' | 'codeWords'> {
  return countRun(text);
}

/**
 * Split a document into prose and code text (in that order) while preserving
 * word boundaries: a newline is inserted at every block boundary so the last
 * word of one paragraph cannot fuse with the first word of the next.
 */
function splitDocumentText(doc: PMNode): { prose: string; code: string } {
  let prose = '';
  let code = '';

  const visit = (node: PMNode, isRoot: boolean): void => {
    if (node.type.name === 'code_block') {
      code += node.textContent;
      code += '\n';
      return;
    }
    if (node.isText) {
      prose += node.text ?? '';
      return;
    }
    if (node.type.name === 'hard_break') {
      prose += '\n';
      return;
    }
    const block = node.isBlock;
    if (block && !isRoot) prose += '\n';
    node.forEach((child) => visit(child, false));
    if (block && !isRoot) prose += '\n';
  };

  visit(doc, true);
  return { prose, code };
}

/** Count the prose of a document, with code blocks counted separately. */
export function countDocument(doc: PMNode): WordCount {
  const { prose, code } = splitDocumentText(doc);
  const proseCount = countRun(prose);
  const codeCount = countRun(code);
  return {
    ...proseCount,
    codeCharacters: codeCount.characters,
    codeWords: codeCount.words,
  };
}

/** Group thousands deterministically (no locale dependence). */
export function formatNumber(value: number): string {
  const rounded = Math.max(0, Math.trunc(value));
  return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** One-line summary, e.g. `1,234 字符 · 567 词`. */
export function formatWordCount(count: WordCount): string {
  return `${formatNumber(count.characters)} 字符 · ${formatNumber(count.words)} 词`;
}
