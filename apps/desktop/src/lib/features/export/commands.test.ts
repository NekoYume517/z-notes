import { describe, expect, it, vi } from 'vitest';

import { CommandRegistry, createDefaultCommands } from '../../commands/registry';

/**
 * N82: the export/import entry points must exist in the default command set so
 * the palette can list them, and each must dispatch to the matching context
 * action the shell provides.
 */
describe('library export/import commands (N82)', () => {
  it('registers both palette commands with stable ids and metadata', () => {
    const commands = createDefaultCommands();
    const ids = commands.map((command) => command.id);
    expect(ids).toContain('library.export');
    expect(ids).toContain('library.import');

    const registry = new CommandRegistry(null);
    expect(() => registry.registerAll(commands)).not.toThrow();

    const exportCommand = registry.get('library.export');
    expect(exportCommand?.title).toBe('导出笔记库…');
    expect(exportCommand?.category).toBe('数据');

    const importCommand = registry.get('library.import');
    expect(importCommand?.title).toBe('导入 Markdown 目录或 Docmost 导出包…');
    expect(importCommand?.category).toBe('数据');
  });

  it('dispatches to the export / import context handlers', () => {
    const commands = createDefaultCommands();
    const exportCommand = commands.find((command) => command.id === 'library.export');
    const importCommand = commands.find((command) => command.id === 'library.import');
    expect(exportCommand).toBeDefined();
    expect(importCommand).toBeDefined();

    const exportLibrary = vi.fn();
    const importLibrary = vi.fn();
    exportCommand?.run({ exportLibrary, importLibrary });
    importCommand?.run({ exportLibrary, importLibrary });

    expect(exportLibrary).toHaveBeenCalledTimes(1);
    expect(importLibrary).toHaveBeenCalledTimes(1);
  });

  it('tolerates a missing context without throwing', () => {
    const commands = createDefaultCommands();
    for (const command of commands) {
      expect(() => command.run(undefined)).not.toThrow();
    }
  });

  it('is reachable through the palette search by title and keyword', () => {
    const registry = new CommandRegistry(null);
    registry.registerAll(createDefaultCommands());

    expect(registry.search('导出').map((match) => match.command.id)).toContain('library.export');
    expect(registry.search('导入').map((match) => match.command.id)).toContain('library.import');
    expect(registry.search('backup').map((match) => match.command.id)).toContain('library.export');
    expect(registry.search('markdown').map((match) => match.command.id)).toContain(
      'library.import',
    );
  });
});
