import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CommandRegistry, type CommandDefinition } from '../../commands/registry';
import {
  PaletteController,
  installCommandPalette,
  type InstallPaletteOptions,
} from './installPalette';
import type { CreatePaletteOverlay, PaletteOverlayProps } from './overlay';
import { commandItems, type PaletteItem } from './paletteLogic';
import { RecentNotes, type RecentStorage } from './recents';

/* --------------------------------------------------------------------------
 * Harness
 * ---------------------------------------------------------------------- */

interface OverlayRecord {
  props: PaletteOverlayProps;
  destroyed: number;
}

function overlayFactory() {
  const overlays: OverlayRecord[] = [];
  const createOverlay: CreatePaletteOverlay = async (props) => {
    const record: OverlayRecord = { props, destroyed: 0 };
    overlays.push(record);
    return {
      destroy() {
        record.destroyed += 1;
      },
    };
  };
  return { overlays, createOverlay };
}

function memoryStorage(): RecentStorage & { readonly data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function registryWith(...commands: CommandDefinition[]): CommandRegistry {
  const registry = new CommandRegistry(null);
  registry.registerAll(commands);
  return registry;
}

function noteItem(noteId: number, title = `笔记 ${noteId}`): PaletteItem {
  return {
    id: `note:${noteId}`,
    kind: 'note',
    title,
    subtitle: '笔记',
    icon: 'file',
    positions: [],
    score: 0,
    noteId,
  };
}

const controllers: PaletteController[] = [];

function install(options: InstallPaletteOptions = {}): PaletteController {
  const controller = installCommandPalette({ targetDocument: document, ...options });
  controllers.push(controller);
  return controller;
}

afterEach(() => {
  for (const controller of controllers.splice(0)) {
    controller.destroy();
  }
  document.body.replaceChildren();
});

/* --------------------------------------------------------------------------
 * Shortcut wiring
 * ---------------------------------------------------------------------- */

describe('installed shortcuts', () => {
  it('opens the command mode on Ctrl+Shift+P and prevents the browser default', async () => {
    const { overlays, createOverlay } = overlayFactory();
    install({ createOverlay });

    const event = new KeyboardEvent('keydown', {
      key: 'P',
      code: 'KeyP',
      ctrlKey: true,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(overlays).toHaveLength(1));
    expect(overlays[0].props.mode).toBe('commands');
  });

  it('opens the note mode on Ctrl+P', async () => {
    const { overlays, createOverlay } = overlayFactory();
    install({ createOverlay });
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'p',
        code: 'KeyP',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await vi.waitFor(() => expect(overlays).toHaveLength(1));
    expect(overlays[0].props.mode).toBe('notes');
  });

  it('ignores unrelated keys', async () => {
    const { overlays, createOverlay } = overlayFactory();
    install({ createOverlay });
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'l',
        code: 'KeyL',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'P',
        code: 'KeyP',
        ctrlKey: true,
        altKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    await Promise.resolve();
    expect(overlays).toHaveLength(0);
  });

  it('removes the listener on destroy', async () => {
    const { overlays, createOverlay } = overlayFactory();
    const controller = install({ createOverlay });
    controller.destroy();

    const event = new KeyboardEvent('keydown', {
      key: 'p',
      code: 'KeyP',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(event);

    await Promise.resolve();
    expect(overlays).toHaveLength(0);
    expect(event.defaultPrevented).toBe(false);
  });
});

/* --------------------------------------------------------------------------
 * Lifecycle
 * ---------------------------------------------------------------------- */

describe('PaletteController lifecycle', () => {
  it('switches modes by replacing the mounted overlay', async () => {
    const { overlays, createOverlay } = overlayFactory();
    const controller = install({ createOverlay });

    await controller.open('commands');
    await controller.open('notes');

    expect(overlays).toHaveLength(2);
    expect(overlays[0].destroyed).toBe(1);
    expect(overlays[1].props.mode).toBe('notes');
    expect(controller.isOpen).toBe(true);
  });

  it('closes from the overlay callback and restores focus', async () => {
    const { overlays, createOverlay } = overlayFactory();
    const button = document.createElement('button');
    button.type = 'button';
    document.body.append(button);
    button.focus();

    const controller = install({ createOverlay });
    await controller.open('commands');
    overlays[0].props.onclose();

    expect(overlays[0].destroyed).toBe(1);
    expect(controller.isOpen).toBe(false);
    expect(document.activeElement).toBe(button);
  });

  it('closes and restores focus when a command is chosen', async () => {
    const run = vi.fn();
    const registry = registryWith({ id: 'test.run', title: '测试命令', run });
    const { overlays, createOverlay } = overlayFactory();
    const button = document.createElement('button');
    button.type = 'button';
    document.body.append(button);
    button.focus();

    const controller = install({ registry, createOverlay });
    await controller.open('commands');

    const item = commandItems(registry, '')[0];
    overlays[0].props.onselect(item);

    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    expect(registry.recentIds()).toEqual(['test.run']);
    expect(overlays[0].destroyed).toBe(1);
    expect(controller.isOpen).toBe(false);
    expect(document.activeElement).toBe(button);
  });

  it('records a chosen note as recent and opens it', async () => {
    const storage = memoryStorage();
    const noteRecents = new RecentNotes(storage);
    const onOpenNote = vi.fn();
    const { overlays, createOverlay } = overlayFactory();
    const controller = install({ noteRecents, onOpenNote, createOverlay });

    await controller.open('notes');
    overlays[0].props.onselect(noteItem(42));

    expect(noteRecents.ids()).toEqual([42]);
    expect(onOpenNote).toHaveBeenCalledWith(42);
    expect(controller.isOpen).toBe(false);
  });

  it('surfaces command and overlay failures instead of throwing', async () => {
    const onError = vi.fn();
    const registry = registryWith({
      id: 'test.fail',
      title: '会失败的命令',
      run: () => {
        throw new Error('boom');
      },
    });
    const { overlays, createOverlay } = overlayFactory();
    const controller = install({ registry, onError, createOverlay });

    await controller.open('commands');
    overlays[0].props.onselect(commandItems(registry, '')[0]);
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());

    const failingFactory: CreatePaletteOverlay = async () => {
      throw new Error('load failed');
    };
    const second = install({ onError, createOverlay: failingFactory });
    await second.open('commands');
    expect(onError).toHaveBeenCalledTimes(2);
    expect(second.isOpen).toBe(false);
  });

  it('does not mount an overlay after being closed mid-load', async () => {
    const { overlays, createOverlay } = overlayFactory();
    const controller = install({ createOverlay });
    const pending = controller.open('commands');
    controller.close();
    await pending;

    expect(controller.isOpen).toBe(false);
    expect(overlays[0]?.destroyed).toBe(1);
  });
});

/* --------------------------------------------------------------------------
 * Data wiring
 * ---------------------------------------------------------------------- */

describe('note loading', () => {
  it('returns an empty list when no vault is open', async () => {
    const { overlays, createOverlay } = overlayFactory();
    const controller = install({ createOverlay });
    await controller.open('notes');
    await expect(overlays[0].props.loadNotes()).resolves.toEqual([]);
  });

  it('uses the injected loader (and never the IPC path)', async () => {
    const loadNotes = vi.fn(async () => [
      { id: 1, title: '甲', updatedAt: '2026-01-01T00:00:00Z' },
    ]);
    const { overlays, createOverlay } = overlayFactory();
    const controller = install({ loadNotes, createOverlay });

    await controller.open('notes');
    await expect(overlays[0].props.loadNotes()).resolves.toHaveLength(1);
    expect(loadNotes).toHaveBeenCalledTimes(1);
  });
});

/* --------------------------------------------------------------------------
 * Bundle-splitting contract
 * ---------------------------------------------------------------------- */

function readPaletteSource(file: string): string {
  const relativePath = `src/lib/features/palette/${file}`;
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) {
    throw new Error(`Could not locate ${relativePath}`);
  }
  return readFileSync(resolve(base, relativePath), 'utf8');
}

describe('panel bundle splitting', () => {
  it('imports the component only through a dynamic import', () => {
    const source = readPaletteSource('installPalette.ts');
    expect(source).toMatch(/import\(\s*['"]\.\/CommandPalette\.svelte['"]\s*\)/u);
    expect(source).not.toMatch(/from\s+['"]\.\/CommandPalette\.svelte['"]/u);
  });

  it('keeps the barrel free of a static component import', () => {
    const source = readPaletteSource('index.ts');
    expect(source).not.toMatch(/CommandPalette\.svelte/u);
  });

  it('defers the note source until the switcher opens', () => {
    const source = readPaletteSource('installPalette.ts');
    expect(source).toMatch(/import\(\s*['"]\.\/noteSource['"]\s*\)/u);
    // Only a `import type` may be static here; it is erased at build time.
    expect(source).not.toMatch(
      /import\s+(?!type\b)[^;]*?from\s+['"]\.\/noteSource['"]/u,
    );
  });
});