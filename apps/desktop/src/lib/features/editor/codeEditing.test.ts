import { describe, expect, it } from 'vitest';
import { EditorState, TextSelection, type Transaction } from 'prosemirror-state';

import {
  backspaceInCodeBlock,
  codeBlockContext,
  codeTextInput,
  enterInCodeBlock,
  indentCodeBlockLines,
  indentUnitForLanguage,
} from './codeEditing';
import { editorSchema } from './schema';

function makeState(
  text: string,
  params = 'js',
  from = text.length,
  to = from,
): EditorState {
  const block = editorSchema.nodes.code_block.create(
    { params, fence: '```' },
    text ? [editorSchema.text(text)] : [],
  );
  const doc = editorSchema.nodes.doc.create(null, [block]);
  const base = EditorState.create({ schema: editorSchema, doc });
  return base.apply(
    base.tr.setSelection(TextSelection.create(base.doc, 1 + from, 1 + to)),
  );
}

function paragraphState(text: string, from = text.length, to = from): EditorState {
  const doc = editorSchema.nodes.doc.create(null, [
    editorSchema.nodes.paragraph.create(null, text ? [editorSchema.text(text)] : []),
  ]);
  const base = EditorState.create({ schema: editorSchema, doc });
  return base.apply(
    base.tr.setSelection(TextSelection.create(base.doc, 1 + from, 1 + to)),
  );
}

function applied(state: EditorState, tr: Transaction | null): EditorState {
  if (!tr) throw new Error('expected a transaction');
  return state.apply(tr);
}

function textOf(state: EditorState): string {
  return state.doc.firstChild?.textContent ?? '';
}

function caretOffset(state: EditorState): number {
  return state.selection.from - 1;
}

describe('code editing context and indent units', () => {
  it('uses 4 spaces for Python and 2 spaces for other languages/custom types', () => {
    expect(indentUnitForLanguage('python')).toBe('    ');
    expect(indentUnitForLanguage('py')).toBe('    ');
    expect(indentUnitForLanguage('js')).toBe('  ');
    expect(indentUnitForLanguage('yaml')).toBe('  ');
    expect(indentUnitForLanguage('my-lang')).toBe('  ');
    expect(indentUnitForLanguage('')).toBe('  ');
  });

  it('only resolves contexts inside one code block', () => {
    const ctx = codeBlockContext(makeState('abc', 'js', 1));
    expect(ctx?.text).toBe('abc');
    expect(ctx?.language).toBe('js');
    expect(ctx?.fromOffset).toBe(1);
    expect(codeBlockContext(paragraphState('abc'))).toBeNull();
  });
});

describe('Enter auto-indent', () => {
  it('keeps the current line indentation when the line does not open a block', () => {
    const state = makeState('  const x = 1', 'js');
    let tr: Transaction | undefined;
    expect(enterInCodeBlock(state, (next) => (tr = next))).toBe(true);
    const next = applied(state, tr ?? null);
    expect(textOf(next)).toBe('  const x = 1\n  ');
    expect(caretOffset(next)).toBe(textOf(next).length);

    const plain = makeState('x', 'js');
    let plainTr: Transaction | undefined;
    expect(enterInCodeBlock(plain, (next) => (plainTr = next))).toBe(true);
    expect(textOf(applied(plain, plainTr ?? null))).toBe('x\n');
  });

  it('adds one indent level after {, [, ( and Python/YAML colons/case labels', () => {
    for (const [line, params, expected] of [
      ['if (x) {', 'js', 'if (x) {\n  '],
      ['const a = [', 'js', 'const a = [\n  '],
      ['call(', 'js', 'call(\n  '],
      ['def f():', 'python', 'def f():\n    '],
      ['key:', 'yaml', 'key:\n  '],
      ['  case 1:', 'js', '  case 1:\n    '],
      ['  default:', 'ts', '  default:\n    '],
      ['if true; then', 'bash', 'if true; then\n  '],
    ] as const) {
      const state = makeState(line, params);
      let tr: Transaction | undefined;
      expect(enterInCodeBlock(state, (next) => (tr = next))).toBe(true);
      const next = applied(state, tr ?? null);
      expect(textOf(next), line).toBe(expected);
      expect(caretOffset(next)).toBe(expected.length);
    }
  });

  it('dedents one level after Python control-flow statements', () => {
    for (const [line, expected] of [
      ['def f():\n    if x:\n        return 1', 'def f():\n    if x:\n        return 1\n    '],
      ['    break', '    break\n'],
      ['        return', '        return\n    '],
      ['        continue', '        continue\n    '],
      ['        raise Error()', '        raise Error()\n    '],
      ['        pass', '        pass\n    '],
      ['\t\treturn', '\t\treturn\n\t'],
      ['  return', '  return\n'],
    ] as const) {
      const state = makeState(line, 'python');
      let tr: Transaction | undefined;
      expect(enterInCodeBlock(state, (next) => (tr = next))).toBe(true);
      const next = applied(state, tr ?? null);
      expect(textOf(next), line).toBe(expected);
      expect(caretOffset(next)).toBe(expected.length);
    }

    // Only whole control-flow keywords trigger the dedent.
    const identifier = makeState('    returnValue = 1', 'python');
    let identifierTr: Transaction | undefined;
    expect(enterInCodeBlock(identifier, (next) => (identifierTr = next))).toBe(true);
    expect(textOf(applied(identifier, identifierTr ?? null))).toBe(
      '    returnValue = 1\n    ',
    );

    // Python aliases resolve to the same preset.
    const alias = makeState('    return 1', 'py');
    let aliasTr: Transaction | undefined;
    expect(enterInCodeBlock(alias, (next) => (aliasTr = next))).toBe(true);
    expect(textOf(applied(alias, aliasTr ?? null))).toBe('    return 1\n');

    // Other languages keep their indentation after return/break.
    const js = makeState('  return x', 'js');
    let jsTr: Transaction | undefined;
    expect(enterInCodeBlock(js, (next) => (jsTr = next))).toBe(true);
    expect(textOf(applied(js, jsTr ?? null))).toBe('  return x\n  ');

    // Python's colon-opened blocks still indent as before.
    const colon = makeState('def f():', 'python');
    let colonTr: Transaction | undefined;
    expect(enterInCodeBlock(colon, (next) => (colonTr = next))).toBe(true);
    expect(textOf(applied(colon, colonTr ?? null))).toBe('def f():\n    ');
  });

  it('splits an empty bracket pair into three lines with the closer aligned', () => {
    const state = makeState('if (x) {}', 'js', 8);
    let tr: Transaction | undefined;
    expect(enterInCodeBlock(state, (next) => (tr = next))).toBe(true);
    const next = applied(state, tr ?? null);
    expect(textOf(next)).toBe('if (x) {\n  \n}');
    expect(caretOffset(next)).toBe('if (x) {\n  '.length);

    const indented = makeState('  if (x) {}', 'js', 10);
    let indentedTr: Transaction | undefined;
    expect(enterInCodeBlock(indented, (next) => (indentedTr = next))).toBe(true);
    const indentedNext = applied(indented, indentedTr ?? null);
    expect(textOf(indentedNext)).toBe('  if (x) {\n    \n  }');
    expect(caretOffset(indentedNext)).toBe('  if (x) {\n    '.length);
  });

  it('replaces a selection with a newline and the line indentation', () => {
    const state = makeState('  abc def', 'js', 2, 6);
    let tr: Transaction | undefined;
    expect(enterInCodeBlock(state, (next) => (tr = next))).toBe(true);
    const next = applied(state, tr ?? null);
    expect(textOf(next)).toBe('  \n  def');
    expect(caretOffset(next)).toBe(5);
  });

  it('does nothing outside code blocks', () => {
    expect(enterInCodeBlock(paragraphState('let x'))).toBe(false);
  });
});

describe('Tab / Shift-Tab line indentation', () => {
  it('inserts one indent unit at a collapsed caret', () => {
    const state = makeState('const x', 'js', 0);
    const next = applied(state, indentCodeBlockLines(state, 1));
    expect(textOf(next)).toBe('  const x');
    expect(caretOffset(next)).toBe(2);

    const python = makeState('def', 'python', 0);
    const pythonNext = applied(python, indentCodeBlockLines(python, 1));
    expect(textOf(pythonNext)).toBe('    def');
  });

  it('indents every touched line and excludes a line that only starts at selection end', () => {
    const state = makeState('a\nb\nc', 'js', 0, 3);
    const next = applied(state, indentCodeBlockLines(state, 1));
    expect(textOf(next)).toBe('  a\n  b\nc');
    expect(next.selection.from - 1).toBe(2);
    expect(next.selection.to - 1).toBe(7);

    const atLineStart = makeState('a\nb\nc', 'js', 0, 4);
    const atLineStartNext = applied(atLineStart, indentCodeBlockLines(atLineStart, 1));
    expect(textOf(atLineStartNext)).toBe('  a\n  b\nc');
  });

  it('outdents lines by up to one level, including tabs and short runs', () => {
    const state = makeState('  a\n    b\nc', 'js', 0, 8);
    const next = applied(state, indentCodeBlockLines(state, -1));
    expect(textOf(next)).toBe('a\n  b\nc');

    const python = makeState('        a\n  b', 'python', 0, 13);
    const pythonNext = applied(python, indentCodeBlockLines(python, -1));
    expect(textOf(pythonNext)).toBe('    a\nb');

    const tabbed = makeState('\ta', 'js', 0);
    const tabbedNext = applied(tabbed, indentCodeBlockLines(tabbed, -1));
    expect(textOf(tabbedNext)).toBe('a');
  });

  it('returns null for Shift-Tab when the line has no indentation', () => {
    const state = makeState('abc', 'js', 1);
    expect(indentCodeBlockLines(state, -1)).toBeNull();
  });

  it('does nothing outside code blocks', () => {
    expect(indentCodeBlockLines(paragraphState('abc'), 1)).toBeNull();
  });
});

describe('bracket and quote pairing', () => {
  it('auto-closes brackets and quotes with the caret between them', () => {
    for (const [typed, inserted] of [
      ['(', '()'],
      ['[', '[]'],
      ['{', '{}'],
      ['"', '""'],
      ["'", "''"],
      ['`', '``'],
    ] as const) {
      const state = makeState('', 'js', 0);
      const next = applied(state, codeTextInput(state, 1, 1, typed));
      expect(textOf(next), typed).toBe(inserted);
      expect(caretOffset(next)).toBe(1);
    }
  });

  it('pairs only before end-of-line, semicolons and opening brackets', () => {
    // End of block, end of line, trailing whitespace, semicolon, opening brackets.
    for (const [text, offset, typed, expected, caret] of [
      ['', 0, '(', '()', 1],
      ['abc', 3, '(', 'abc()', 4],
      ['abc   ', 3, '(', 'abc()   ', 4],
      ['x\n', 1, '(', 'x()\n', 2],
      [';', 0, '(', '();', 1],
      ['(', 0, '(', '()(', 1],
      ['[', 0, '{', '{}[', 1],
      ['{', 0, '(', '(){', 1],
      [';', 0, '"', '"";', 1],
      ['', 0, "'", "''", 1],
      ['', 0, '`', '``', 1],
    ] as const) {
      const state = makeState(text, 'js', offset);
      const next = applied(state, codeTextInput(state, 1 + offset, 1 + offset, typed));
      expect(textOf(next), `${typed} before ${JSON.stringify(text.slice(offset))}`).toBe(expected);
      expect(caretOffset(next), typed).toBe(caret);
    }

    // Closers, commas, words, quotes and operators insert only the typed char.
    for (const [right, typed] of [
      [')', '('],
      [']', '['],
      ['}', '{'],
      [',', '('],
      ['x', '('],
      [')', '"'],
      [',', "'"],
      ['+', '('],
    ] as const) {
      const state = makeState(right, 'js', 0);
      expect(
        codeTextInput(state, 1, 1, typed),
        `${typed} before ${right}`,
      ).toBeNull();
    }

    // Inserting the single character gives the expected text when the right
    // side is already a closer (no duplicate pair).
    const beforeCloser = makeState(')', 'js', 0);
    expect(codeTextInput(beforeCloser, 1, 1, '(')).toBeNull();
  });

  it('does not pair quotes inside or before word characters (don\'t)', () => {
    const word = makeState('don', 'js', 3);
    expect(codeTextInput(word, 4, 4, "'")).toBeNull();
    const beforeWord = makeState('foo', 'js', 0);
    expect(codeTextInput(beforeWord, 1, 1, '"')).toBeNull();
    // A bracket before a word also inserts only itself now.
    const bracket = makeState('foo', 'js', 0);
    expect(codeTextInput(bracket, 1, 1, '(')).toBeNull();
  });

  it('wraps a selection with the typed pair and keeps the inner text selected', () => {
    const state = makeState('abc', 'js', 0, 3);
    let tr: Transaction | null = null;
    tr = codeTextInput(state, 1, 4, '(');
    const next = applied(state, tr);
    expect(textOf(next)).toBe('(abc)');
    expect(next.selection.from - 1).toBe(1);
    expect(next.selection.to - 1).toBe(4);
  });

  it('skips over an existing closing bracket or quote', () => {
    const state = makeState('()', 'js', 1);
    const tr = codeTextInput(state, 2, 2, ')');
    const next = applied(state, tr);
    expect(textOf(next)).toBe('()');
    expect(caretOffset(next)).toBe(2);

    const quotes = makeState('""', 'js', 1);
    const quoteNext = applied(quotes, codeTextInput(quotes, 2, 2, '"'));
    expect(textOf(quoteNext)).toBe('""');
    expect(caretOffset(quoteNext)).toBe(2);
  });

  it('dedents a whitespace-only line when a closing bracket is typed on it', () => {
    const state = makeState('if (x) {\n    ', 'js', 13);
    const next = applied(state, codeTextInput(state, 14, 14, '}'));
    expect(textOf(next)).toBe('if (x) {\n  }');
    expect(caretOffset(next)).toBe('if (x) {\n  }'.length);
  });

  it('is ignored outside code blocks', () => {
    const state = paragraphState('text', 0);
    expect(codeTextInput(state, 1, 1, '(')).toBeNull();
  });
});

describe('Backspace pairing and smart indent', () => {
  it('deletes an empty auto-inserted pair in one Backspace', () => {
    const state = makeState('f()', 'js', 2);
    const next = applied(state, backspaceInCodeBlock(state));
    expect(textOf(next)).toBe('f');
    expect(caretOffset(next)).toBe(1);

    const quotes = makeState('""', 'js', 1);
    const quoteNext = applied(quotes, backspaceInCodeBlock(quotes));
    expect(textOf(quoteNext)).toBe('');
    expect(caretOffset(quoteNext)).toBe(0);
  });

  it('removes up to one indent level from leading whitespace', () => {
    const python = makeState('      x', 'python', 6);
    const pythonNext = applied(python, backspaceInCodeBlock(python));
    expect(textOf(pythonNext)).toBe('  x');
    expect(caretOffset(pythonNext)).toBe(2);

    const js = makeState('    x', 'js', 4);
    const jsNext = applied(js, backspaceInCodeBlock(js));
    expect(textOf(jsNext)).toBe('  x');
    expect(caretOffset(jsNext)).toBe(2);

    const tab = makeState('\tx', 'js', 1);
    const tabNext = applied(tab, backspaceInCodeBlock(tab));
    expect(textOf(tabNext)).toBe('x');
  });

  it('returns null for ordinary Backspace', () => {
    const state = makeState('abc', 'js', 2);
    expect(backspaceInCodeBlock(state)).toBeNull();
    expect(backspaceInCodeBlock(paragraphState('()', 1))).toBeNull();
  });
});
