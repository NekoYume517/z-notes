import { describe, expect, it } from 'vitest';

import {
  CODE_LANGUAGE_PRESETS,
  customLanguageCandidate,
  filterLanguagePresets,
  findLanguagePreset,
  highlightLanguageFor,
  isPlainTextLanguage,
  languageFromParams,
  languageLabel,
  normalizeCustomLanguage,
  paramsWithLanguage,
} from './codeLanguages';

describe('code language presets', () => {
  it('covers the common presets with unique ids', () => {
    const ids = CODE_LANGUAGE_PRESETS.map((preset) => preset.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of [
      '',
      'js',
      'ts',
      'python',
      'html',
      'css',
      'json',
      'bash',
      'sql',
      'markdown',
      'yaml',
      'java',
      'go',
      'rust',
      'c',
      'cpp',
      'csharp',
      'php',
      'ruby',
      'swift',
      'kotlin',
      'diff',
    ]) {
      expect(ids).toContain(id);
    }
    expect(CODE_LANGUAGE_PRESETS.find((preset) => preset.id === 'js')?.label).toBe('JavaScript');
    expect(CODE_LANGUAGE_PRESETS[0]).toMatchObject({ id: '', label: '纯文本' });
  });

  it('resolves ids, labels and aliases case-insensitively', () => {
    expect(findLanguagePreset('py')?.id).toBe('python');
    expect(findLanguagePreset('JAVASCRIPT')?.id).toBe('js');
    expect(findLanguagePreset('c++')?.id).toBe('cpp');
    expect(findLanguagePreset('c#')?.id).toBe('csharp');
    expect(findLanguagePreset('shell')?.id).toBe('bash');
    expect(findLanguagePreset('md')?.id).toBe('markdown');
    expect(findLanguagePreset('text')?.id).toBe('');
    expect(findLanguagePreset('')).toMatchObject({ id: '', label: '纯文本' });
    expect(findLanguagePreset('my-lang')).toBeUndefined();
  });

  it('reads the first fence token and preserves extra params when writing', () => {
    expect(languageFromParams('ts title="a"')).toBe('ts');
    expect(languageFromParams('  py  ')).toBe('py');
    expect(languageFromParams('')).toBe('');
    expect(languageFromParams(null)).toBe('');

    expect(paramsWithLanguage('ts title="a"', 'python')).toBe('python title="a"');
    expect(paramsWithLanguage('js', '')).toBe('');
    expect(paramsWithLanguage('ts  title="a"', '')).toBe('title="a"');
    expect(paramsWithLanguage('', 'rust')).toBe('rust');
    expect(paramsWithLanguage('js', '  My Lang  ')).toBe('My-Lang');
  });

  it('normalizes custom language input to one safe fence token', () => {
    expect(normalizeCustomLanguage('  `my-lang`  ')).toBe('my-lang');
    expect(normalizeCustomLanguage('My   Lang\nName')).toBe('My-Lang-Name');
    expect(normalizeCustomLanguage('``')).toBe('');
    expect(normalizeCustomLanguage('')).toBe('');
    expect(normalizeCustomLanguage(null)).toBe('');
  });

  it('derives display labels and highlight languages', () => {
    expect(languageLabel('')).toBe('纯文本');
    expect(languageLabel('text')).toBe('纯文本');
    expect(languageLabel('py')).toBe('Python');
    expect(languageLabel('javascript')).toBe('JavaScript');
    expect(languageLabel('my-lang')).toBe('my-lang');

    expect(isPlainTextLanguage('')).toBe(true);
    expect(isPlainTextLanguage('text')).toBe(true);
    expect(isPlainTextLanguage('js')).toBe(false);
    expect(isPlainTextLanguage('my-lang')).toBe(false);

    expect(highlightLanguageFor('py')).toBe('python');
    expect(highlightLanguageFor('jsx')).toBe('js');
    expect(highlightLanguageFor('my-lang')).toBe('my-lang');
    expect(highlightLanguageFor('')).toBe('');
  });

  it('filters presets and puts an exact match first', () => {
    expect(filterLanguagePresets('')).toBe(CODE_LANGUAGE_PRESETS);
    expect(filterLanguagePresets('script').map((p) => p.id)).toEqual(
      expect.arrayContaining(['js', 'ts']),
    );
    const javaMatches = filterLanguagePresets('java');
    expect(javaMatches[0].id).toBe('java');
    expect(javaMatches.map((p) => p.id)).toContain('js');
    expect(filterLanguagePresets('c++').map((p) => p.id)).toEqual(['cpp']);
    expect(filterLanguagePresets('zzz')).toEqual([]);
  });

  it('offers a custom type only when the query is not an exact preset', () => {
    expect(customLanguageCandidate('')).toBeNull();
    expect(customLanguageCandidate('js')).toBeNull();
    expect(customLanguageCandidate('Python')).toBeNull();
    expect(customLanguageCandidate('my-lang')).toBe('my-lang');
    expect(customLanguageCandidate('My Lang')).toBe('My-Lang');
    expect(customLanguageCandidate('script')).toBe('script');
    expect(customLanguageCandidate('``')).toBeNull();
  });
});
