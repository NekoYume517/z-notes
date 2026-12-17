/**
 * Code block language presets and fence-info helpers.
 *
 * The code block node stores the raw Markdown fence info in `attrs.params`
 * (e.g. `ts title="a"`). The first whitespace-separated token is the language;
 * everything after it is preserved when the user picks another language from
 * the code block header.
 *
 * Pure logic only: no DOM or ProseMirror imports, so the language menu and the
 * Markdown round-trip can be unit-tested without mounting the editor.
 */

export interface CodeLanguagePreset {
  /** Token written into the Markdown fence (`''` = plain text). */
  id: string;
  /** Human label shown in the code block header and language menu. */
  label: string;
  /** Other fence tokens that resolve to this preset when read back. */
  aliases: readonly string[];
}

/** Common languages offered in the code block header menu, in display order. */
export const CODE_LANGUAGE_PRESETS: readonly CodeLanguagePreset[] = [
  { id: '', label: '纯文本', aliases: ['text', 'plaintext', 'plain', 'txt'] },
  { id: 'js', label: 'JavaScript', aliases: ['javascript', 'mjs', 'cjs', 'jsx'] },
  { id: 'ts', label: 'TypeScript', aliases: ['typescript', 'mts', 'cts', 'tsx'] },
  { id: 'python', label: 'Python', aliases: ['py', 'python3'] },
  { id: 'html', label: 'HTML', aliases: ['htm', 'xml', 'xhtml', 'svg'] },
  { id: 'css', label: 'CSS', aliases: [] },
  { id: 'json', label: 'JSON', aliases: [] },
  { id: 'bash', label: 'Shell / Bash', aliases: ['sh', 'shell', 'zsh'] },
  { id: 'sql', label: 'SQL', aliases: [] },
  { id: 'markdown', label: 'Markdown', aliases: ['md', 'mkd', 'mkdown'] },
  { id: 'yaml', label: 'YAML', aliases: ['yml'] },
  { id: 'java', label: 'Java', aliases: [] },
  { id: 'go', label: 'Go', aliases: ['golang'] },
  { id: 'rust', label: 'Rust', aliases: ['rs'] },
  { id: 'c', label: 'C', aliases: [] },
  { id: 'cpp', label: 'C++', aliases: ['c++', 'cc', 'cxx', 'hpp'] },
  { id: 'csharp', label: 'C#', aliases: ['c#', 'cs'] },
  { id: 'php', label: 'PHP', aliases: [] },
  { id: 'ruby', label: 'Ruby', aliases: ['rb'] },
  { id: 'swift', label: 'Swift', aliases: [] },
  { id: 'kotlin', label: 'Kotlin', aliases: ['kt', 'kts'] },
  { id: 'diff', label: 'Diff', aliases: ['patch'] },
  { id: 'lua', label: 'Lua', aliases: [] },
];

export const PLAIN_TEXT_LABEL = '纯文本';

/** The first whitespace-separated token of a Markdown fence info string. */
export function languageFromParams(params: string | null | undefined): string {
  const trimmed = String(params ?? '').trim();
  if (trimmed === '') return '';
  return trimmed.split(/\s+/, 1)[0] ?? '';
}

/** Remove characters that cannot live in a single fence-info token. */
export function normalizeCustomLanguage(value: string | null | undefined): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/`/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 40);
}

/**
 * Replace the language token in a fence info string while preserving any
 * extra tokens after it (`ts title="a"` → `python title="a"`).
 */
export function paramsWithLanguage(
  params: string | null | undefined,
  language: string | null | undefined,
): string {
  const trimmed = String(params ?? '').trim();
  const rest = trimmed === '' ? '' : trimmed.replace(/^\S+\s*/, '').trim();
  const lang = normalizeCustomLanguage(language);
  return [lang, rest].filter((part) => part !== '').join(' ');
}

function matchesPreset(preset: CodeLanguagePreset, value: string): boolean {
  const needle = value.trim().toLowerCase();
  if (needle === '') return preset.id === '';
  return (
    preset.id.toLowerCase() === needle ||
    preset.label.toLowerCase() === needle ||
    preset.aliases.some((alias) => alias.toLowerCase() === needle)
  );
}

/** Resolve a fence token / alias / preset label to its preset, if known. */
export function findLanguagePreset(
  language: string | null | undefined,
): CodeLanguagePreset | undefined {
  const value = String(language ?? '').trim();
  return CODE_LANGUAGE_PRESETS.find((preset) => matchesPreset(preset, value));
}

/** Display label for a fence token: preset label, custom token, or 纯文本. */
export function languageLabel(language: string | null | undefined): string {
  const value = String(language ?? '').trim();
  if (value === '') return PLAIN_TEXT_LABEL;
  return findLanguagePreset(value)?.label ?? value;
}

/** Whether a fence token is plain text (no syntax highlighting). */
export function isPlainTextLanguage(language: string | null | undefined): boolean {
  const value = String(language ?? '').trim();
  if (value === '') return true;
  const preset = findLanguagePreset(value);
  return preset !== undefined && preset.id === '';
}

/**
 * Language token handed to highlight.js. Known presets/aliases normalize to
 * their preset id; custom tokens are passed through unchanged so registered
 * aliases (e.g. `objectivec`) still highlight and unknown ones fall back to
 * plain text in the highlighter.
 */
export function highlightLanguageFor(language: string | null | undefined): string {
  const value = String(language ?? '').trim();
  if (value === '') return '';
  const preset = findLanguagePreset(value);
  return preset ? preset.id : value;
}

/**
 * Filter presets by a search query (label, id or alias substring). An exact
 * id/label/alias match moves to the front so Enter picks what the user typed.
 */
export function filterLanguagePresets(
  query: string | null | undefined,
): readonly CodeLanguagePreset[] {
  const needle = String(query ?? '').trim().toLowerCase();
  if (needle === '') return CODE_LANGUAGE_PRESETS;
  const matches = CODE_LANGUAGE_PRESETS.filter((preset) =>
    [preset.id, preset.label, ...preset.aliases].some((value) =>
      value.toLowerCase().includes(needle),
    ),
  );
  const exact = findLanguagePreset(needle);
  if (exact && matches.includes(exact)) {
    return [exact, ...matches.filter((preset) => preset !== exact)];
  }
  return matches;
}

/**
 * Custom-language choice for a search query: the normalized token when the
 * query does not already exactly match a preset (id, label or alias).
 */
export function customLanguageCandidate(query: string | null | undefined): string | null {
  const raw = String(query ?? '').trim();
  const normalized = normalizeCustomLanguage(raw);
  if (normalized === '') return null;
  if (raw !== '' && findLanguagePreset(raw) !== undefined) return null;
  return normalized;
}
