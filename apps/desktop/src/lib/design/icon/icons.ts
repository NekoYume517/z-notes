/**
 * N39 — inline stroke icon set.
 *
 * Pure SVG path data on a 24×24 viewBox, drawn with `stroke="currentColor"`
 * (see IconLabel.svelte for the shared stroke settings). No external icon
 * library, no network, no `<image>`: every glyph is path data that inherits
 * the surrounding text color, so a single set works on both the dark and the
 * light N40 skins.
 *
 * Each entry lists one or more path `d` strings; a single `<path>` may hold
 * several sub-paths, and glyphs that need disjoint strokes (e.g. search's ring
 * plus handle) use more than one entry. Everything is authored on the 24-unit
 * grid with round caps/joins so line weight stays uniform.
 */

export interface IconDefinition {
  /** One or more SVG path `d` strings; all share the icon's stroke settings. */
  paths: readonly string[];
}

export const ICONS = {
  menu: { paths: ['M4 6h16M4 12h16M4 18h16'] },
  search: {
    paths: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Z', 'M20 20l-4.34-4.34'],
  },
  plus: { paths: ['M12 5v14M5 12h14'] },
  settings: {
    paths: [
      'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
      'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z',
    ],
  },
  file: {
    paths: ['M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z', 'M14 3v5h5'],
  },
  folder: {
    paths: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z'],
  },
  tag: {
    paths: [
      'M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82Z',
      'M7 7h.01',
    ],
  },
  star: {
    paths: ['M12 3l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.8 6.2 21l1.1-6.5L2.6 9.8l6.5-.9Z'],
  },
  trash: {
    paths: [
      'M3 6h18',
      'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
      'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6',
      'M10 11v6M14 11v6',
    ],
  },
  calendar: {
    paths: [
      'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
      'M3 9h18',
      'M8 3v4M16 3v4',
    ],
  },
  table: {
    paths: [
      'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
      'M3 9h18M3 15h18M9 3v18M15 3v18',
    ],
  },
  board: { paths: ['M4 4h4v12H4Z', 'M10 4h4v16h-4Z', 'M16 4h4v9h-4Z'] },
  chart: { paths: ['M3 3v18h18', 'M8 17V11M13 17V7M18 17v-4'] },
  graph: { paths: ['M3 3v18h18', 'M6 15l4-5 3 3 5-7'] },
  share: {
    paths: [
      'M18 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
      'M6 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
      'M18 22a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
      'M8.6 13.5l6.8 3.9M15.4 6.6L8.6 10.5',
    ],
  },
  link: {
    paths: [
      'M10 13a5 5 0 0 0 7.07 0l3-3A5 5 0 0 0 13 3.93l-1.5 1.5',
      'M14 11a5 5 0 0 0-7.07 0l-3 3A5 5 0 0 0 9 20.07l1.5-1.5',
    ],
  },
  more: { paths: ['M5 12h.01M12 12h.01M19 12h.01'] },
  'chevron-left': { paths: ['M15 18l-6-6 6-6'] },
  'chevron-right': { paths: ['M9 18l6-6-6-6'] },
  check: { paths: ['M20 6L9 17l-5-5'] },
  close: { paths: ['M18 6L6 18M6 6l12 12'] },
} as const satisfies Record<string, IconDefinition>;

export type IconName = keyof typeof ICONS;

/** Stable, ordered list of every icon key (handy for galleries and tests). */
export const ICON_NAMES = Object.keys(ICONS) as IconName[];
