/**
 * Z-Notes theme mapping for simple-mind-map (node N24).
 *
 * The library ships a `default` theme and accepts a full theme config through
 * `MindMap.defineTheme(name, config)` / the `theme` constructor option. We
 * build that config from Z-Notes' N40 design tokens (`--bg`, `--bg-card`,
 * `--text`, `--accent`, `--border`, …) so the map follows the app's current
 * dark/light theme instead of the library's green defaults.
 *
 * `buildThemeConfig` is pure: the caller resolves token names to concrete CSS
 * colors (via `getComputedStyle`) and passes them in. Plain strings are used
 * because the library writes these into SVG presentation attributes, where
 * `var(--…)` cannot resolve.
 */
export interface ThemeTokens {
  /** Canvas background (`--bg`). */
  background: string;
  /** Node surface (`--bg-card`). */
  surface: string;
  /** Primary text (`--text`). */
  text: string;
  /** Secondary text (`--text-muted`). */
  textMuted: string;
  /** Accent / root fill (`--accent`). */
  accent: string;
  /** Text on the accent fill (`--color-accent-contrast`). */
  accentContrast: string;
  /** Hairline borders (`--border`). */
  border: string;
  /** Connector lines (`--border-strong`). */
  line: string;
}

const FONT_FAMILY =
  "'Segoe UI Variable Text', 'Segoe UI', 'Microsoft YaHei UI', 'Microsoft YaHei', system-ui, sans-serif";

/** Build a simple-mind-map theme config from resolved Z-Notes token colors. */
export function buildThemeConfig(tokens: ThemeTokens): Record<string, unknown> {
  return {
    backgroundColor: tokens.background,
    lineColor: tokens.line,
    lineWidth: 2,
    lineStyle: 'curve',
    root: {
      fillColor: tokens.accent,
      color: tokens.accentContrast,
      borderColor: tokens.accent,
      fontFamily: FONT_FAMILY,
      fontSize: 16,
      fontWeight: 'bold',
      borderRadius: 6,
    },
    second: {
      fillColor: tokens.surface,
      color: tokens.text,
      borderColor: tokens.border,
      borderWidth: 1,
      fontFamily: FONT_FAMILY,
      fontSize: 14,
      borderRadius: 6,
    },
    node: {
      fillColor: 'transparent',
      color: tokens.textMuted,
      borderColor: 'transparent',
      borderWidth: 0,
      fontFamily: FONT_FAMILY,
      fontSize: 13,
    },
    generalization: {
      fillColor: tokens.surface,
      color: tokens.text,
      borderColor: tokens.border,
      borderWidth: 1,
      fontFamily: FONT_FAMILY,
      borderRadius: 6,
    },
  };
}