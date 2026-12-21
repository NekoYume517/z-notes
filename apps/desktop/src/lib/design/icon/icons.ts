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
 *
 * The heading 1–6 icons are font-text glyphs (Arial/sans-serif, weight 500),
 * rendered with the same stroked outline style as the rest of the set so
 * they stay crisp without hand-drawn paths. The paragraph (pilcrow) and
 * callout (message-square-warning) glyphs use the official path data from
 * the open-source Lucide icon set (ISC License), embedded here as local
 * inline path data.
 */

export interface IconTextRun {
  /** Literal text to render inside the SVG (font glyphs such as "H" / "4"). */
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly fontSize: number;
  readonly fontWeight?: number | string;
  readonly fontFamily?: string;
}

export interface IconDefinition {
  /** One or more SVG path `d` strings; all share the icon's stroke settings. */
  readonly paths: readonly string[];
  /** Optional font-text runs (stroke-styled by the parent SVG). */
  readonly texts?: readonly IconTextRun[];
}

export const ICONS = {
  home: { paths: ['M3 10 12 3l9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1Z'] },
  columns: { paths: ['M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM10 4v16'] },
  focus: { paths: ['M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5'] },
  command: { paths: ['M9 9H6a3 3 0 1 1 3-3v12a3 3 0 1 1-3-3h12a3 3 0 1 1-3 3V6a3 3 0 1 1 3 3Z'] },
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
  'folder-add': {
    paths: [
      'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
      'M16 13v6M13 16h6',
    ],
  },
  'file-add': {
    paths: [
      'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z',
      'M14 3v5h5',
      'M16 13v6M13 16h6',
    ],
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
  clock: {
    paths: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z', 'M12 7v5l3.5 2'],
  },
  table: {
    paths: [
      'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
      'M3 9h18M3 15h18M9 3v18M15 3v18',
    ],
  },
  'row-add-above': { paths: ['M4 12h16v7H4Z', 'M12 3v5M9.5 5.5h5'] },
  'row-add-below': { paths: ['M4 5h16v7H4Z', 'M12 16v5M9.5 18.5h5'] },
  'col-add-left': { paths: ['M12 4h8v16h-8Z', 'M3 12h5M5.5 9.5v5'] },
  'col-add-right': { paths: ['M4 4h8v16H4Z', 'M16 12h5M18.5 9.5v5'] },
  'row-delete': { paths: ['M4 8h16v8H4Z', 'M9 12h6'] },
  'col-delete': { paths: ['M7 4h10v16H7Z', 'M9 12h6'] },
  'table-delete': { paths: ['M4 4h16v16H4Z', 'M9 9l6 6M15 9l-6 6'] },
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
  'undo': { paths: ['M9 5l-5 5 5 5M4 10h10a5 5 0 0 1 0 10'] },
  'redo': { paths: ['M15 5l5 5-5 5m5-5H10a5 5 0 0 0 0 10'] },
  'h1': {
    paths: [],
    texts: [
      { text: 'H', x: 2, y: 19, fontSize: 20, fontFamily: 'Arial, sans-serif', fontWeight: 400 },
      { text: '1', x: 17, y: 19, fontSize: 11, fontFamily: 'Arial, sans-serif', fontWeight: 400 },
    ],
  },
  'h2': {
    paths: [],
    texts: [
      { text: 'H', x: 2, y: 19, fontSize: 20, fontFamily: 'Arial, sans-serif', fontWeight: 400 },
      { text: '2', x: 17, y: 19, fontSize: 11, fontFamily: 'Arial, sans-serif', fontWeight: 400 },
    ],
  },
  'h3': {
    paths: [],
    texts: [
      { text: 'H', x: 2, y: 19, fontSize: 20, fontFamily: 'Arial, sans-serif', fontWeight: 400 },
      { text: '3', x: 17, y: 19, fontSize: 11, fontFamily: 'Arial, sans-serif', fontWeight: 400 },
    ],
  },
  'h4': {
    paths: [],
    texts: [
      { text: 'H', x: 2, y: 19, fontSize: 20, fontFamily: 'Arial, sans-serif', fontWeight: 400 },
      { text: '4', x: 17, y: 19, fontSize: 11, fontFamily: 'Arial, sans-serif', fontWeight: 400 },
    ],
  },
  'h5': {
    paths: [],
    texts: [
      { text: 'H', x: 2, y: 19, fontSize: 20, fontFamily: 'Arial, sans-serif', fontWeight: 400 },
      { text: '5', x: 17, y: 19, fontSize: 11, fontFamily: 'Arial, sans-serif', fontWeight: 400 },
    ],
  },
  'h6': {
    paths: [],
    texts: [
      { text: 'H', x: 2, y: 19, fontSize: 20, fontFamily: 'Arial, sans-serif', fontWeight: 400 },
      { text: '6', x: 17, y: 19, fontSize: 11, fontFamily: 'Arial, sans-serif', fontWeight: 400 },
    ],
  },
  paragraph: { paths: ['M13 4v16', 'M17 4v16', 'M19 4H9.5a4.5 4.5 0 0 0 0 9H13'] },
  image: {
    paths: [
      'M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z',
      'M4 16l4.5-4.5 4 4 2.5-2.5L20 18',
      'M9 8.5h.01',
    ],
  },
  'bold': { paths: ['M6 12h7a4 4 0 0 1 0 8H6V4h6a4 4 0 0 1 0 8'] },
  'italic': { paths: ['M11 4h8M5 20h8m2-16L9 20'] },
  'strike': { paths: ['M4 12h16m-3-5c-1-4-10-4-10 1 0 2 2 3 5 4m-5 5c2 4 10 4 10-1 0-2-2-3-5-4'] },
  'inlinecode': { paths: ['M8 6l-6 6 6 6m8-12 6 6-6 6'] },
  'codeblock': { paths: ['M3 4h18v16H3zM10 9l-3 3 3 3m4-6 3 3-3 3'] },
  'quote': { paths: ['M9 6c-4 2-5 5-5 9v2h6v-6H5m14-5c-4 2-5 5-5 9v2h6v-6h-5'] },
  'ordered': { paths: ['M10 6h11m-11 6h11m-11 6h11M4 4l1-1v5m-2 5a2 2 0 0 1 4 0c0 2-4 4-4 6h4'] },
  'bullet': { paths: ['M10 6h11m-11 6h11m-11 6h11M4 6h.01M4 12h.01M4 18h.01'] },
  'task': { paths: ['M3 4h18v16H3zM7 12l4 4 6-8'] },
  'outdent': { paths: ['M4 6h16', 'M4 18h16', 'M12 12h8', 'M5 12h5', 'M8 9L5 12l3 3'] },
  'indent': { paths: ['M4 6h16', 'M4 18h16', 'M13 12h7', 'M4 12h5', 'M10 9l3 3-3 3'] },
  'hr': { paths: ['M4 12h16'] },
  'attachment': { paths: ['M8 14l7-7a2 2 0 0 1 3 3l-9 9a4 4 0 0 1-6-6l9-9'] },
  'comment': { paths: ['M4 4h16v13H9l-5 4z'] },
  'comment-add': { paths: ['M4 4h16v13H9l-5 4zM9 10h6m-3-3v6'] },
  more: { paths: ['M5 12h.01M12 12h.01M19 12h.01'] },
  grip: { paths: ['M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01'] },
  'chevron-left': { paths: ['M15 18l-6-6 6-6'] },
  'chevron-right': { paths: ['M9 18l6-6-6-6'] },
  'chevron-down': { paths: ['M6 9l6 6 6-6'] },
  'chevron-up': { paths: ['M6 15l6-6 6 6'] },
  replace: { paths: ['M4 7h13M14 4l3 3-3 3M20 17H7M10 14l-3 3 3 3'] },
  'arrow-left': { paths: ['M19 12H5', 'M11 18l-6-6 6-6'] },
  'arrow-right': { paths: ['M5 12h14', 'M13 6l6 6-6 6'] },
  'arrow-up': { paths: ['M12 19V5', 'M6 11l6-6 6 6'] },
  'arrow-down': { paths: ['M12 5v14', 'M6 13l6 6 6-6'] },
  tree: { paths: ['M5 3v18', 'M5 8h5', 'M5 16h5', 'M10 6h5v4h-5Z', 'M10 14h5v4h-5Z'] },
  check: { paths: ['M20 6L9 17l-5-5'] },
  download: { paths: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M7 10l5 5 5-5', 'M12 15V3'] },
  copy: {
    paths: [
      'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2',
      'M8 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2Z',
    ],
  },
  cut: {
    paths: [
      'M6 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
      'M6 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
      'M8.12 8.12 12 12',
      'M20 4 8.12 15.88',
      'M14.8 14.8 20 20',
    ],
  },
  paste: {
    paths: [
      'M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2',
      'M9 3h6a1 1 0 0 1 1 1v2H8V4a1 1 0 0 1 1-1Z',
    ],
  },
  'select-all': {
    paths: [
      'M4 8V5a1 1 0 0 1 1-1h3',
      'M16 4h3a1 1 0 0 1 1 1v3',
      'M20 16v3a1 1 0 0 1-1 1h-3',
      'M8 20H5a1 1 0 0 1-1-1v-3',
      'M8 9h8v6H8Z',
    ],
  },
  select: { paths: ['M4 4h16v16H4z', 'M8 12l3 3 6-8'] },
  'open-external': {
    paths: [
      'M14 4h6v6',
      'M20 4l-9 9',
      'M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4',
    ],
  },
  'open-in-folder': {
    paths: [
      'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
      'M10 14l4-4m0 0h-3m3 0v3',
    ],
  },
  export: {
    paths: ['M12 15V4', 'M8 8l4-4 4 4', 'M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3'],
  },
  'callout-info': {
    paths: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M12 11v5', 'M12 8h.01'],
  },
  'callout-note': {
    paths: ['M6 3h9l3 3v15H6Z', 'M9 10h6', 'M9 14h6', 'M9 18h4'],
  },
  'callout-success': {
    paths: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M8.5 12.5l2.5 2.5 4.5-5'],
  },
  'callout-warning': {
    paths: ['M12 4l9 16H3Z', 'M12 10v4', 'M12 17h.01'],
  },
  'callout-danger': {
    paths: ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M9 9l6 6M15 9l-6 6'],
  },
  'callout-default': {
    paths: ['M5 4h14v16H5Z', 'M8 9h8', 'M8 13h8', 'M8 17h5'],
  },
  callout: {
    paths: [
      'M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z',
      'M12 15h.01',
      'M12 7v4',
    ],
  },
  'details-toggle': {
    paths: [
      'M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z',
      'M9 10l3 3 3-3',
    ],
  },
  math: {
    paths: ['M18 5H6l6 7-6 7h12'],
  },
  'math-inline': {
    paths: ['M17 6H7l5 6-5 6h10', 'M18 18h3'],
  },
  'math-block': {
    paths: ['M4 5h16v14H4Z', 'M16 9H8l4 3-4 3h8'],
  },
  'align-left': { paths: ['M4 6h16M4 10h10M4 14h16M4 18h10'] },
  'align-center': { paths: ['M4 6h16M7 10h10M4 14h16M7 18h10'] },
  'align-right': { paths: ['M4 6h16M10 10h10M4 14h16M10 18h10'] },
  // Vertical cell alignment: a cell outline with the content bar at the top,
  // middle or bottom (the vertical counterpart of the horizontal align icons).
  'valign-top': { paths: ['M4 4h16v16H4Z', 'M7 8h10'] },
  'valign-middle': { paths: ['M4 4h16v16H4Z', 'M7 12h10'] },
  'valign-bottom': { paths: ['M4 4h16v16H4Z', 'M7 16h10'] },
  'table-align': {
    paths: [
      'M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z',
      'M8 8h.01M12 8h.01M16 8h.01M8 12h.01M12 12h.01M16 12h.01M8 16h.01M12 16h.01M16 16h.01',
    ],
  },
  'table-left-top': { paths: ['M4 4h16v16H4Z', 'M7 8h6M7 11.5h5'] },
  'table-center-top': { paths: ['M4 4h16v16H4Z', 'M9 8h6M10 11.5h4'] },
  'table-right-top': { paths: ['M4 4h16v16H4Z', 'M11 8h6M12 11.5h5'] },
  'table-left-middle': { paths: ['M4 4h16v16H4Z', 'M7 10.5h6M7 14h5'] },
  'table-center-middle': { paths: ['M4 4h16v16H4Z', 'M9 10.5h6M10 14h4'] },
  'table-right-middle': { paths: ['M4 4h16v16H4Z', 'M11 10.5h6M12 14h5'] },
  'table-left-bottom': { paths: ['M4 4h16v16H4Z', 'M7 13h6M7 16.5h5'] },
  'table-center-bottom': { paths: ['M4 4h16v16H4Z', 'M9 13h6M10 16.5h4'] },
  'table-right-bottom': { paths: ['M4 4h16v16H4Z', 'M11 13h6M12 16.5h5'] },
  close: { paths: ['M18 6L6 18M6 6l12 12'] },
  // Account footer in the functional rail: a person outline and a sign-out arrow.
  user: {
    paths: ['M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z', 'M4 20a8 8 0 0 1 16 0'],
  },
  logout: {
    paths: ['M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4', 'M16 17l5-5-5-5', 'M21 12H9'],
  },
  // AI assistant: a four-point sparkle plus a small companion star.
  ai: {
    paths: [
      'M11 3l2 5.2L18.2 10 13 12l-2 5.2L9 12 3.8 10 9 8.2Z',
      'M19 14.5v4M17 16.5h4',
    ],
  },
} as const satisfies Record<string, IconDefinition>;

export type IconName = keyof typeof ICONS;

/** Stable, ordered list of every icon key (handy for galleries and tests). */
export const ICON_NAMES = Object.keys(ICONS) as IconName[];
