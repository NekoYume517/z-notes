/**
 * Keyboard cursor math for the note listbox (N43 rework).
 *
 * The list is virtualized, so the DOM only contains the windowed rows. Arrow
 * navigation therefore works on the loaded `store.notes` array and the caller
 * scrolls the resulting index into view; this module stays pure so the
 * behaviour is unit-tested without mounting Svelte.
 */

export type ListNavigationKey = 'ArrowDown' | 'ArrowUp' | 'Home' | 'End';

/**
 * The next selected row index for `key`.
 *
 * Returns `null` for an empty list. With no current selection, ArrowDown /
 * Home start at the first row and ArrowUp / End start at the last — matching a
 * standard single-select listbox.
 */
export function nextSelectedIndex(
  current: number,
  count: number,
  key: ListNavigationKey,
): number | null {
  if (count <= 0) return null;
  switch (key) {
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    case 'ArrowDown':
      return current < 0 ? 0 : Math.min(count - 1, current + 1);
    case 'ArrowUp':
      return current < 0 ? count - 1 : Math.max(0, current - 1);
    default:
      return null;
  }
}

/** Map a keyboard event key to a navigation key, or null when unhandled. */
export function navigationKey(key: string): ListNavigationKey | null {
  switch (key) {
    case 'ArrowDown':
    case 'ArrowUp':
    case 'Home':
    case 'End':
      return key;
    default:
      return null;
  }
}
