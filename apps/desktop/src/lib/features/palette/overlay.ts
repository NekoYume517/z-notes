/**
 * Contract between the palette installer and the (lazily imported) overlay
 * component. Type-only, so importing this file never pulls the component or
 * the Svelte runtime into the first-screen bundle.
 */

import type { CommandRegistry } from '../../commands/registry';
import type { PaletteItem, PaletteMode } from './paletteLogic';
import type { PaletteNote } from './noteSource';
import type { RecentNotes } from './recents';

/** Props the overlay component receives. */
export interface PaletteOverlayProps {
  mode: PaletteMode;
  registry: CommandRegistry;
  recentNotes: RecentNotes;
  /** Notes for the switcher (an empty list when no vault is open). */
  loadNotes: () => Promise<PaletteNote[]>;
  /** The user chose a row; the controller records recents and runs it. */
  onselect: (item: PaletteItem) => void;
  /** Dismiss request (Escape / backdrop). */
  onclose: () => void;
}

/** Handle to one mounted overlay. */
export interface PaletteOverlay {
  destroy(): void;
}

/** Factory the installer awaits; overridable in tests. */
export type CreatePaletteOverlay = (
  props: PaletteOverlayProps,
  document: Document,
) => Promise<PaletteOverlay>;