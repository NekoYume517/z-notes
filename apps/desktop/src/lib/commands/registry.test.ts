import { describe, expect, it, vi } from 'vitest';

import {
  COMMAND_RECENTS_KEY,
  COMMAND_RECENTS_LIMIT,
  CommandRegistry,
  createDefaultCommands,
  fuzzyMatch,
  type CommandDefinition,
  type CommandStorage,
} from './registry';

/* --------------------------------------------------------------------------
 * Helpers
 * ---------------------------------------------------------------------- */

function createStorage(initial: Record<string, string> = {}): CommandStorage & {
  readonly data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function command(
  id: string,
  title: string,
  extra: Partial<CommandDefinition> = {},
): CommandDefinition {
  return { id, title, run: () => {}, ...extra };
}

function seed(storage?: CommandStorage): CommandRegistry {
  const registry = new CommandRegistry(storage ?? null);
  registry.registerAll([
    command('note.new', '新建笔记'),
    command('view.toggle-sidebar', '切换侧边栏'),
    command('app.open-settings', '打开设置'),
  ]);
  return registry;
}

/* --------------------------------------------------------------------------
 * Fuzzy matching
 * ---------------------------------------------------------------------- */

describe('fuzzyMatch', () => {
  it('matches everything with score 0 for an empty query', () => {
    expect(fuzzyMatch('', '任何标题')).toEqual({ score: 0, positions: [] });
    expect(fuzzyMatch('   ', 'anything')).toEqual({ score: 0, positions: [] });
  });

  it('is case-insensitive and reports matched indices', () => {
    const result = fuzzyMatch('SAVE', 'Save note');
    expect(result).not.toBeNull();
    expect(result?.positions).toEqual([0, 1, 2, 3]);
  });

  it('matches CJK title subsequences character by character', () => {
    const result = fuzzyMatch('新笔', '新建笔记');
    expect(result).not.toBeNull();
    expect(result?.positions).toEqual([0, 2]);
  });

  it('rejects characters that are out of order or missing', () => {
    expect(fuzzyMatch('笔记新', '新建笔记')).toBeNull();
    expect(fuzzyMatch('xyz', '新建笔记')).toBeNull();
  });

  it('scores an exact title above a scattered or longer match', () => {
    const exact = fuzzyMatch('settings', 'settings');
    const prefix = fuzzyMatch('settings', 'settings panel');
    const scattered = fuzzyMatch('settings', 'set of things');
    expect(exact?.score ?? 0).toBeGreaterThan(prefix?.score ?? 0);
    expect(prefix?.score ?? 0).toBeGreaterThan(scattered?.score ?? 0);
  });

  it('prefers consecutive characters and word starts', () => {
    const consecutive = fuzzyMatch('ab', 'ab cd');
    const apart = fuzzyMatch('ab', 'a x x b');
    expect(consecutive?.score ?? 0).toBeGreaterThan(apart?.score ?? 0);
  });

  it('requires every whitespace-separated token to match', () => {
    expect(fuzzyMatch('new note', 'new note')).not.toBeNull();
    expect(fuzzyMatch('new missing', 'new note')).toBeNull();
  });
});

/* --------------------------------------------------------------------------
 * Registration
 * ---------------------------------------------------------------------- */

describe('CommandRegistry registration', () => {
  it('keeps registration order and exposes commands by id', () => {
    const registry = seed();
    expect(registry.list().map((entry) => entry.id)).toEqual([
      'note.new',
      'view.toggle-sidebar',
      'app.open-settings',
    ]);
    expect(registry.get('note.new')?.title).toBe('新建笔记');
    expect(registry.get('missing')).toBeUndefined();
  });

  it('rejects duplicate and empty ids', () => {
    const registry = seed();
    expect(() => registry.register(command('note.new', '重复'))).toThrow(/duplicate/i);
    expect(() => registry.register(command('', '空'))).toThrow(/required/i);
  });

  it('unregisters a command and reports whether it existed', () => {
    const registry = seed();
    expect(registry.unregister('note.new')).toBe(true);
    expect(registry.unregister('note.new')).toBe(false);
    expect(registry.list()).toHaveLength(2);
  });
});

/* --------------------------------------------------------------------------
 * Search and recents
 * ---------------------------------------------------------------------- */

describe('CommandRegistry.search', () => {
  it('returns every command for an empty query, in registration order', () => {
    expect(seed().search('').map((match) => match.command.id)).toEqual([
      'note.new',
      'view.toggle-sidebar',
      'app.open-settings',
    ]);
  });

  it('fuzzy-matches titles and offers highlight positions', () => {
    const matches = seed().search('设置');
    expect(matches).toHaveLength(1);
    expect(matches[0].command.id).toBe('app.open-settings');
    expect(matches[0].positions).toEqual([2, 3]);
  });

  it('matches category and keyword synonyms without title highlighting', () => {
    const registry = new CommandRegistry(null);
    registry.register(
      command('app.open-settings', '打开设置', {
        category: '应用',
        keywords: ['settings', 'preferences'],
      }),
    );
    registry.register(
      command('view.toggle-sidebar', '切换侧边栏', { category: '视图' }),
    );
    const keyword = registry.search('settings');
    expect(keyword).toHaveLength(1);
    expect(keyword[0].command.id).toBe('app.open-settings');
    expect(keyword[0].positions).toEqual([]);

    const category = registry.search('视图');
    expect(category.map((match) => match.command.title)).toContain('切换侧边栏');
  });

  it('honours the result limit', () => {
    const registry = seed();
    registry.registerAll([
      command('extra.1', '设置一'),
      command('extra.2', '设置二'),
      command('extra.3', '设置三'),
    ]);
    expect(registry.search('设置', 2)).toHaveLength(2);
  });

  it('moves used commands to the top and persists across instances', () => {
    const storage = createStorage();
    const registry = seed(storage);
    registry.markUsed('app.open-settings');
    registry.markUsed('note.new');
    registry.markUsed('app.open-settings');

    expect(registry.recentIds()).toEqual(['app.open-settings', 'note.new']);
    expect(registry.search('').map((match) => match.command.id)).toEqual([
      'app.open-settings',
      'note.new',
      'view.toggle-sidebar',
    ]);

    const persisted = JSON.parse(storage.data.get(COMMAND_RECENTS_KEY) ?? '[]');
    expect(persisted).toEqual(['app.open-settings', 'note.new']);

    const restored = seed(storage);
    expect(restored.recentIds()).toEqual(['app.open-settings', 'note.new']);
  });

  it('uses recency as the tie-breaker for equal scores', () => {
    const registry = new CommandRegistry(null);
    registry.registerAll([
      command('a.one', '设置一'),
      command('a.two', '设置二'),
    ]);
    registry.markUsed('a.two');
    expect(registry.search('设置').map((match) => match.command.id)).toEqual([
      'a.two',
      'a.one',
    ]);
  });

  it('caps the recents list and ignores unknown ids', () => {
    const registry = new CommandRegistry(null);
    for (let index = 0; index < COMMAND_RECENTS_LIMIT + 5; index += 1) {
      registry.register(command(`c.${index}`, `命令 ${index}`));
    }
    for (let index = 0; index < COMMAND_RECENTS_LIMIT + 5; index += 1) {
      registry.markUsed(`c.${index}`);
    }
    expect(registry.recentIds()).toHaveLength(COMMAND_RECENTS_LIMIT);

    registry.unregister(registry.recentIds()[0]);
    expect(registry.recentIds()).toHaveLength(COMMAND_RECENTS_LIMIT - 1);
    expect(registry.markUsed('does.not.exist')).toBeUndefined();
    expect(registry.recentIds()).toHaveLength(COMMAND_RECENTS_LIMIT - 1);
  });

  it('survives corrupt or unavailable storage', () => {
    expect(new CommandRegistry(createStorage({ [COMMAND_RECENTS_KEY]: '{ nope' })).recentIds()).toEqual(
      [],
    );
    expect(
      new CommandRegistry(createStorage({ [COMMAND_RECENTS_KEY]: '{"not":"an array"}' })).recentIds(),
    ).toEqual([]);

    const broken: CommandStorage = {
      getItem() {
        throw new Error('blocked');
      },
      setItem() {
        throw new Error('blocked');
      },
    };
    const registry = seed(broken);
    expect(registry.recentIds()).toEqual([]);
    expect(() => registry.markUsed('note.new')).not.toThrow();
    expect(registry.recentIds()).toEqual(['note.new']);
    expect(() => registry.clearRecent()).not.toThrow();
    expect(registry.recentIds()).toEqual([]);
  });

  it('clearRecent forgets the persisted order', () => {
    const storage = createStorage();
    const registry = seed(storage);
    registry.markUsed('note.new');
    registry.clearRecent();
    expect(registry.recentIds()).toEqual([]);
    expect(JSON.parse(storage.data.get(COMMAND_RECENTS_KEY) ?? '[]')).toEqual([]);
  });
});

/* --------------------------------------------------------------------------
 * Built-ins
 * ---------------------------------------------------------------------- */

describe('createDefaultCommands', () => {
  it('provides unique, registered ids with display metadata', () => {
    const commands = createDefaultCommands();
    const ids = commands.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const entry of commands) {
      expect(entry.title.trim().length).toBeGreaterThan(0);
      expect(entry.category?.trim().length).toBeGreaterThan(0);
      expect(typeof entry.run).toBe('function');
    }
    const registry = new CommandRegistry(null);
    expect(() => registry.registerAll(commands)).not.toThrow();
  });

  it('dispatches to the supplied context and tolerates a missing one', () => {
    const context = {
      newNote: vi.fn(),
      toggleSidebar: vi.fn(),
      toggleNoteList: vi.fn(),
      toggleEditor: vi.fn(),
      toggleTheme: vi.fn(),
      openSettings: vi.fn(),
    };
    const commands = createDefaultCommands();
    for (const entry of commands) {
      entry.run(context);
    }
    expect(context.newNote).toHaveBeenCalledTimes(1);
    expect(context.toggleSidebar).toHaveBeenCalledTimes(1);
    expect(context.toggleNoteList).toHaveBeenCalledTimes(1);
    expect(context.toggleEditor).toHaveBeenCalledTimes(1);
    expect(context.toggleTheme).toHaveBeenCalledTimes(1);
    expect(context.openSettings).toHaveBeenCalledTimes(1);

    expect(() => commands.forEach((entry) => entry.run(undefined))).not.toThrow();
  });
});

