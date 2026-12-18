export const RAIL_EXPANDED_STORAGE_KEY = 'znotes.railExpanded';

/** Restore the left rail's expanded/collapsed choice (defaults to the icon rail). */
export function readRailExpanded(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(RAIL_EXPANDED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function writeRailExpanded(expanded: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(RAIL_EXPANDED_STORAGE_KEY, expanded ? 'true' : 'false');
  } catch {
    // Storage may be unavailable; the in-memory choice still applies.
  }
}
