/**
 * Palette installer (N20).
 *
 * Wires the two global shortcuts and owns the overlay lifecycle. The overlay
 * component is imported *dynamically* on first open, so none of its markup or
 * CSS ships in the first-screen bundle; the note source is deferred the same
 * way. The controller is deliberately injectable (registry, note loading,
 * overlay factory) so tests run without a WebView or a real localStorage.
 *
 * Usage (from the shell, once):
 *
 *   onMount(() => {
 *     const controller = installCommandPalette({
 *       dbPath: () => notes.dbPath,
 *       onOpenNote: (id) => notes.selectNote(id),
 *       commandContext: {
 *         toggleSidebar: () => layout.toggleSidebar(),
 *         newNote: () => notes.createNote(),
 *       },
 *     });
 *     return () => controller.destroy();
 *   });
 */

import { mount, unmount, type Component } from 'svelte';

import {
  CommandRegistry,
  createDefaultCommands,
  type CommandContext,
} from '../../commands/registry';
import type { PaletteItem, PaletteMode } from './paletteLogic';
import type { PaletteNote } from './noteSource';
import type {
  CreatePaletteOverlay,
  PaletteOverlay,
  PaletteOverlayProps,
} from './overlay';
import { RecentNotes } from './recents';
import { paletteShortcut } from './shortcuts';

/** Class on the injected host element, useful for styling / debugging. */
export const PALETTE_HOST_CLASS = 'znotes-palette-host';

export interface InstallPaletteOptions {
  /** Vault path at open time; return null when no vault is open. */
  dbPath?: () => string | null;
  /** Reuse an existing registry (default: built-ins). */
  registry?: CommandRegistry;
  /** App actions the built-in commands dispatch to. */
  commandContext?: CommandContext;
  /** Called after a note row is chosen. */
  onOpenNote?: (noteId: number) => void;
  /** Surfaced for overlay-load, command and note-load failures. */
  onError?: (error: unknown) => void;
  /** Recent-note store (default: localStorage-backed). */
  noteRecents?: RecentNotes;
  /** Override note loading (tests, or a different data source). */
  loadNotes?: () => Promise<PaletteNote[]>;
  /** Override overlay creation (tests). */
  createOverlay?: CreatePaletteOverlay;
  /** Document to listen on / mount into (default: the global document). */
  targetDocument?: Document;
}

type PaletteComponent = Component<PaletteOverlayProps>;

/**
 * Default overlay: dynamic import + mount into a host element. Exporting the
 * component only through `import()` keeps it out of the initial chunk.
 */
async function defaultCreateOverlay(
  props: PaletteOverlayProps,
  doc: Document,
): Promise<PaletteOverlay> {
  const module = (await import('./CommandPalette.svelte')) as unknown as {
    default: PaletteComponent;
  };
  const host = doc.createElement('div');
  host.className = PALETTE_HOST_CLASS;
  doc.body.append(host);
  try {
    const component = mount(module.default, { target: host, props });
    return {
      destroy() {
        unmount(component);
        host.remove();
      },
    };
  } catch (error) {
    host.remove();
    throw error;
  }
}

/** Owns the shortcut listener, the mounted overlay and the recents. */
export class PaletteController {
  readonly #options: InstallPaletteOptions;
  readonly #doc: Document;
  readonly #recentNotes: RecentNotes;
  readonly #listener: (event: KeyboardEvent) => void;
  #registry: CommandRegistry | null;
  #overlay: PaletteOverlay | null = null;
  #restoreFocus: HTMLElement | null = null;
  #generation = 0;
  readonly #noteCache = new Map<string, Promise<PaletteNote[]>>();

  constructor(options: InstallPaletteOptions = {}) {
    this.#options = options;
    this.#doc = options.targetDocument ?? document;
    this.#registry = options.registry ?? null;
    this.#recentNotes = options.noteRecents ?? new RecentNotes();
    this.#listener = (event: KeyboardEvent) => {
      const mode = paletteShortcut(event);
      if (!mode) {
        return;
      }
      event.preventDefault();
      void this.open(mode);
    };
    this.#doc.addEventListener('keydown', this.#listener);
  }

  /** Whether an overlay is currently mounted. */
  get isOpen(): boolean {
    return this.#overlay !== null;
  }

  /** Lazily build the default registry once. */
  #ensureRegistry(): CommandRegistry {
    if (!this.#registry) {
      const registry = new CommandRegistry();
      registry.registerAll(createDefaultCommands());
      this.#registry = registry;
    }
    return this.#registry;
  }

  /** Note loader: injected override, or the deferred paged source. */
  #loadNotes(): Promise<PaletteNote[]> {
    if (this.#options.loadNotes) {
      return this.#options.loadNotes();
    }
    const dbPath = this.#options.dbPath?.() ?? null;
    if (!dbPath) {
      return Promise.resolve([]);
    }
    const cached = this.#noteCache.get(dbPath);
    if (cached) {
      return cached;
    }
    const loading = import('./noteSource')
      .then((module) => module.createNoteSource(dbPath).load())
      .catch((error: unknown) => {
        this.#noteCache.delete(dbPath);
        this.#options.onError?.(error);
        return [];
      });
    this.#noteCache.set(dbPath, loading);
    return loading;
  }

  #destroyOverlay(restoreFocus: boolean): void {
    const overlay = this.#overlay;
    this.#overlay = null;
    overlay?.destroy();
    if (restoreFocus) {
      this.#restoreFocusNow();
    }
  }

  #restoreFocusNow(): void {
    const target = this.#restoreFocus;
    this.#restoreFocus = null;
    if (target?.isConnected) {
      target.focus();
    }
  }

  /** A row was chosen: close immediately, then run / open. */
  #select(item: PaletteItem): void {
    this.#generation += 1;
    this.#destroyOverlay(false);

    if (item.kind === 'command') {
      const command = item.command;
      if (!command) {
        this.#restoreFocusNow();
        return;
      }
      this.#registry?.markUsed(command.id);
      this.#restoreFocusNow();
      void Promise.resolve()
        .then(() => command.run(this.#options.commandContext))
        .catch((error) => {
          this.#options.onError?.(error);
        });
      return;
    }

    if (item.kind === 'note' && item.noteId !== undefined) {
      this.#recentNotes.record(item.noteId);
      this.#restoreFocusNow();
      this.#options.onOpenNote?.(item.noteId);
    }
  }

  /** Open (or switch) the palette in `mode`. */
  async open(mode: PaletteMode): Promise<void> {
    const generation = (this.#generation += 1);

    if (!this.#overlay) {
      const focused = this.#doc.activeElement;
      this.#restoreFocus =
        focused instanceof HTMLElement && focused !== this.#doc.body ? focused : null;
    }
    this.#destroyOverlay(false);

    const props: PaletteOverlayProps = {
      mode,
      registry: this.#ensureRegistry(),
      recentNotes: this.#recentNotes,
      loadNotes: () => this.#loadNotes(),
      onselect: (item) => this.#select(item),
      onclose: () => this.close(),
    };

    try {
      const factory = this.#options.createOverlay ?? defaultCreateOverlay;
      const overlay = await factory(props, this.#doc);
      if (generation !== this.#generation) {
        // Closed or superseded while the component was loading; the overlay
        // may have grabbed focus before being torn down.
        overlay.destroy();
        this.#restoreFocusNow();
        return;
      }
      this.#overlay = overlay;
    } catch (error) {
      if (generation === this.#generation) {
        this.#restoreFocusNow();
      }
      this.#options.onError?.(error);
    }
  }

  /** Dismiss the overlay and return focus to where it was. */
  close(): void {
    this.#generation += 1;
    this.#destroyOverlay(true);
  }

  /** Uninstall the global listener and dismiss any overlay. */
  destroy(): void {
    this.#doc.removeEventListener('keydown', this.#listener);
    this.close();
  }
}

/** Install the palette shortcuts; call once from the shell's `onMount`. */
export function installCommandPalette(
  options: InstallPaletteOptions = {},
): PaletteController {
  return new PaletteController(options);
}