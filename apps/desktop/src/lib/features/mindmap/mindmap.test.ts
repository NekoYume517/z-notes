import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { detectNoteMode, fromNote, hasBodyBeyondHeadings } from './fromNote';
import { toNote } from './toNote';
import { buildThemeConfig, type ThemeTokens } from './theme';
import type { MindMapNode } from './types';

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = resolve(here, '../../../..');

/* -------------------------------------------------------------------------- */
/* fromNote: Markdown -> simple-mind-map tree                                  */
/* -------------------------------------------------------------------------- */

describe('fromNote (headings)', () => {
  it('produces the library node shape ({ data: { text }, children })', () => {
    const tree = fromNote('# A\n## B\n');
    expect(tree).toEqual({ data: { text: 'A' }, children: [{ data: { text: 'B' }, children: [] }] });
    expect(typeof tree.data.text).toBe('string');
    expect(Array.isArray(tree.children)).toBe(true);
  });

  it('nests headings by level and keeps same-level headings as siblings', () => {
    const tree = fromNote('# 项目\n\n## 目标\n### 关键结果\n## 计划\n');
    expect(tree.data.text).toBe('项目');
    expect(tree.children.map((n) => n.data.text)).toEqual(['目标', '计划']);
    expect(tree.children[0].children.map((n) => n.data.text)).toEqual(['关键结果']);
  });

  it('uses an explicit title as the root and nests all headings beneath it', () => {
    const tree = fromNote('# 一\n## 二\n', { title: '我的笔记' });
    expect(tree.data.text).toBe('我的笔记');
    expect(tree.children.map((n) => n.data.text)).toEqual(['一']);
    expect(tree.children[0].children.map((n) => n.data.text)).toEqual(['二']);
  });

  it('ignores headings inside fenced code blocks', () => {
    const tree = fromNote('# A\n```\n# not a heading\n```\n## B\n');
    expect(tree.children.map((n) => n.data.text)).toEqual(['B']);
  });
});

describe('fromNote (list)', () => {
  it('nests a title + top-level unordered list by indentation', () => {
    const tree = fromNote('# 清单\n- 水果\n  - 苹果\n  - 香蕉\n- 蔬菜\n  - 胡萝卜\n');
    expect(tree.data.text).toBe('清单');
    expect(tree.children.map((n) => n.data.text)).toEqual(['水果', '蔬菜']);
    expect(tree.children[0].children.map((n) => n.data.text)).toEqual(['苹果', '香蕉']);
    expect(tree.children[1].children.map((n) => n.data.text)).toEqual(['胡萝卜']);
  });

  it('accepts a bare list and falls back to a default root label', () => {
    const tree = fromNote('- a\n- b\n');
    expect(tree.data.text).toBe('思维导图');
    expect(tree.children.map((n) => n.data.text)).toEqual(['a', 'b']);
  });
});

describe('detectNoteMode', () => {
  it('picks headings, list, or the single-root fallback', () => {
    expect(detectNoteMode('# A\n## B\n')).toBe('headings');
    expect(detectNoteMode('# 清单\n- a\n- b\n')).toBe('list');
    expect(detectNoteMode('- a\n- b\n')).toBe('list');
    expect(detectNoteMode('只有一段正文')).toBe('headings');
  });

  it('honours an explicit mode', () => {
    expect(detectNoteMode('# A\n- b\n', 'headings')).toBe('headings');
    expect(detectNoteMode('# A\n## B\n', 'list')).toBe('list');
  });
});

describe('fromNote fallbacks', () => {
  it('handles an empty note', () => {
    expect(fromNote('').data.text).toBe('思维导图');
    expect(fromNote('', { title: '未命名' }).data.text).toBe('未命名');
    expect(fromNote('   \n\n').children).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* hasBodyBeyondHeadings: guard that keeps editing safe (N75 rework)           */
/* -------------------------------------------------------------------------- */

describe('hasBodyBeyondHeadings', () => {
  it('treats a pure heading outline as editable (no body)', () => {
    expect(hasBodyBeyondHeadings('# 项目\n## 目标\n### 关键结果\n')).toBe(false);
    expect(hasBodyBeyondHeadings('# 只有标题\n\n## 二级\n')).toBe(false);
    expect(hasBodyBeyondHeadings('')).toBe(false);
    expect(hasBodyBeyondHeadings('   \n\n')).toBe(false);
  });

  it('flags a note with prose under a heading', () => {
    expect(hasBodyBeyondHeadings('# 标题\n\n这里是正文段落。\n')).toBe(true);
  });

  it('flags lists, quotes and tables as body content', () => {
    expect(hasBodyBeyondHeadings('# 清单\n- 项目一\n- 项目二\n')).toBe(true);
    expect(hasBodyBeyondHeadings('# 引用\n> 一句引用\n')).toBe(true);
    expect(hasBodyBeyondHeadings('# 表格\n| a | b |\n| - | - |\n| 1 | 2 |\n')).toBe(true);
  });

  it('flags fenced code as body even when empty', () => {
    expect(hasBodyBeyondHeadings('# 代码\n```\nconst x = 1;\n```\n')).toBe(true);
    expect(hasBodyBeyondHeadings('# 空代码块\n```\n```\n')).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* toNote: simple-mind-map tree -> Markdown                                    */
/* -------------------------------------------------------------------------- */

describe('toNote', () => {
  it('serializes a tree to heading lines (default style)', () => {
    const tree = fromNote('# 项目\n## 目标\n### 关键结果\n## 计划\n');
    expect(toNote(tree)).toBe('# 项目\n## 目标\n### 关键结果\n## 计划\n');
  });

  it('serializes to a title + nested unordered list', () => {
    const tree = fromNote('# 清单\n- 水果\n  - 苹果\n- 蔬菜\n');
    expect(toNote(tree, { style: 'list' })).toBe('# 清单\n- 水果\n  - 苹果\n- 蔬菜\n');
  });

  it('honours an explicit EOL', () => {
    const tree = fromNote('# A\n## B\n');
    expect(toNote(tree, { eol: '\r\n' })).toBe('# A\r\n## B\r\n');
  });

  it('flattens rich-text HTML node labels to plain text', () => {
    const tree: MindMapNode = { data: { text: '<p>你好<br>世界</p>' }, children: [] };
    expect(toNote(tree)).toBe('# 你好 世界\n');
  });
});

/* -------------------------------------------------------------------------- */
/* Round-trips: Markdown -> tree -> Markdown -> tree stays stable             */
/* -------------------------------------------------------------------------- */

describe('round-trip', () => {
  it('heading notes survive tree -> markdown -> tree unchanged', () => {
    const markdown = '# 项目\n\n## 目标\n### 关键结果\n## 计划\n';
    const tree = fromNote(markdown);
    const emitted = toNote(tree);
    expect(emitted).toBe('# 项目\n## 目标\n### 关键结果\n## 计划\n');
    expect(fromNote(emitted)).toEqual(tree);
    expect(toNote(fromNote(emitted))).toBe(emitted);
  });

  it('list notes survive in list style', () => {
    const markdown = '# 清单\n- 水果\n  - 苹果\n  - 香蕉\n- 蔬菜\n';
    expect(detectNoteMode(markdown)).toBe('list');
    const tree = fromNote(markdown);
    const emitted = toNote(tree, { style: 'list' });
    expect(emitted).toBe(markdown);
    expect(fromNote(emitted)).toEqual(tree);
  });
});

/* -------------------------------------------------------------------------- */
/* Theme mapping fits the N40 tokens                                           */
/* -------------------------------------------------------------------------- */

describe('buildThemeConfig', () => {
  it('maps token colors onto the library theme fields', () => {
    const tokens: ThemeTokens = {
      background: '#0d0d0f',
      surface: '#161618',
      text: '#e6e6e8',
      textMuted: '#8a8a90',
      accent: '#3b82f6',
      accentContrast: '#ffffff',
      border: '#2a2a2e',
      line: '#3a3a40',
    };
    const config = buildThemeConfig(tokens) as {
      backgroundColor: string;
      lineColor: string;
      root: { fillColor: string; color: string };
      second: { fillColor: string; color: string; borderColor: string };
    };
    expect(config.backgroundColor).toBe('#0d0d0f');
    expect(config.lineColor).toBe('#3a3a40');
    expect(config.root.fillColor).toBe('#3b82f6');
    expect(config.root.color).toBe('#ffffff');
    expect(config.second.fillColor).toBe('#161618');
    expect(config.second.borderColor).toBe('#2a2a2e');
  });
});

/* -------------------------------------------------------------------------- */
/* Read-only guard: the map must be able to refuse edits (N75 rework)          */
/* -------------------------------------------------------------------------- */

describe('MindMap readonly mode', () => {
  const componentSource = readFileSync(join(here, 'MindMap.svelte'), 'utf8');

  it('accepts a readonly prop and forwards it to the library', () => {
    expect(componentSource).toContain('readonly');
    expect(componentSource).toContain('readonly: readonly');
    // It must not hard-disable readonly: editable outline notes still write back.
    expect(componentSource).not.toContain('readonly: false');
  });
});

/* -------------------------------------------------------------------------- */
/* Lazy-loading contract: simple-mind-map stays out of the first-paint bundle  */
/* -------------------------------------------------------------------------- */

describe('lazy loading', () => {
  const componentSource = readFileSync(join(here, 'MindMap.svelte'), 'utf8');

  it('loads simple-mind-map (and plugins) via dynamic import()', () => {
    expect(componentSource).toMatch(/import\(\s*['"]simple-mind-map['"]\s*\)/);
    expect(componentSource).toMatch(/import\(\s*['"]simple-mind-map\/src\/plugins\//);
  });

  it('has no static import from simple-mind-map', () => {
    const staticLibImport = /^\s*import\s+(?!type\b)[^;]*from\s+['"]simple-mind-map(?:\/[^'"]*)?['"]/m;
    expect(componentSource).not.toMatch(staticLibImport);
  });

  it('is not referenced by the first-paint entry (main.ts / index.html)', () => {
    const mainSource = readFileSync(join(desktopRoot, 'src/main.ts'), 'utf8');
    const indexHtml = readFileSync(join(desktopRoot, 'index.html'), 'utf8');
    for (const source of [mainSource, indexHtml]) {
      expect(source).not.toContain('simple-mind-map');
      expect(source).not.toContain('features/mindmap');
    }
  });

  it('depends on the real simple-mind-map package', () => {
    const pkg = JSON.parse(readFileSync(join(desktopRoot, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.['simple-mind-map']).toBeTruthy();
    const installed = JSON.parse(
      readFileSync(join(desktopRoot, 'node_modules/simple-mind-map/package.json'), 'utf8'),
    ) as { name: string; version: string };
    expect(installed.name).toBe('simple-mind-map');
    expect(installed.version).toMatch(/^\d+\.\d+\.\d+/);
  });
});
