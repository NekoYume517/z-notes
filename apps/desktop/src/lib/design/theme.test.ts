import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REDUCED_MOTION_QUERY,
  SYSTEM_DARK_QUERY,
  THEME_STORAGE_KEY,
  applyTheme,
  initTheme,
  parseTheme,
  prefersDark,
  prefersReducedMotion,
  readStoredTheme,
  resolveTheme,
  setTheme,
  writeStoredTheme,
  type ThemeStorage,
} from './theme';

/* --------------------------------------------------------------------------
 * matchMedia mock
 * ---------------------------------------------------------------------- */

class MockMediaQueryList {
  matches: boolean;
  readonly media: string;
  onchange: ((event: MediaQueryListEvent) => void) | null = null;
  private readonly listeners = new Set<(event: MediaQueryListEvent) => void>();

  constructor(media: string, matches: boolean) {
    this.media = media;
    this.matches = matches;
  }

  addEventListener(_type: string, listener: (event: MediaQueryListEvent) => void): void {
    this.listeners.add(listener);
  }

  removeEventListener(_type: string, listener: (event: MediaQueryListEvent) => void): void {
    this.listeners.delete(listener);
  }

  addListener(listener: (event: MediaQueryListEvent) => void): void {
    this.listeners.add(listener);
  }

  removeListener(listener: (event: MediaQueryListEvent) => void): void {
    this.listeners.delete(listener);
  }

  dispatchEvent(): boolean {
    return false;
  }

  emit(matches: boolean): void {
    this.matches = matches;
    const event = { matches, media: this.media } as MediaQueryListEvent;
    for (const listener of [...this.listeners]) {
      listener(event);
    }
    this.onchange?.(event);
  }
}

function installMatchMedia(initial: Record<string, boolean> = {}): {
  get(query: string): MockMediaQueryList | undefined;
} {
  const registry = new Map<string, MockMediaQueryList>();
  const matchMedia = (query: string): MediaQueryList => {
    let list = registry.get(query);
    if (!list) {
      list = new MockMediaQueryList(query, initial[query] ?? false);
      registry.set(query, list);
    }
    return list as unknown as MediaQueryList;
  };

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: matchMedia,
  });

  return { get: (query: string) => registry.get(query) };
}

/** Minimal well-behaved storage that records writes. */
function createStorage(initial: Record<string, string> = {}): ThemeStorage & {
  readonly data: Map<string, string>;
  readonly setItem: ReturnType<typeof vi.fn>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => {
      data.set(key, value);
    }),
  };
}

/**
 * Locate the desktop package regardless of whether vitest was started from the
 * package directory or the workspace root.
 */
const DESKTOP_ROOT = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((base) =>
  existsSync(resolve(base, 'src/lib/design/tokens.css')),
);

function readDesktopFile(relativePath: string): string {
  if (!DESKTOP_ROOT) {
    throw new Error('Could not locate apps/desktop from the current working directory');
  }
  return readFileSync(resolve(DESKTOP_ROOT, relativePath), 'utf8');
}

function tokens(): string {
  return readDesktopFile('src/lib/design/tokens.css');
}

function globalStyles(): string {
  return readDesktopFile('src/styles/global.css');
}

function indexHtml(): string {
  return readDesktopFile('index.html');
}

const originalMatchMedia = window.matchMedia;
const root = document.documentElement;

beforeEach(() => {
  root.removeAttribute('data-theme');
  root.removeAttribute('data-theme-preference');
  root.style.removeProperty('color-scheme');
  try {
    window.localStorage.clear();
  } catch {
    // jsdom always provides localStorage; ignore exotic environments.
  }
});

afterEach(() => {
  if (originalMatchMedia) {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  } else {
    Reflect.deleteProperty(window, 'matchMedia');
  }
  vi.restoreAllMocks();
});

/* --------------------------------------------------------------------------
 * Theme resolution
 * ---------------------------------------------------------------------- */

describe('theme preference parsing', () => {
  it('accepts light, dark and system', () => {
    expect(parseTheme('light')).toBe('light');
    expect(parseTheme('dark')).toBe('dark');
    expect(parseTheme('system')).toBe('system');
  });

  it('falls back to system for missing or unknown values', () => {
    expect(parseTheme(null)).toBe('system');
    expect(parseTheme(undefined)).toBe('system');
    expect(parseTheme('')).toBe('system');
    expect(parseTheme('auto')).toBe('system');
    expect(parseTheme(1)).toBe('system');
  });

  it('resolves system against the OS and explicit choices win', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('light', false)).toBe('light');
    expect(resolveTheme('dark', true)).toBe('dark');
    expect(resolveTheme('dark', false)).toBe('dark');
  });
});

describe('stored preference', () => {
  it('round-trips a preference through storage', () => {
    const storage = createStorage();
    writeStoredTheme('dark', storage);
    expect(storage.data.get(THEME_STORAGE_KEY)).toBe('dark');
    expect(readStoredTheme(storage)).toBe('dark');
  });

  it('treats garbage as system and survives throwing storage', () => {
    const storage = createStorage({ [THEME_STORAGE_KEY]: 'sepia' });
    expect(readStoredTheme(storage)).toBe('system');

    const broken: ThemeStorage = {
      getItem() {
        throw new Error('blocked');
      },
      setItem() {
        throw new Error('blocked');
      },
    };
    expect(readStoredTheme(broken)).toBe('system');
    expect(() => writeStoredTheme('light', broken)).not.toThrow();
  });
});

describe('applying a theme', () => {
  it('writes data-theme, the preference attribute and color-scheme', () => {
    const resolved = applyTheme('dark', { systemPrefersDark: false });

    expect(resolved).toBe('dark');
    expect(root.getAttribute('data-theme')).toBe('dark');
    expect(root.getAttribute('data-theme-preference')).toBe('dark');
    expect(root.style.colorScheme).toBe('dark');
  });

  it('resolves system mode from the supplied system flag', () => {
    expect(applyTheme('system', { systemPrefersDark: true })).toBe('dark');
    expect(root.getAttribute('data-theme')).toBe('dark');
    expect(root.getAttribute('data-theme-preference')).toBe('system');

    expect(applyTheme('system', { systemPrefersDark: false })).toBe('light');
    expect(root.getAttribute('data-theme')).toBe('light');
  });

  it('stores the preference when setTheme is called', () => {
    const storage = createStorage();
    expect(setTheme('light', { storage, systemPrefersDark: true })).toBe('light');
    expect(storage.data.get(THEME_STORAGE_KEY)).toBe('light');
    expect(root.getAttribute('data-theme')).toBe('light');
  });

  it('prefersDark reflects the media query', () => {
    installMatchMedia({ [SYSTEM_DARK_QUERY]: true });
    expect(prefersDark()).toBe(true);
    installMatchMedia({ [SYSTEM_DARK_QUERY]: false });
    expect(prefersDark()).toBe(false);
  });
});

describe('initTheme', () => {
  it('starts on light for a fresh profile even on a dark OS', () => {
    installMatchMedia({ [SYSTEM_DARK_QUERY]: true });
    const controller = initTheme({ storage: createStorage() });
    expect(controller.getPreference()).toBe('light');
    expect(controller.getResolved()).toBe('light');
    controller.destroy();
  });
  it('follows OS changes while the preference is system', () => {
    const media = installMatchMedia({ [SYSTEM_DARK_QUERY]: true });
    const storage = createStorage({ [THEME_STORAGE_KEY]: 'system' });
    const controller = initTheme({ storage });

    expect(controller.getPreference()).toBe('system');
    expect(controller.getResolved()).toBe('dark');
    expect(root.getAttribute('data-theme')).toBe('dark');

    media.get(SYSTEM_DARK_QUERY)?.emit(false);
    expect(root.getAttribute('data-theme')).toBe('light');
    expect(controller.getResolved()).toBe('light');

    controller.destroy();
  });

  it('stops following the OS after an explicit choice', () => {
    const media = installMatchMedia({ [SYSTEM_DARK_QUERY]: false });
    const storage = createStorage();
    const controller = initTheme({ storage });

    expect(root.getAttribute('data-theme')).toBe('light');

    expect(controller.setPreference('dark')).toBe('dark');
    expect(storage.data.get(THEME_STORAGE_KEY)).toBe('dark');
    expect(root.getAttribute('data-theme')).toBe('dark');

    media.get(SYSTEM_DARK_QUERY)?.emit(false);
    expect(root.getAttribute('data-theme')).toBe('dark');

    controller.destroy();
  });

  it('releases the listener on destroy', () => {
    const media = installMatchMedia({ [SYSTEM_DARK_QUERY]: false });
    const controller = initTheme({ storage: createStorage({ [THEME_STORAGE_KEY]: 'system' }) });
    controller.destroy();

    media.get(SYSTEM_DARK_QUERY)?.emit(true);
    expect(root.getAttribute('data-theme')).toBe('light');
  });
});

describe('reduced motion', () => {
  it('is true when the OS asks for reduced motion', () => {
    installMatchMedia({ [REDUCED_MOTION_QUERY]: true });
    expect(prefersReducedMotion()).toBe(true);
  });

  it('is false when motion is allowed', () => {
    installMatchMedia({ [REDUCED_MOTION_QUERY]: false });
    expect(prefersReducedMotion()).toBe(false);
  });

  it('is false when matchMedia is unavailable', () => {
    Reflect.deleteProperty(window, 'matchMedia');
    expect(prefersReducedMotion()).toBe(false);
  });
});

/* --------------------------------------------------------------------------
 * Token contract (pure file assertions)
 * ---------------------------------------------------------------------- */

describe('design tokens', () => {
  const css = tokens();

  it('defines the neutral grayscale and single accent scales', () => {
    expect(css).toMatch(/--gray-0:\s*#ffffff/i);
    expect(css).toContain('--gray-50: #f7f7f7');
    expect(css).toContain('--gray-900: #222222');
    expect(css).toContain('--gray-950: #181818');
    expect(css).toContain('--accent-500: var(--gray-600)');
    expect(css).toContain('--accent-600: var(--gray-700)');
  });

  it('defines semantic tokens for both themes', () => {
    for (const token of [
      '--color-bg',
      '--color-surface',
      '--color-surface-muted',
      '--color-border',
      '--color-text',
      '--color-text-muted',
      '--color-accent',
      '--color-accent-strong',
      '--color-accent-soft',
      '--color-accent-contrast',
      '--color-focus-ring',
    ]) {
      expect(css).toContain(`${token}:`);
    }

    expect(css).toContain("html[data-theme='dark']");
    expect(css).toContain("html[data-theme='light']");
    expect(css).toMatch(/:root,\s*html\[data-theme='light'\]/);
  });

  it('uses a 4px grid and 8/12 radius', () => {
    expect(css).toMatch(/--grid-unit:\s*4px/i);
    expect(css).toMatch(/--space-2:\s*8px/i);
    expect(css).toMatch(/--space-4:\s*16px/i);
    expect(css).toMatch(/--space-8:\s*48px/i);
    expect(css).toMatch(/--radius-sm:\s*8px/i);
    expect(css).toMatch(/--radius-md:\s*12px/i);
  });

  it('uses 120–200ms motion with the shared easing', () => {
    expect(css).toMatch(/--duration-fast:\s*120ms/i);
    expect(css).toMatch(/--duration-base:\s*160ms/i);
    expect(css).toMatch(/--duration-slow:\s*200ms/i);
    expect(css).toContain('cubic-bezier(0.2, 0, 0, 1)');
  });

  it('collapses motion tokens under prefers-reduced-motion', () => {
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    const reducedBlock = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reducedBlock).toMatch(/--duration-fast:\s*0ms/);
    expect(reducedBlock).toMatch(/--duration-base:\s*0ms/);
    expect(reducedBlock).toMatch(/--duration-slow:\s*0ms/);
  });

  it('contains no remote fonts or resources', () => {
    expect(css).not.toMatch(/@font-face/i);
    expect(css).not.toMatch(/url\(\s*['"]?https?:/i);
  });
});

describe('global stylesheet', () => {
  const css = globalStyles();

  it('loads the token file and neutralizes hard-coded motion', () => {
    expect(css).toContain("@import '../lib/design/tokens.css'");
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('transition-duration: 0.01ms');
    expect(css).toContain('animation-duration: 0.01ms');
  });

  it('contains no remote fonts or resources', () => {
    expect(css).not.toMatch(/@font-face/i);
    expect(css).not.toMatch(/url\(\s*['"]?https?:/i);
  });
});

describe('first-paint bootstrap', () => {
  const html = indexHtml();

  it('sets data-theme inline before the stylesheet link', () => {
    const scriptAt = html.indexOf("var key = 'znotes.theme'");
    const stylesheetAt = html.indexOf('href="/src/styles/global.css"');

    expect(scriptAt).toBeGreaterThan(-1);
    expect(stylesheetAt).toBeGreaterThan(scriptAt);
    expect(html).toContain('data-theme');
    expect(html).toContain("matchMedia('(prefers-color-scheme: dark)')");
    expect(html).toContain('localStorage.getItem(key)');
  });

  it('is an inline classic script, not a remote module', () => {
    const head = html.slice(0, html.indexOf('</head>'));
    expect(head).toMatch(/<script>[\s\S]*\(function \(\) \{/);
    expect(head).not.toMatch(/<script[^>]+src=/);
  });
});

