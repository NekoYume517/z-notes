/**
 * Language-aware completion candidates for `code_block` editing.
 *
 * Kept as plain data + pure functions: the ProseMirror plugin owns the popup
 * and keyboard handling, while matching/ranking/insertion stays unit-testable.
 * Candidates only exist for the built-in presets; plain text and unknown custom
 * languages simply return no suggestions instead of guessing or throwing.
 */
import type { EditorState, Transaction } from 'prosemirror-state';
import { TextSelection } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';

import { highlightCodeRanges } from './codeHighlight';
import { findLanguagePreset, languageFromParams } from './codeLanguages';

export type CompletionKind = 'keyword' | 'builtin' | 'snippet' | 'property' | 'tag';

export interface CompletionItem {
  /** Text shown in the completion list (also the default inserted text). */
  label: string;
  /** Text inserted when accepted (defaults to `label`). */
  insert?: string;
  /** Caret offset within `insert` after accepting (defaults to its end). */
  cursorOffset?: number;
  /** Short kind shown on the right of the popup row. */
  kind?: CompletionKind;
}

export const COMPLETION_KIND_LABELS: Readonly<Record<CompletionKind, string>> = {
  keyword: '关键字',
  builtin: '内置',
  snippet: '片段',
  property: '属性',
  tag: '标签',
};

export interface CompletionTarget {
  /** Absolute doc position where the current identifier prefix starts. */
  from: number;
  /** Absolute doc position of the caret (end of the prefix). */
  to: number;
  /** The identifier prefix typed so far. */
  prefix: string;
  /** Canonical preset id (`js`, `python`, `css`, …). */
  language: string;
}

const keywords = (...words: string[]): CompletionItem[] =>
  words.map((label) => ({ label, kind: 'keyword' as const }));
const builtins = (...words: string[]): CompletionItem[] =>
  words.map((label) => ({ label, kind: 'builtin' as const }));
const snippets = (
  entries: ReadonlyArray<readonly [label: string, insert: string, cursorOffset?: number]>,
): CompletionItem[] =>
  entries.map(([label, insert, cursorOffset]) => ({
    label,
    insert,
    cursorOffset,
    kind: 'snippet' as const,
  }));
const properties = (entries: ReadonlyArray<string | readonly [label: string, insert: string, cursorOffset?: number]>): CompletionItem[] =>
  entries.map((entry) => {
    if (typeof entry === 'string') {
      const insert = `${entry}: `;
      return { label: entry, insert, cursorOffset: insert.length, kind: 'property' as const };
    }
    const [label, insert, cursorOffset] = entry;
    return { label, insert, cursorOffset, kind: 'property' as const };
  });

const JS_BASE: CompletionItem[] = [
  ...keywords(
    'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
    'debugger', 'default', 'delete', 'do', 'else', 'export', 'extends', 'finally',
    'for', 'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'of',
    'return', 'static', 'super', 'switch', 'this', 'throw', 'try', 'typeof',
    'var', 'void', 'while', 'with', 'yield', 'true', 'false', 'null', 'undefined',
  ),
  ...builtins(
    'console', 'Math', 'JSON', 'Array', 'Object', 'String', 'Number', 'Boolean',
    'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Date', 'RegExp', 'Error',
    'Symbol', 'BigInt', 'parseInt', 'parseFloat', 'setTimeout', 'setInterval',
    'clearTimeout', 'clearInterval', 'fetch',
  ),
  ...snippets([
    ['console.log()', 'console.log()', 12],
    ['function () {}', 'function () {}', 10],
    ['() => {}', '() => {}', 7],
  ]),
];

const HTML_VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'source', 'area', 'base', 'col', 'embed', 'param', 'track', 'wbr']);

const HTML_TAGS = [
  'html', 'head', 'body', 'div', 'span', 'section', 'article', 'header', 'footer',
  'main', 'nav', 'aside', 'p', 'a', 'img', 'ul', 'ol', 'li', 'table', 'thead',
  'tbody', 'tr', 'td', 'th', 'form', 'input', 'button', 'label', 'select', 'option',
  'textarea', 'script', 'style', 'link', 'meta', 'title', 'h1', 'h2', 'h3', 'h4',
  'h5', 'h6', 'br', 'hr', 'pre', 'code', 'strong', 'em', 'video', 'audio', 'canvas',
  'template', 'iframe',
];

const HTML_ATTRS = [
  'class', 'id', 'style', 'href', 'src', 'alt', 'title', 'type', 'name', 'value',
  'placeholder', 'disabled', 'checked', 'selected', 'readonly', 'required',
  'multiple', 'target', 'rel', 'width', 'height', 'action', 'method', 'for',
  'autocomplete', 'data-', 'aria-label',
];

const BOOLEAN_HTML_ATTRS = new Set([
  'disabled', 'checked', 'selected', 'readonly', 'required', 'multiple',
]);

function htmlItems(): CompletionItem[] {
  const tags: CompletionItem[] = HTML_TAGS.map((tag) => {
    if (HTML_VOID_TAGS.has(tag)) {
      const insert = `<${tag}>`;
      return { label: tag, insert, cursorOffset: insert.length - 1, kind: 'tag' as const };
    }
    const insert = `<${tag}></${tag}>`;
    return { label: tag, insert, cursorOffset: tag.length + 2, kind: 'tag' as const };
  });
  const attrs: CompletionItem[] = HTML_ATTRS.map((attr) => {
    if (BOOLEAN_HTML_ATTRS.has(attr)) {
      return { label: attr, kind: 'property' as const };
    }
    if (attr.endsWith('-')) {
      return { label: attr, kind: 'property' as const };
    }
    const insert = `${attr}=""`;
    return {
      label: attr,
      insert,
      cursorOffset: insert.length - 1,
      kind: 'property' as const,
    };
  });
  return [...tags, ...attrs];
}

const CSS_PROPERTIES = [
  'align-items', 'animation', 'background', 'background-color', 'border',
  'border-radius', 'bottom', 'box-shadow', 'color', 'cursor', 'display', 'flex',
  'flex-direction', 'font', 'font-family', 'font-size', 'font-weight', 'gap',
  'grid', 'grid-template-columns', 'height', 'justify-content', 'left',
  'line-height', 'margin', 'max-width', 'min-height', 'min-width', 'opacity',
  'overflow', 'padding', 'position', 'right', 'text-align', 'top', 'transform',
  'transition', 'width', 'z-index',
];

const CSS_VALUES = [
  'absolute', 'auto', 'block', 'bold', 'center', 'column', 'fixed', 'flex',
  'grid', 'hidden', 'inherit', 'inline', 'inline-block', 'italic', 'none',
  'normal', 'pointer', 'relative', 'row', 'scroll', 'space-around',
  'space-between', 'sticky', 'visible', 'wrap',
];

const LANGUAGE_ITEMS: Readonly<Record<string, readonly CompletionItem[]>> = {
  js: JS_BASE,
  ts: [
    ...JS_BASE,
    ...keywords(
      'abstract', 'any', 'as', 'asserts', 'bigint', 'boolean', 'declare', 'enum',
      'implements', 'infer', 'interface', 'is', 'keyof', 'module', 'namespace',
      'never', 'object', 'override', 'private', 'protected', 'public', 'readonly',
      'satisfies', 'string', 'symbol', 'type', 'unique', 'unknown', 'using',
    ),
  ],
  python: [
    ...keywords(
      'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break',
      'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally',
      'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'match',
      'case', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while',
      'with', 'yield',
    ),
    ...builtins(
      'print', 'len', 'range', 'str', 'int', 'float', 'bool', 'list', 'dict',
      'set', 'tuple', 'open', 'enumerate', 'zip', 'sum', 'min', 'max', 'sorted',
      'map', 'filter', 'reversed', 'abs', 'any', 'all', 'input', 'isinstance',
      'super', 'object', 'type',
    ),
    ...snippets([
      ['print()', 'print()', 6],
      ['__main__', 'if __name__ == "__main__":', 29],
    ]),
  ],
  html: htmlItems(),
  css: [
    ...properties(CSS_PROPERTIES),
    ...keywords(...CSS_VALUES),
  ],
  json: keywords('true', 'false', 'null'),
  bash: [
    ...keywords(
      'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while',
      'until', 'case', 'esac', 'function', 'select', 'time', 'coproc',
    ),
    ...builtins(
      'echo', 'printf', 'read', 'cd', 'pwd', 'ls', 'cat', 'grep', 'sed', 'awk',
      'find', 'xargs', 'sort', 'head', 'tail', 'wc', 'mkdir', 'rmdir', 'rm', 'cp',
      'mv', 'touch', 'chmod', 'chown', 'ln', 'curl', 'wget', 'tar', 'gzip', 'unzip',
      'ssh', 'scp', 'git', 'docker', 'export', 'local', 'readonly', 'declare',
      'return', 'exit', 'source', 'alias', 'sudo', 'env',
    ),
  ],
  sql: keywords(
    'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET',
    'DELETE', 'CREATE', 'TABLE', 'ALTER', 'DROP', 'INDEX', 'VIEW', 'JOIN',
    'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS', 'ON', 'AS', 'AND', 'OR',
    'NOT', 'IN', 'LIKE', 'IS', 'NULL', 'ORDER', 'BY', 'GROUP', 'HAVING', 'LIMIT',
    'OFFSET', 'DISTINCT', 'UNION', 'ALL', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END',
    'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'DEFAULT', 'COUNT', 'SUM', 'AVG',
    'MIN', 'MAX', 'ASC', 'DESC', 'EXISTS', 'BETWEEN',
  ),
  markdown: snippets([
    ['h1', '# ', 2],
    ['h2', '## ', 3],
    ['h3', '### ', 4],
    ['bold', '****', 2],
    ['italic', '**', 1],
    ['code', '``', 1],
    ['quote', '> ', 2],
    ['list', '- ', 2],
    ['todo', '- [ ] ', 6],
    ['link', '[]()', 1],
    ['image', '![]()', 2],
    ['hr', '---', 3],
  ]),
  yaml: keywords('true', 'false', 'null', 'yes', 'no', 'on', 'off'),
  java: [
    ...keywords(
      'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char',
      'class', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum',
      'extends', 'final', 'finally', 'float', 'for', 'goto', 'if', 'implements',
      'import', 'instanceof', 'int', 'interface', 'long', 'native', 'new',
      'package', 'private', 'protected', 'public', 'record', 'return', 'sealed',
      'short', 'static', 'strictfp', 'super', 'switch', 'synchronized', 'this',
      'throw', 'throws', 'transient', 'try', 'var', 'void', 'volatile', 'while',
      'true', 'false', 'null', 'yield', 'permits',
    ),
    ...builtins(
      'System', 'String', 'Math', 'Integer', 'Double', 'Boolean', 'ArrayList',
      'HashMap', 'List', 'Map', 'Set', 'Arrays', 'Objects', 'Optional', 'StringBuilder',
    ),
  ],
  go: [
    ...keywords(
      'break', 'default', 'func', 'interface', 'select', 'case', 'defer', 'go',
      'map', 'struct', 'chan', 'else', 'goto', 'package', 'switch', 'const',
      'fallthrough', 'if', 'range', 'type', 'continue', 'for', 'import', 'return',
      'var', 'nil', 'true', 'false', 'iota',
    ),
    ...builtins(
      'append', 'cap', 'close', 'complex', 'copy', 'delete', 'imag', 'len', 'make',
      'new', 'panic', 'print', 'println', 'real', 'recover', 'string', 'int',
      'int64', 'float64', 'bool', 'error', 'byte', 'rune', 'fmt',
    ),
  ],
  rust: [
    ...keywords(
      'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else',
      'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop',
      'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self',
      'static', 'struct', 'super', 'trait', 'true', 'type', 'union', 'unsafe',
      'use', 'where', 'while',
    ),
    ...builtins(
      'Option', 'Result', 'Vec', 'String', 'Box', 'Rc', 'Arc', 'Some', 'None',
      'Ok', 'Err', 'println!', 'format!', 'vec!', 'assert!', 'assert_eq!', 'String',
    ),
  ],
  c: [
    ...keywords(
      'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do',
      'double', 'else', 'enum', 'extern', 'float', 'for', 'goto', 'if', 'inline',
      'int', 'long', 'register', 'restrict', 'return', 'short', 'signed', 'sizeof',
      'static', 'struct', 'switch', 'typedef', 'union', 'unsigned', 'void',
      'volatile', 'while', 'bool', 'true', 'false', 'NULL',
    ),
    ...builtins(
      'printf', 'scanf', 'malloc', 'calloc', 'realloc', 'free', 'memcpy', 'memset',
      'strlen', 'strcmp', 'strcpy', 'fopen', 'fclose', 'fprintf', 'stdout', 'stderr',
    ),
  ],
  cpp: [
    ...keywords(
      'auto', 'break', 'case', 'char', 'class', 'const', 'constexpr', 'continue',
      'default', 'delete', 'do', 'double', 'else', 'enum', 'explicit', 'extern',
      'false', 'float', 'for', 'friend', 'goto', 'if', 'inline', 'int', 'long',
      'mutable', 'namespace', 'new', 'noexcept', 'nullptr', 'operator', 'override',
      'private', 'protected', 'public', 'register', 'return', 'short', 'signed',
      'sizeof', 'static', 'struct', 'switch', 'template', 'this', 'throw', 'true',
      'try', 'typedef', 'typename', 'union', 'unsigned', 'using', 'virtual', 'void',
      'volatile', 'while', 'final', 'decltype', 'static_cast', 'dynamic_cast',
      'reinterpret_cast', 'const_cast',
    ),
    ...builtins(
      'std', 'string', 'vector', 'map', 'set', 'unordered_map', 'unique_ptr',
      'shared_ptr', 'cout', 'cin', 'cerr', 'endl', 'printf', 'malloc', 'free',
    ),
  ],
  csharp: [
    ...keywords(
      'abstract', 'as', 'base', 'bool', 'break', 'byte', 'case', 'catch', 'char',
      'checked', 'class', 'const', 'continue', 'decimal', 'default', 'delegate',
      'do', 'double', 'else', 'enum', 'event', 'explicit', 'extern', 'false',
      'finally', 'fixed', 'float', 'for', 'foreach', 'goto', 'if', 'implicit',
      'in', 'int', 'interface', 'internal', 'is', 'lock', 'long', 'namespace',
      'new', 'null', 'object', 'operator', 'out', 'override', 'params', 'private',
      'protected', 'public', 'readonly', 'ref', 'return', 'sealed', 'short',
      'sizeof', 'stackalloc', 'static', 'string', 'struct', 'switch', 'this',
      'throw', 'true', 'try', 'typeof', 'uint', 'ulong', 'unchecked', 'unsafe',
      'ushort', 'using', 'var', 'virtual', 'void', 'volatile', 'while', 'async',
      'await', 'record', 'init', 'required',
    ),
    ...builtins(
      'Console', 'Math', 'String', 'List', 'Dictionary', 'IEnumerable', 'Task',
      'DateTime', 'Exception', 'Enumerable',
    ),
  ],
  php: [
    ...keywords(
      'abstract', 'and', 'array', 'as', 'break', 'callable', 'case', 'catch',
      'class', 'clone', 'const', 'continue', 'declare', 'default', 'do', 'echo',
      'else', 'elseif', 'empty', 'enddeclare', 'endfor', 'endforeach', 'endif',
      'endswitch', 'endwhile', 'eval', 'exit', 'extends', 'final', 'finally', 'fn',
      'for', 'foreach', 'function', 'global', 'goto', 'if', 'implements', 'include',
      'include_once', 'instanceof', 'insteadof', 'interface', 'isset', 'list',
      'match', 'namespace', 'new', 'or', 'print', 'private', 'protected', 'public',
      'readonly', 'require', 'require_once', 'return', 'static', 'switch', 'throw',
      'trait', 'try', 'unset', 'use', 'var', 'while', 'xor', 'yield', 'true',
      'false', 'null',
    ),
    ...builtins(
      'strlen', 'count', 'array_map', 'array_filter', 'json_encode', 'json_decode',
      'explode', 'implode', 'sprintf', 'var_dump', 'print_r', 'array_keys',
      'array_values', 'in_array',
    ),
  ],
  ruby: [
    ...keywords(
      'BEGIN', 'END', 'alias', 'and', 'begin', 'break', 'case', 'class', 'def',
      'defined?', 'do', 'else', 'elsif', 'end', 'ensure', 'false', 'for', 'if',
      'in', 'module', 'next', 'nil', 'not', 'or', 'redo', 'rescue', 'retry',
      'return', 'self', 'super', 'then', 'true', 'undef', 'unless', 'until', 'when',
      'while', 'yield',
    ),
    ...builtins(
      'puts', 'print', 'p', 'gets', 'require', 'loop', 'lambda', 'proc', 'raise',
      'attr_reader', 'attr_writer', 'attr_accessor',
    ),
  ],
  swift: [
    ...keywords(
      'associatedtype', 'class', 'deinit', 'enum', 'extension', 'func', 'import',
      'init', 'inout', 'internal', 'let', 'operator', 'private', 'protocol',
      'public', 'static', 'struct', 'subscript', 'typealias', 'var', 'break',
      'case', 'continue', 'default', 'defer', 'do', 'else', 'fallthrough', 'for',
      'guard', 'if', 'in', 'repeat', 'return', 'throw', 'switch', 'where', 'while',
      'as', 'Any', 'catch', 'false', 'is', 'nil', 'rethrows', 'super', 'self',
      'Self', 'throws', 'true', 'try', 'async', 'await', 'actor', 'some',
    ),
    ...builtins(
      'print', 'String', 'Int', 'Double', 'Array', 'Dictionary', 'Set', 'Bool',
      'Optional',
    ),
  ],
  kotlin: [
    ...keywords(
      'as', 'break', 'class', 'continue', 'do', 'else', 'false', 'for', 'fun',
      'if', 'in', 'interface', 'is', 'null', 'object', 'package', 'return', 'super',
      'this', 'throw', 'true', 'try', 'typealias', 'typeof', 'val', 'var', 'when',
      'while', 'by', 'catch', 'constructor', 'delegate', 'dynamic', 'field',
      'finally', 'get', 'import', 'init', 'param', 'property', 'receiver', 'set',
      'setparam', 'where', 'actual', 'abstract', 'annotation', 'companion', 'const',
      'crossinline', 'data', 'enum', 'expect', 'external', 'final', 'infix',
      'inline', 'inner', 'internal', 'lateinit', 'noinline', 'open', 'operator',
      'out', 'override', 'private', 'protected', 'public', 'reified', 'sealed',
      'suspend', 'tailrec', 'vararg',
    ),
    ...builtins(
      'println', 'listOf', 'mutableListOf', 'mapOf', 'setOf', 'require', 'check',
      'String', 'Int', 'Long', 'Boolean',
    ),
  ],
  diff: [],
  lua: [
    ...keywords(
      'and', 'break', 'do', 'else', 'elseif', 'end', 'false', 'for', 'function',
      'goto', 'if', 'in', 'local', 'nil', 'not', 'or', 'repeat', 'return', 'then',
      'true', 'until', 'while',
    ),
    ...builtins(
      'print', 'pairs', 'ipairs', 'tonumber', 'tostring', 'table', 'string',
      'math', 'io', 'os', 'require', 'type', 'next', 'select', 'rawget', 'rawset',
    ),
  ],
};

const EMPTY: readonly CompletionItem[] = [];

function dedupe(items: readonly CompletionItem[]): CompletionItem[] {
  const seen = new Set<string>();
  const out: CompletionItem[] = [];
  for (const item of items) {
    const key = item.label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

const DEDUPED: Readonly<Record<string, readonly CompletionItem[]>> = Object.fromEntries(
  Object.entries(LANGUAGE_ITEMS).map(([id, items]) => [id, dedupe(items)]),
);

/** All completion candidates registered for a preset/alias token. */
export function languageCompletions(language: string | null | undefined): readonly CompletionItem[] {
  const preset = findLanguagePreset(language);
  if (!preset || preset.id === '') return EMPTY;
  return DEDUPED[preset.id] ?? EMPTY;
}

/** Filter and rank candidates by an identifier prefix (startsWith first). */
export function completionItemsFor(
  language: string | null | undefined,
  prefix: string,
  limit = 12,
): readonly CompletionItem[] {
  const all = languageCompletions(language);
  if (all.length === 0) return EMPTY;
  const needle = prefix.toLowerCase();
  if (needle === '') return all.slice(0, limit);
  // Typing a complete keyword (e.g. `const`, `if`, `return`) must leave Enter
  // free to start a new line rather than accepting a longer completion.
  if (
    all.some(
      (item) =>
        item.kind === 'keyword' &&
        item.label.toLowerCase() === needle &&
        (item.insert ?? item.label).toLowerCase() === needle,
    )
  ) {
    return EMPTY;
  }
  const starts: CompletionItem[] = [];
  const contains: CompletionItem[] = [];
  for (const item of all) {
    const label = item.label.toLowerCase();
    const insert = (item.insert ?? item.label).toLowerCase();
    // A keyword/builtin already typed in full adds nothing when accepted, so
    // keep it out of the popup (Enter should start a new line, not swallow).
    if (label === needle && insert === needle) continue;
    if (label.startsWith(needle)) starts.push(item);
    else if (label.includes(needle)) contains.push(item);
  }
  return [...starts, ...contains].slice(0, limit);
}

const MAX_COMPLETION_HIGHLIGHT_CHARS = 12_000;

function tokenAtOffset(
  ranges: ReturnType<typeof highlightCodeRanges>,
  from: number,
  to: number,
): boolean {
  for (const range of ranges) {
    const touches = (range.from < to && range.to >= to) || (range.from <= from && range.to > from);
    if (!touches) continue;
    for (const cls of range.classes) {
      if (
        cls === 'hljs-comment' ||
        cls === 'hljs-string' ||
        cls === 'hljs-regexp' ||
        cls === 'hljs-quote'
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Identify the completion target at a collapsed caret inside a code block.
 * Returns `null` outside code blocks, for plain text/unknown languages, or
 * when the caret sits in a comment/string token.
 */
export function completionTargetAt(state: EditorState): CompletionTarget | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const $from = selection.$from;
  const parent: PMNode = $from.parent;
  if (parent.type.name !== 'code_block') return null;
  const language = languageFromParams(parent.attrs.params);
  const preset = findLanguagePreset(language);
  if (!preset || preset.id === '') return null;
  if (languageCompletions(preset.id).length === 0) return null;

  const codeText = parent.textContent;
  const offset = $from.parentOffset;
  const lineStart = codeText.lastIndexOf('\n', offset - 1) + 1;
  const before = codeText.slice(lineStart, offset);
  const pattern =
    preset.id === 'css' || preset.id === 'html'
      ? /([A-Za-z_$][\w$-]*)$/
      : /([A-Za-z_$][\w$]*)$/;
  const match = pattern.exec(before);
  if (!match) return null;
  const prefix = match[1];
  // One-letter prefixes produce constant noise (and would turn Enter after a
  // variable name into an accidental suggestion accept); start at two chars.
  if (prefix.length < 2) return null;
  const fromOffset = offset - prefix.length;
  // Lexing a 100k+ character code block with highlight.js on every keystroke
  // costs 50–80 ms; huge blocks skip the comment/string suppression and keep
  // typing responsive (the progressive highlighter still colours them).
  if (
    codeText.length <= MAX_COMPLETION_HIGHLIGHT_CHARS &&
    tokenAtOffset(highlightCodeRanges(codeText, preset.id), fromOffset, offset)
  ) {
    return null;
  }
  const contentStart = $from.start($from.depth);
  return {
    from: contentStart + fromOffset,
    to: contentStart + offset,
    prefix,
    language: preset.id,
  };
}

/**
 * Build the transaction that replaces `target`'s prefix with `item`. HTML tag
 * snippets adapt when the prefix follows `<` or `</` so accepting `di` after
 * `<` produces `<div></div>` rather than a second `<`.
 */
export function applyCompletion(
  state: EditorState,
  target: CompletionTarget,
  item: CompletionItem,
): Transaction {
  let insertText = item.insert ?? item.label;
  let cursorOffset = item.cursorOffset ?? insertText.length;

  if (target.language === 'html' && item.kind === 'tag' && insertText.startsWith('<')) {
    const $from = state.doc.resolve(target.from);
    const contentStart = $from.start($from.depth);
    const codeText = $from.parent.textContent;
    const offset = target.from - contentStart;
    if (codeText[offset - 2] === '<' && codeText[offset - 1] === '/') {
      const name = /^<([A-Za-z][\w-]*)/.exec(insertText)?.[1] ?? item.label;
      insertText = `${name}>`;
      cursorOffset = insertText.length;
    } else if (codeText[offset - 1] === '<') {
      insertText = insertText.slice(1);
      cursorOffset = Math.max(0, cursorOffset - 1);
    }
  }

  const safeCursor = Math.max(0, Math.min(cursorOffset, insertText.length));
  const tr = state.tr.replaceWith(
    target.from,
    target.to,
    insertText === '' ? [] : state.schema.text(insertText),
  );
  tr.setSelection(TextSelection.create(tr.doc, target.from + safeCursor));
  return tr;
}
