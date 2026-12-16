export type BrowseMode = 'tree' | 'directory';

export const BROWSE_MODE_STORAGE_KEY = 'znotes.browseMode';

/** Restore the Browse tab's chosen mode across launches (defaults to tree). */
export function readBrowseMode(): BrowseMode {
  if (typeof window === 'undefined') return 'tree';
  try {
    return window.localStorage.getItem(BROWSE_MODE_STORAGE_KEY) === 'directory' ? 'directory' : 'tree';
  } catch {
    return 'tree';
  }
}

export function writeBrowseMode(mode: BrowseMode): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(BROWSE_MODE_STORAGE_KEY, mode);
  } catch {
    // Storage may be unavailable; the in-memory choice still applies.
  }
}
