/**
 * Command registry for the Z-Notes command palette (N20).
 *
 * A command is a small, keyed action plus the metadata the palette needs to
 * list and fuzzy-match it. The registry owns three things the UI should not:
 *
 *   1. registration (unique ids, stable order),
 *   2. fuzzy search over title / category / keywords, and
 *   3. the "recently used" order, persisted through an injectable storage so
 *      tests never touch a real `localStorage`.
 *
 * The fuzzy matcher is exported because the quick switcher reuses it for note
 * titles; keeping one scorer means commands and notes rank the same way.
 */

import type { IconName } from '../design/icon/icons';

/* --------------------------------------------------------------------------
 * Command model
 * ---------------------------------------------------------------------- */

/**
 * App actions a command may call. Every member is optional: the palette is
 * useful in a bare shell (the command still shows and can be fuzzy-matched),
 * and a partial context simply makes the action a no-op instead of throwing.
 */
export interface CommandContext {
  newNote?: () => void | Promise<void>;
  toggleSidebar?: () => void;
  toggleNoteList?: () => void;
  toggleEditor?: () => void;
  toggleTheme?: () => void;
  openSettings?: () => void;
  /** Open the whole-vault export dialog (N82). */
  exportLibrary?: () => void | Promise<void>;
  /** Open the Markdown-directory import dialog (N82). */
  importLibrary?: () => void | Promise<void>;
}

/** One palette command. */
export interface CommandDefinition {
  /** Stable unique id (`note.new`, `view.toggle-sidebar`, …). */
  id: string;
  /** Primary label shown in the palette and used for fuzzy matching. */
  title: string;
  /** Grouping label (`笔记`, `视图`, …). */
  category?: string;
  /** Extra search terms (pinyin, synonyms) that never appear in the row. */
  keywords?: string[];
  icon?: IconName;
  /** Display-only accelerator text, e.g. `Ctrl+Alt+L`. */
  shortcut?: string;
  /** The action. Runs with the context the palette was installed with. */
  run: (context?: CommandContext) => void | Promise<void>;
}

/* --------------------------------------------------------------------------
 * Fuzzy matching
 * ---------------------------------------------------------------------- */

export interface FuzzyResult {
  /** Higher is a better match. */
  score: number;
  /** Matched character indices in the original text (for highlighting). */
  positions: number[];
}

const WORD_BONUS = 6;
const CONSECUTIVE_BONUS = 4;
const GAP_PENALTY = 0.5;
const PREFIX_BONUS = 40;
const EXACT_BONUS = 80;
const LENGTH_PENALTY = 0.01;

function isWordBoundary(text: string, index: number): boolean {
  if (index === 0) {
    return true;
  }
  return /[\s\-_/.:·，。、（(]/u.test(text[index - 1]);
}

/** Greedy, case-insensitive subsequence match of one token. */
function matchToken(token: string, text: string): FuzzyResult | null {
  const target = text.toLocaleLowerCase();
  const lower = token.toLocaleLowerCase();
  if (lower.length === 0) {
    return { score: 0, positions: [] };
  }
  if (target.length === 0) {
    return null;
  }

  const positions: number[] = [];
  let score = 0;
  let last = -2;
  let from = 0;

  for (let q = 0; q < lower.length; q += 1) {
    const char = lower[q];
    let found = -1;
    for (let i = from; i < target.length; i += 1) {
      if (target[i] === char) {
        found = i;
        break;
      }
    }
    if (found === -1) {
      return null;
    }

    positions.push(found);
    score += isWordBoundary(target, found) ? WORD_BONUS : 1;
    if (found === last + 1) {
      score += CONSECUTIVE_BONUS;
    } else if (last >= 0) {
      score -= Math.min(4, (found - last - 1) * GAP_PENALTY);
    }
    last = found;
    from = found + 1;
  }

  if (target.startsWith(lower)) {
    score += PREFIX_BONUS;
  }
  if (target === lower) {
    score += EXACT_BONUS;
  }
  score -= (target.length - lower.length) * LENGTH_PENALTY;

  return { score, positions };
}

/**
 * Fuzzy-match `query` against `text`.
 *
 * The query is split on whitespace; every token must match (in order within
 * the text), and the scores are summed. An empty query matches everything with
 * score 0. Works character-by-character, so CJK titles match without any
 * tokenisation or pinyin table.
 */
export function fuzzyMatch(query: string, text: string): FuzzyResult | null {
  const tokens = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  if (tokens.length === 0) {
    return { score: 0, positions: [] };
  }
  if (tokens.length === 1) {
    return matchToken(tokens[0], text);
  }

  let score = 0;
  const positions = new Set<number>();
  for (const token of tokens) {
    const result = matchToken(token, text);
    if (!result) {
      return null;
    }
    score += result.score;
    for (const position of result.positions) {
      positions.add(position);
    }
  }
  return { score, positions: [...positions].sort((a, b) => a - b) };
}

/* --------------------------------------------------------------------------
 * Recent-use persistence
 * ---------------------------------------------------------------------- */

export interface CommandStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** localStorage key holding the recently used command ids, newest first. */
export const COMMAND_RECENTS_KEY = 'znotes.palette.recentCommands';
export const COMMAND_RECENTS_LIMIT = 10;

function browserStorage(): CommandStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function parseRecentIds(raw: string | null): string[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const ids: string[] = [];
    for (const value of parsed) {
      if (typeof value === 'string' && value.length > 0 && !ids.includes(value)) {
        ids.push(value);
      }
    }
    return ids;
  } catch {
    return [];
  }
}

/** Compare recency ranks without producing `Infinity - Infinity` = NaN. */
function compareRank(a: number, b: number): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

/** A command plus its match metadata, ready for the palette row. */
export interface CommandMatch {
  command: CommandDefinition;
  score: number;
  positions: number[];
}

/** Registration order is preserved for stable, predictable lists. */
export class CommandRegistry {
  readonly #commands = new Map<string, CommandDefinition>();
  readonly #storage: CommandStorage | null;
  #recents: string[];

  constructor(storage: CommandStorage | null = browserStorage()) {
    this.#storage = storage;
    let raw: string | null = null;
    try {
      raw = storage?.getItem(COMMAND_RECENTS_KEY) ?? null;
    } catch {
      /* storage may be blocked; start with an empty recents list */
    }
    this.#recents = parseRecentIds(raw);
  }

  /** Register one command; a duplicate id is a programming error. */
  register(command: CommandDefinition): void {
    if (!command.id) {
      throw new Error('command id is required');
    }
    if (this.#commands.has(command.id)) {
      throw new Error(`duplicate command id: ${command.id}`);
    }
    this.#commands.set(command.id, command);
  }

  /** Register several commands in order. */
  registerAll(commands: readonly CommandDefinition[]): void {
    for (const command of commands) {
      this.register(command);
    }
  }

  /** Remove a command; returns whether it existed. */
  unregister(id: string): boolean {
    return this.#commands.delete(id);
  }

  get(id: string): CommandDefinition | undefined {
    return this.#commands.get(id);
  }

  /** Every registered command in registration order. */
  list(): CommandDefinition[] {
    return [...this.#commands.values()];
  }

  /** Known recent ids, newest first (unknown ids are filtered out). */
  recentIds(): string[] {
    return this.#recents.filter((id) => this.#commands.has(id));
  }

  /** Move a command id to the front of the recents list and persist it. */
  markUsed(id: string): void {
    if (!this.#commands.has(id)) {
      return;
    }
    this.#recents = [id, ...this.#recents.filter((recent) => recent !== id)].slice(
      0,
      COMMAND_RECENTS_LIMIT,
    );
    try {
      this.#storage?.setItem(COMMAND_RECENTS_KEY, JSON.stringify(this.#recents));
    } catch {
      /* storage may be unavailable (private mode, quota); recents are best-effort */
    }
  }

  /** Forget the recent-use order. */
  clearRecent(): void {
    this.#recents = [];
    try {
      this.#storage?.setItem(COMMAND_RECENTS_KEY, JSON.stringify(this.#recents));
    } catch {
      /* best-effort */
    }
  }

  /** The rank of a command in the recents list (0 = most recent). */
  recentRank(id: string): number {
    const index = this.#recents.indexOf(id);
    return index === -1 ? Number.POSITIVE_INFINITY : index;
  }

  /**
   * Fuzzy search commands.
   *
   * The title is matched first; category and keywords are a fallback so a
   * synonym can find a command without polluting the visible highlight. On an
   * empty query every command is returned, most recently used first. Non-empty
   * queries sort by score and use recency as the tie-breaker.
   */
  search(query: string, limit = 50): CommandMatch[] {
    const trimmed = query.trim();
    const matches: CommandMatch[] = [];

    for (const command of this.#commands.values()) {
      const titleMatch = fuzzyMatch(trimmed, command.title);
      const keywordText = [command.category ?? '', ...(command.keywords ?? [])].join(' ');
      const keywordMatch = fuzzyMatch(trimmed, keywordText);

      if (!titleMatch && !keywordMatch) {
        continue;
      }
      if (titleMatch) {
        matches.push({
          command,
          score: titleMatch.score + 8,
          positions: titleMatch.positions,
        });
      } else if (keywordMatch) {
        matches.push({ command, score: keywordMatch.score, positions: [] });
      }
    }

    matches.sort((a, b) => {
      if (trimmed.length !== 0 && b.score !== a.score) {
        return b.score - a.score;
      }
      return compareRank(this.recentRank(a.command.id), this.recentRank(b.command.id));
    });

    return matches.slice(0, Math.max(0, limit));
  }
}

/* --------------------------------------------------------------------------
 * Built-in commands
 * ---------------------------------------------------------------------- */

/**
 * The commands every vault starts with. They are thin dispatchers: the caller
 * supplies a `CommandContext` when installing the palette, so the registry
 * stays free of store imports.
 */
export function createDefaultCommands(): CommandDefinition[] {
  return [
    {
      id: 'note.new',
      title: '新建笔记',
      category: '笔记',
      icon: 'plus',
      shortcut: 'Ctrl+N',
      keywords: ['create', 'new', 'note', 'xinjian'],
      run: (context) => context?.newNote?.(),
    },
    {
      id: 'view.toggle-sidebar',
      title: '切换侧边栏',
      category: '视图',
      icon: 'menu',
      keywords: ['sidebar', 'toggle', 'cebianlan'],
      run: (context) => context?.toggleSidebar?.(),
    },
    {
      id: 'view.toggle-note-list',
      title: '折叠 / 展开笔记列表',
      category: '视图',
      icon: 'file',
      shortcut: 'Ctrl+Alt+L',
      keywords: ['list', 'note list', 'liebiao', 'bijibiao'],
      run: (context) => context?.toggleNoteList?.(),
    },
    {
      id: 'view.toggle-editor',
      title: '折叠 / 展开编辑器',
      category: '视图',
      icon: 'board',
      shortcut: 'Ctrl+Alt+E',
      keywords: ['editor', 'bianjiqi'],
      run: (context) => context?.toggleEditor?.(),
    },
    {
      id: 'app.toggle-theme',
      title: '切换深浅主题',
      category: '外观',
      icon: 'star',
      keywords: ['theme', 'dark', 'light', 'zhuti'],
      run: (context) => context?.toggleTheme?.(),
    },
    {
      id: 'app.open-settings',
      title: '打开设置',
      category: '应用',
      icon: 'settings',
      keywords: ['settings', 'preferences', 'shezhi'],
      run: (context) => context?.openSettings?.(),
    },
    {
      id: 'library.export',
      title: '导出笔记库…',
      category: '数据',
      icon: 'file',
      keywords: ['export', 'backup', 'archive', 'daochu', '导出'],
      run: (context) => context?.exportLibrary?.(),
    },
    {
      id: 'library.import',
      title: '导入 Markdown 目录或 Docmost 导出包…',
      category: '数据',
      icon: 'folder',
      keywords: ['import', 'markdown', 'docmost', 'restore', 'daoru', '导入'],
      run: (context) => context?.importLibrary?.(),
    },
  ];
}