/**
 * Theme and motion preference plumbing.
 *
 * The first paint is handled by the inline bootstrap in index.html (it cannot
 * import this module). This file owns the same rules for runtime use: read the
 * stored preference, resolve "system" against the OS, write `data-theme`, and
 * react to system changes while the preference is "system".
 */

export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'znotes.theme';
export const THEME_ATTRIBUTE = 'data-theme';
export const THEME_PREFERENCE_ATTRIBUTE = 'data-theme-preference';
export const SYSTEM_DARK_QUERY = '(prefers-color-scheme: dark)';
export const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

export type ThemeStorage = Pick<Storage, 'getItem' | 'setItem'>;

export interface ApplyThemeOptions {
  document?: Document;
  systemPrefersDark?: boolean;
  storage?: ThemeStorage | null;
}

export interface ThemeController {
  getPreference(): ThemePreference;
  getResolved(): ResolvedTheme;
  setPreference(preference: ThemePreference): ResolvedTheme;
  destroy(): void;
}

/** Anything other than an explicit light/dark choice means "follow the OS". */
export function parseTheme(value: unknown): ThemePreference {
  return value === 'light' || value === 'dark' ? value : 'system';
}

/** Resolve a preference to the concrete theme that should be painted. */
export function resolveTheme(
  preference: ThemePreference,
  systemPrefersDark: boolean,
): ResolvedTheme {
  if (preference === 'light') {
    return 'light';
  }
  if (preference === 'dark') {
    return 'dark';
  }
  return systemPrefersDark ? 'dark' : 'light';
}

function getMediaQuery(query: string): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return null;
  }
  try {
    return window.matchMedia(query);
  } catch {
    return null;
  }
}

export function prefersDark(): boolean {
  return getMediaQuery(SYSTEM_DARK_QUERY)?.matches ?? false;
}

export function prefersReducedMotion(): boolean {
  return getMediaQuery(REDUCED_MOTION_QUERY)?.matches ?? false;
}

function defaultStorage(): ThemeStorage | null {
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readStoredTheme(storage: ThemeStorage | null = defaultStorage()): ThemePreference {
  if (!storage) {
    return 'light';
  }
  try {
    const stored = storage.getItem(THEME_STORAGE_KEY);
    return stored === null ? 'light' : parseTheme(stored);
  } catch {
    return 'system';
  }
}

export function writeStoredTheme(
  preference: ThemePreference,
  storage: ThemeStorage | null = defaultStorage(),
): void {
  if (!storage) {
    return;
  }
  try {
    storage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Storage can be unavailable (private mode, locked-down webview). The
    // in-memory preference still applies for this session.
  }
}

/**
 * Apply a preference to the document. Writes the resolved theme to
 * `data-theme`, the user's choice to `data-theme-preference`, and keeps the
 * native `color-scheme` property in sync.
 */
export function applyTheme(
  preference: ThemePreference,
  options: ApplyThemeOptions = {},
): ResolvedTheme {
  const systemPrefersDark = options.systemPrefersDark ?? prefersDark();
  const resolved = resolveTheme(preference, systemPrefersDark);
  const documentRef =
    options.document ?? (typeof document === 'undefined' ? undefined : document);

  if (documentRef) {
    const root = documentRef.documentElement;
    root.setAttribute(THEME_ATTRIBUTE, resolved);
    root.setAttribute(THEME_PREFERENCE_ATTRIBUTE, preference);
    root.style.colorScheme = resolved;
  }

  return resolved;
}

export function setTheme(
  preference: ThemePreference,
  options: ApplyThemeOptions = {},
): ResolvedTheme {
  const normalized = parseTheme(preference);
  writeStoredTheme(normalized, options.storage === undefined ? defaultStorage() : options.storage);
  return applyTheme(normalized, options);
}

/**
 * Runtime theme controller for settings UI. Returns a cleanup function so a
 * component can stop listening to OS changes on unmount.
 */
export function initTheme(options: ApplyThemeOptions = {}): ThemeController {
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const media = getMediaQuery(SYSTEM_DARK_QUERY);
  let preference = readStoredTheme(storage);
  let resolved = applyTheme(preference, options);
  let systemListener: (() => void) | null = null;

  const refresh = (): void => {
    resolved = applyTheme(preference, {
      document: options.document,
      systemPrefersDark: media?.matches ?? options.systemPrefersDark,
    });
  };

  if (media && typeof media.addEventListener === 'function') {
    systemListener = () => {
      if (preference === 'system') {
        refresh();
      }
    };
    media.addEventListener('change', systemListener);
  }

  return {
    getPreference: () => preference,
    getResolved: () => resolved,
    setPreference(next: ThemePreference): ResolvedTheme {
      preference = parseTheme(next);
      resolved = applyTheme(preference, {
        document: options.document,
        systemPrefersDark: media?.matches ?? options.systemPrefersDark,
      });
      writeStoredTheme(preference, storage);
      return resolved;
    },
    destroy(): void {
      if (media && systemListener && typeof media.removeEventListener === 'function') {
        media.removeEventListener('change', systemListener);
      }
      systemListener = null;
    },
  };
}
