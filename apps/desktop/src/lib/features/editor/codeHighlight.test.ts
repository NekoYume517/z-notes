import { afterEach, describe, expect, it } from 'vitest';
import { EditorState } from 'prosemirror-state';

import {
  HIGHLIGHT_CHUNK_CHARS,
  PROGRESSIVE_CODE_THRESHOLD,
  buildHighlightChunks,
  clearCodeHighlightCache,
  codeHighlightKey,
  codeHighlightPlugin,
  highlightCodeRanges,
  markCodeBlockNear,
  setCodeHighlightLazyGating,
  type CodeTokenRange,
} from './codeHighlight';
import { editorSchema } from './schema';

function tokenFor(ranges: readonly CodeTokenRange[], code: string, text: string): CodeTokenRange {
  const found = ranges.find((range) => code.slice(range.from, range.to) === text);
  if (!found) throw new Error(`missing token ${JSON.stringify(text)}`);
  return found;
}

function hasClass(ranges: readonly CodeTokenRange[], code: string, text: string, cls: string): boolean {
  return ranges.some(
    (range) =>
      code.slice(range.from, range.to) === text && range.classes.includes(cls),
  );
}

afterEach(() => {
  clearCodeHighlightCache();
  setCodeHighlightLazyGating(false);
});

describe('highlightCodeRanges', () => {
  it('classifies JavaScript tokens with distinct highlight classes', () => {
    const code = 'const x = "hi"; // note\nfunction f(a) { return 42; }\n';
    const ranges = highlightCodeRanges(code, 'js');
    expect(hasClass(ranges, code, 'const', 'hljs-keyword')).toBe(true);
    expect(hasClass(ranges, code, '"hi"', 'hljs-string')).toBe(true);
    expect(hasClass(ranges, code, '// note', 'hljs-comment')).toBe(true);
    expect(hasClass(ranges, code, 'f', 'hljs-title')).toBe(true);
    expect(hasClass(ranges, code, '42', 'hljs-number')).toBe(true);
    expect(tokenFor(ranges, code, 'f').classes).toContain('function_');
  });

  it('uses language-specific grammars for Python, TypeScript, HTML, CSS and JSON', () => {
    const python = 'def greet(name):\n    # note\n    return "hi"\n';
    const pyRanges = highlightCodeRanges(python, 'python');
    expect(hasClass(pyRanges, python, 'def', 'hljs-keyword')).toBe(true);
    expect(hasClass(pyRanges, python, 'greet', 'hljs-title')).toBe(true);
    expect(hasClass(pyRanges, python, '# note', 'hljs-comment')).toBe(true);
    expect(hasClass(pyRanges, python, '"hi"', 'hljs-string')).toBe(true);
    expect(hasClass(pyRanges, python, 'name', 'hljs-params')).toBe(true);

    const ts = 'type User = { name: string };\nconst u: User = { name: "a" };\n';
    const tsRanges = highlightCodeRanges(ts, 'ts');
    expect(hasClass(tsRanges, ts, 'type', 'hljs-keyword')).toBe(true);
    expect(hasClass(tsRanges, ts, 'User', 'hljs-title')).toBe(true);
    expect(hasClass(tsRanges, ts, 'string', 'hljs-built_in') || hasClass(tsRanges, ts, 'string', 'hljs-keyword')).toBe(true);
    expect(hasClass(tsRanges, ts, '"a"', 'hljs-string')).toBe(true);

    const html = '<div class="x">text &amp; more</div>';
    const htmlRanges = highlightCodeRanges(html, 'html');
    expect(hasClass(htmlRanges, html, 'div', 'hljs-name')).toBe(true);
    expect(hasClass(htmlRanges, html, 'class', 'hljs-attr')).toBe(true);
    expect(hasClass(htmlRanges, html, '"x"', 'hljs-string')).toBe(true);
    expect(hasClass(htmlRanges, html, '&amp;', 'hljs-symbol')).toBe(true);

    const css = 'body { color: red; content: "x"; }';
    const cssRanges = highlightCodeRanges(css, 'css');
    expect(hasClass(cssRanges, css, 'body', 'hljs-selector-tag')).toBe(true);
    expect(hasClass(cssRanges, css, 'color', 'hljs-attribute')).toBe(true);
    expect(hasClass(cssRanges, css, '"x"', 'hljs-string')).toBe(true);

    const json = '{"a": 1, "b": "x"}';
    const jsonRanges = highlightCodeRanges(json, 'json');
    expect(hasClass(jsonRanges, json, '"a"', 'hljs-attr')).toBe(true);
    expect(hasClass(jsonRanges, json, '1', 'hljs-number')).toBe(true);
    expect(hasClass(jsonRanges, json, '"x"', 'hljs-string')).toBe(true);
  });

  it('resolves aliases and keeps offsets exact through HTML entities', () => {
    const code = 'const s = "<tag>&amp;</tag>";\n';
    const jsAlias = highlightCodeRanges(code, 'javascript');
    expect(jsAlias).toEqual(highlightCodeRanges(code, 'js'));
    for (const range of jsAlias) {
      expect(range.from).toBeGreaterThanOrEqual(0);
      expect(range.to).toBeLessThanOrEqual(code.length);
      expect(range.to).toBeGreaterThan(range.from);
      expect(range.classes.length).toBeGreaterThan(0);
    }
    const stringRange = tokenFor(jsAlias, code, '"<tag>&amp;</tag>"');
    expect(stringRange.classes).toContain('hljs-string');

    const html = '<div title="&lt;x&gt;">&amp;</div>';
    const htmlRanges = highlightCodeRanges(html, 'html');
    expect(hasClass(htmlRanges, html, 'title', 'hljs-attr')).toBe(true);
    // Nested highlight.js spans keep their own colour class instead of also
    // inheriting the outer `.hljs-tag` class (which would win CSS order).
    const attrToken = tokenFor(htmlRanges, html, 'title');
    expect(attrToken.classes).toContain('hljs-attr');
    expect(attrToken.classes).not.toContain('hljs-tag');
    // Entities are decoded by the DOM before offsets are measured, so the
    // nested highlight.js spans still slice the original text exactly.
    expect(hasClass(htmlRanges, html, '&lt;', 'hljs-symbol')).toBe(true);
    expect(hasClass(htmlRanges, html, '&lt;', 'hljs-string')).toBe(false);
    expect(hasClass(htmlRanges, html, 'x', 'hljs-string')).toBe(true);
    expect(hasClass(htmlRanges, html, '&amp;', 'hljs-symbol')).toBe(true);
  });

  it('returns ranges in ascending non-overlapping order', () => {
    const code = 'function greet(name) {\n  return `hi ${name}`; // note\n}\n';
    const ranges = highlightCodeRanges(code, 'js');
    let previousEnd = -1;
    for (const range of ranges) {
      expect(range.from).toBeGreaterThanOrEqual(previousEnd);
      expect(range.to).toBeGreaterThan(range.from);
      previousEnd = range.to;
    }
    // Reassembling covered runs yields a prefix of the original text at the
    // exact offsets (no entity/encoding drift).
    for (const range of ranges) {
      expect(code.slice(range.from, range.to).length).toBe(range.to - range.from);
    }
  });

  it('returns nothing for plain text, empty code and unknown custom languages', () => {
    expect(highlightCodeRanges('const x = 1;', '')).toEqual([]);
    expect(highlightCodeRanges('const x = 1;', 'text')).toEqual([]);
    expect(highlightCodeRanges('', 'js')).toEqual([]);
    expect(highlightCodeRanges('let x = 1;', 'my-lang')).toEqual([]);
    expect(highlightCodeRanges('foo bar', null)).toEqual([]);
  });

  it('memoizes identical code/language pairs until cleared', () => {
    const code = 'const x = 1;';
    const first = highlightCodeRanges(code, 'js');
    expect(highlightCodeRanges(code, 'js')).toBe(first);
    clearCodeHighlightCache();
    const next = highlightCodeRanges(code, 'js');
    expect(next).not.toBe(first);
    expect(next).toEqual(first);
  });
});

describe('codeHighlightPlugin', () => {
  it('installs inline decorations for code blocks and refreshes on language change', () => {
    const code = 'const x = 1;';
    const doc = editorSchema.nodes.doc.create(null, [
      editorSchema.nodes.code_block.create({ params: 'js', fence: '```' }, [
        editorSchema.text(code),
      ]),
    ]);
    const state = EditorState.create({
      schema: editorSchema,
      doc,
      plugins: [codeHighlightPlugin],
    });
    const initial = codeHighlightKey.getState(state);
    expect(initial).toBeDefined();
    const classesOf = (deco: unknown): string =>
      String(
        (deco as { type?: { attrs?: { class?: unknown } } }).type?.attrs?.class ?? '',
      );
    const found = initial!.find(1, 1 + code.length);
    expect(found.some((deco) => classesOf(deco).includes('hljs-keyword'))).toBe(true);

    const next = state.apply(
      state.tr.setNodeMarkup(0, undefined, { params: 'python', fence: '```' }),
    );
    const refreshed = codeHighlightKey.getState(next)!;
    const nextFound = refreshed.find(1, 1 + code.length);
    expect(nextFound.some((deco) => classesOf(deco).includes('hljs-keyword'))).toBe(false);
  });

  it('skips highlighting offscreen code blocks until they enter the near-viewport band', async () => {
    const code = 'const offscreen = 42;';
    const doc = editorSchema.nodes.doc.create(null, [
      editorSchema.nodes.code_block.create({ params: 'js', fence: '```' }, [
        editorSchema.text(code),
      ]),
    ]);
    setCodeHighlightLazyGating(true);
    let state = EditorState.create({ schema: editorSchema, doc, plugins: [codeHighlightPlugin] });
    const classesOf = (deco: unknown): string =>
      String((deco as { type?: { attrs?: { class?: unknown } } }).type?.attrs?.class ?? '');
    expect(codeHighlightKey.getState(state)!.find(1, 1 + code.length)).toHaveLength(0);

    const view = {
      get state() {
        return state;
      },
      dispatch(tr: import('prosemirror-state').Transaction) {
        state = state.apply(tr);
      },
    } as unknown as import('prosemirror-view').EditorView;
    markCodeBlockNear(0, view);
    await Promise.resolve();
    await Promise.resolve();
    const highlighted = codeHighlightKey.getState(state)!.find(1, 1 + code.length);
    expect(highlighted.some((deco) => classesOf(deco).includes('hljs-keyword'))).toBe(true);
    // The refresh transaction is meta-only and stays out of undo history.
    expect(state.doc.eq(doc)).toBe(true);
  });
});

describe('progressive highlighting for huge code blocks', () => {
  it('splits code into contiguous line-aligned chunks', () => {
    const code = Array.from({ length: 400 }, (_, i) => `const value_${i} = compute(${i});`).join('\n');
    const chunks = buildHighlightChunks(code, 500);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks[0].start).toBe(0);
    expect(chunks[chunks.length - 1].end).toBe(code.length);
    for (let i = 0; i < chunks.length; i += 1) {
      expect(chunks[i].end).toBeGreaterThan(chunks[i].start);
      if (i > 0) expect(chunks[i].start).toBe(chunks[i - 1].end);
      if (i < chunks.length - 1) expect(code[chunks[i].end - 1]).toBe('\n');
      expect(chunks[i].end - chunks[i].start).toBeLessThanOrEqual(Math.max(500, 80));
    }
    expect(HIGHLIGHT_CHUNK_CHARS).toBeGreaterThan(0);
  });

  it('highlights only the first chunk synchronously for huge blocks', () => {
    const lines = Array.from({ length: 1200 }, (_, i) => `const value_${i} = compute(${i}, "payload");`);
    const code = lines.join('\n');
    expect(code.length).toBeGreaterThan(PROGRESSIVE_CODE_THRESHOLD);
    const doc = editorSchema.nodes.doc.create(null, [
      editorSchema.nodes.code_block.create({ params: 'js', fence: '```' }, [editorSchema.text(code)]),
    ]);
    const state = EditorState.create({ schema: editorSchema, doc, plugins: [codeHighlightPlugin] });
    const decos = codeHighlightKey.getState(state)!;
    const found = decos.find(1, 1 + code.length);
    expect(found.length).toBeGreaterThan(0);
    // Full synchronous highlight would produce ~3 decorations per source line.
    expect(found.length).toBeLessThan(lines.length * 2);
    const lastConstant = code.lastIndexOf('const');
    expect(decos.find(1 + lastConstant, 1 + lastConstant + 5)).toHaveLength(0);
  });
});
