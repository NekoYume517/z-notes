/**
 * Z-Notes editor schema (node N13).
 *
 * An independent, self-contained ProseMirror schema for the live editor. It is
 * modelled on the N12 markdown schema (`./md/parse.ts`) but deliberately kept
 * apart so the editor can evolve without touching the byte-exact markdown
 * round-trip contract. Where the two overlap the node/mark names match, so a
 * future adapter can move documents between them; where the editor needs more
 * (task lists, tables, attachments) only this schema grows.
 *
 * Every node carries a `toDOM` so the editor can render before any custom node
 * view is installed. `parseDOM` mirrors those renderings (plus tolerant rules
 * for HTML copied from web pages, Word and Google Docs) so rich-text paste and
 * ProseMirror's own clipboard round-trip reconstruct the nodes and marks.
 *
 * Module boundary: this module is imported only by the lazily-loaded editor
 * (`createEditor` / `Editor.svelte`), never by the first-paint bundle.
 */
import {
  Schema,
  type Attrs,
  type DOMOutputSpec,
  type MarkSpec,
  type NodeSpec,
} from 'prosemirror-model';

import { dimensionAttr, parseDimensionAttr } from './tableLayout';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

function tableAlignment(align: unknown, valign: unknown): Record<string, string> {
  const decls: string[] = [];
  if (align === 'left' || align === 'center' || align === 'right') {
    decls.push(`text-align: ${align}`);
  }
  if (valign === 'top' || valign === 'bottom' || valign === 'middle') {
    decls.push(`vertical-align: ${valign}`);
  }
  return decls.length > 0 ? { style: decls.join('; ') } : {};
}

/**
 * Paragraph / heading alignment attributes: only non-default alignment adds
 * an inline style + `data-align` marker (keeps unaligned DOM unchanged and
 * lets CSS (first-line indent) opt out for centered/right blocks).
 */
function textAlignment(align: unknown): Record<string, string> {
  if (align === 'center' || align === 'right') {
    return { style: `text-align: ${align}`, 'data-align': align };
  }
  return {};
}

function textAlignAttrs(dom: HTMLElement): Attrs {
  const raw = (inlineStyle(dom, 'text-align') || dom.getAttribute('align') || '')
    .trim()
    .toLowerCase();
  return { align: raw === 'center' || raw === 'right' ? raw : null };
}

/* -------------------------------------------------------------------------- */
/* Clipboard parsing helpers                                                   */
/* -------------------------------------------------------------------------- */

/** Block-level descendants that make a `div` a container rather than a paragraph. */
const BLOCK_CHILD_SELECTOR =
  'p,div,h1,h2,h3,h4,h5,h6,blockquote,pre,ul,ol,li,table,thead,tbody,tfoot,tr,td,th,hr,section,article,header,footer,aside,nav,figure,figcaption,dl,dt,dd,address,fieldset,form';

/**
 * A property from an element's inline style, read through the CSSOM when
 * available and falling back to the raw `style` attribute (Word and Google
 * Docs HTML is not always normalised by jsdom / older WebViews).
 */
function inlineStyle(dom: Element, prop: string): string {
  const el = dom as HTMLElement;
  let value = '';
  try {
    value = el.style?.getPropertyValue(prop) ?? '';
  } catch {
    value = '';
  }
  if (!value) {
    const raw = dom.getAttribute('style') ?? '';
    const wanted = prop.toLowerCase();
    for (const part of raw.split(';')) {
      const colon = part.indexOf(':');
      if (colon < 0) continue;
      if (part.slice(0, colon).trim().toLowerCase() === wanted) {
        value = part.slice(colon + 1).replace(/!important/gi, '').trim();
        break;
      }
    }
  }
  return value.trim().toLowerCase();
}

function weightIsBold(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === 'bold' || v === 'bolder') return true;
  if (v === 'normal' || v === 'lighter') return false;
  const numeric = Number(v);
  return Number.isFinite(numeric) && numeric >= 600;
}

/** `<b style="font-weight:normal">` (Google Docs' document wrapper) is not bold. */
function styleRejectsBold(dom: Element): boolean {
  const weight = inlineStyle(dom, 'font-weight');
  return weight.length > 0 && !weightIsBold(weight);
}

function styleIsItalic(value: string): boolean {
  const v = value.trim().toLowerCase();
  return v === 'italic' || v === 'oblique' || v.startsWith('oblique ');
}

function styleRejectsItalic(dom: Element): boolean {
  const style = inlineStyle(dom, 'font-style');
  return style.length > 0 && !styleIsItalic(style);
}

function styleRejectsStrike(dom: Element): boolean {
  const decoration =
    inlineStyle(dom, 'text-decoration') || inlineStyle(dom, 'text-decoration-line');
  return decoration.length > 0 && !/line-through/i.test(decoration);
}

function headingLevelFromWord(dom: Element): number | null {
  const cls = dom.getAttribute('class') ?? '';
  const match = /(?:^|\s)(?:Mso)?Heading([1-6])(?:\s|$)/i.exec(cls);
  if (match) return Number(match[1]);
  const outline = /mso-outline-level\s*:\s*([1-6])/i.exec(dom.getAttribute('style') ?? '');
  return outline ? Number(outline[1]) : null;
}

function codeBlockAttrs(dom: HTMLElement): Attrs {
  const code = dom.querySelector('code');
  const source = code ?? dom;
  const className = `${source.getAttribute('class') ?? ''} ${dom.getAttribute('class') ?? ''}`;
  const match = /(?:^|\s)(?:language|lang)-([^\s]+)/i.exec(className);
  const params =
    source.getAttribute('data-params') ??
    dom.getAttribute('data-params') ??
    match?.[1] ??
    source.getAttribute('data-language') ??
    dom.getAttribute('data-language') ??
    '';
  return { params: params.trim(), fence: '```' };
}

function cellAlignAttrs(dom: HTMLElement): Attrs {
  const raw = (inlineStyle(dom, 'text-align') || dom.getAttribute('align') || '')
    .trim()
    .toLowerCase();
  const align = raw === 'left' || raw === 'center' || raw === 'right' ? raw : null;
  const rawV = (inlineStyle(dom, 'vertical-align') || dom.getAttribute('valign') || '')
    .trim()
    .toLowerCase();
  const valign = rawV === 'top' || rawV === 'bottom' ? rawV : null;
  return { align, valign };
}

function taskItemAttrs(dom: HTMLElement): Attrs {
  const dataChecked = dom.getAttribute('data-checked');
  if (dataChecked !== null) {
    return { checked: dataChecked.trim().toLowerCase() === 'true' };
  }
  const box = dom.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
  return { checked: box !== null && (box.hasAttribute('checked') || box.checked === true) };
}

function optionalInteger(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/* -------------------------------------------------------------------------- */
/* Node specs                                                                  */
/* -------------------------------------------------------------------------- */

const nodes: Record<string, NodeSpec> = {
  doc: {
    content: 'block+',
    toDOM: (): DOMOutputSpec => ['div', 0],
  },

  paragraph: {
    // `placeholder` marks the auto-added trailing empty paragraph that keeps a
    // blank line at the bottom of the editor; it is never written to Markdown.
    attrs: { align: { default: null }, placeholder: { default: false } },
    content: 'inline*',
    group: 'block',
    toDOM: (node): DOMOutputSpec => ['p', textAlignment(node.attrs.align), 0],
    parseDOM: [
      { tag: 'p', getAttrs: textAlignAttrs },
      // Word wraps every paragraph in `<div>`, but a div that holds real
      // blocks (e.g. Word's `<div class=WordSection1><p>…`) is a transparent
      // container: rejecting the rule lets the parser unwrap its children.
      {
        tag: 'div',
        getAttrs: (dom: HTMLElement) =>
          dom.querySelector(BLOCK_CHILD_SELECTOR) !== null ? false : textAlignAttrs(dom),
      },
    ],
  },

  heading: {
    attrs: { level: { default: 1 }, align: { default: null } },
    content: 'inline*',
    group: 'block',
    defining: true,
    toDOM: (node): DOMOutputSpec => [
      `h${Number(node.attrs.level) || 1}`,
      textAlignment(node.attrs.align),
      0,
    ],
    parseDOM: [
      { tag: 'h1', getAttrs: (dom: HTMLElement) => ({ level: 1, ...textAlignAttrs(dom) }) },
      { tag: 'h2', getAttrs: (dom: HTMLElement) => ({ level: 2, ...textAlignAttrs(dom) }) },
      { tag: 'h3', getAttrs: (dom: HTMLElement) => ({ level: 3, ...textAlignAttrs(dom) }) },
      { tag: 'h4', getAttrs: (dom: HTMLElement) => ({ level: 4, ...textAlignAttrs(dom) }) },
      { tag: 'h5', getAttrs: (dom: HTMLElement) => ({ level: 5, ...textAlignAttrs(dom) }) },
      { tag: 'h6', getAttrs: (dom: HTMLElement) => ({ level: 6, ...textAlignAttrs(dom) }) },
      {
        tag: 'p',
        priority: 60,
        getAttrs: (dom: HTMLElement) => {
          const level = headingLevelFromWord(dom);
          return level === null ? false : { level, ...textAlignAttrs(dom) };
        },
      },
    ],
  },

  text: {
    group: 'inline',
  },

  hard_break: {
    // `soft` is carried from the Markdown schema: degraded blocks use a soft
    // break so their fallback paragraph serializes as a plain newline instead
    // of accumulating two trailing spaces per save.
    attrs: { soft: { default: false } },
    inline: true,
    group: 'inline',
    selectable: false,
    toDOM: (): DOMOutputSpec => ['br'],
    parseDOM: [{ tag: 'br' }],
  },

  blockquote: {
    content: 'block+',
    group: 'block',
    defining: true,
    toDOM: (): DOMOutputSpec => ['blockquote', 0],
    parseDOM: [{ tag: 'blockquote' }],
  },

  /** Docmost inline LaTeX math (`$...$`); rendered by its node view. */
  math_inline: {
    inline: true,
    group: 'inline',
    atom: true,
    selectable: true,
    attrs: { source: { default: '' } },
    toDOM: (node): DOMOutputSpec => [
      'span',
      {
        class: 'znote-math-inline',
        'data-source': String(node.attrs.source ?? ''),
      },
      String(node.attrs.source ?? ''),
    ],
    parseDOM: [
      {
        tag: 'span.znote-math-inline',
        priority: 60,
        getAttrs: (dom: HTMLElement) => ({
          source: dom.getAttribute('data-source') ?? dom.textContent ?? '',
        }),
      },
      {
        tag: 'span[data-type="mathInline"]',
        priority: 55,
        getAttrs: (dom: HTMLElement) => ({
          source: dom.getAttribute('data-source') ?? dom.textContent ?? '',
        }),
      },
    ],
  },

  /** Docmost display LaTeX math (`$$...$$`); rendered by its node view. */
  math_block: {
    group: 'block',
    atom: true,
    selectable: true,
    attrs: { source: { default: '' } },
    toDOM: (node): DOMOutputSpec => [
      'div',
      {
        class: 'znote-math-block',
        'data-source': String(node.attrs.source ?? ''),
      },
      String(node.attrs.source ?? ''),
    ],
    parseDOM: [
      {
        tag: 'div.znote-math-block',
        priority: 60,
        getAttrs: (dom: HTMLElement) => ({
          source: dom.getAttribute('data-source') ?? dom.textContent ?? '',
        }),
      },
      {
        tag: 'div[data-type="mathBlock"]',
        priority: 55,
        getAttrs: (dom: HTMLElement) => ({
          source: dom.getAttribute('data-source') ?? dom.textContent ?? '',
        }),
      },
    ],
  },

  /** Docmost callout (`:::info … :::`): editable block container with a type. */
  callout: {
    attrs: { type: { default: 'info' } },
    content: 'block+',
    group: 'block',
    defining: true,
    isolating: true,
    toDOM: (node): DOMOutputSpec => [
      'div',
      {
        class: 'znote-callout',
        'data-callout-type': String(node.attrs.type ?? 'info') || 'info',
      },
      0,
    ],
    parseDOM: [
      {
        tag: 'div.znote-callout',
        getAttrs: (dom: HTMLElement) => ({
          type: dom.getAttribute('data-callout-type') ?? 'info',
        }),
      },
    ],
  },

  /** Docmost toggle (`<details markdown="1">…</details>`). */
  details: {
    attrs: { open: { default: false } },
    content: 'details_summary details_content',
    group: 'block',
    defining: true,
    isolating: true,
    toDOM: (node): DOMOutputSpec => [
      'div',
      {
        class: 'znote-details',
        'data-open': String(node.attrs.open === true),
      },
      0,
    ],
    parseDOM: [
      {
        tag: 'div.znote-details',
        getAttrs: (dom: HTMLElement) => ({
          open: dom.getAttribute('data-open') === 'true' || dom.hasAttribute('open'),
        }),
      },
    ],
  },

  details_summary: {
    content: 'inline*',
    defining: true,
    toDOM: (): DOMOutputSpec => ['div', { class: 'znote-details-summary' }, 0],
    parseDOM: [
      {
        tag: 'div.znote-details-summary',
        priority: 60,
      },
    ],
  },

  details_content: {
    content: 'block+',
    defining: true,
    toDOM: (): DOMOutputSpec => ['div', { class: 'znote-details-content' }, 0],
    parseDOM: [
      {
        tag: 'div.znote-details-content',
        priority: 60,
      },
    ],
  },

  bullet_list: {
    content: 'list_item+',
    group: 'block',
    toDOM: (): DOMOutputSpec => ['ul', 0],
    parseDOM: [{ tag: 'ul' }],
  },

  ordered_list: {
    attrs: { start: { default: 1 } },
    content: 'list_item+',
    group: 'block',
    toDOM: (node): DOMOutputSpec => ['ol', { start: Number(node.attrs.start) || 1 }, 0],
    parseDOM: [
      {
        tag: 'ol',
        getAttrs: (dom: HTMLElement) => {
          const start = Number.parseInt(dom.getAttribute('start') ?? '', 10);
          return { start: Number.isFinite(start) && start > 0 ? start : 1 };
        },
      },
    ],
  },

  list_item: {
    content: 'paragraph block*',
    defining: true,
    toDOM: (): DOMOutputSpec => ['li', 0],
    parseDOM: [{ tag: 'li' }],
  },

  task_list: {
    content: 'task_item+',
    group: 'block',
    defining: true,
    toDOM: (): DOMOutputSpec => ['ul', { class: 'znote-task-list' }, 0],
    parseDOM: [
      { tag: 'ul.znote-task-list', priority: 60 },
      // Common exported task-list markup (GitHub / TipTap).
      { tag: 'ul.contains-task-list', priority: 60 },
      { tag: 'ul[data-type="taskList"]', priority: 60 },
    ],
  },

  task_item: {
    attrs: { checked: { default: false } },
    content: 'paragraph block*',
    defining: true,
    toDOM: (node): DOMOutputSpec => [
      'li',
      { class: 'znote-task-item', 'data-checked': String(node.attrs.checked === true) },
      0,
    ],
    parseDOM: [
      { tag: 'li.znote-task-item', priority: 60, getAttrs: taskItemAttrs },
      { tag: 'li.task-list-item', priority: 60, getAttrs: taskItemAttrs },
      { tag: 'li[data-type="taskItem"]', priority: 60, getAttrs: taskItemAttrs },
    ],
  },

  code_block: {
    // `fence` records the source fence (` ``` ` or `~~~`). The serializer still
    // lengthens it when the code body contains a longer run, so a four-backtick
    // fence around content that itself holds three backticks survives a save
    // instead of closing early and splitting the block in two.
    attrs: { params: { default: '' }, fence: { default: '```' } },
    content: 'text*',
    marks: '',
    group: 'block',
    code: true,
    defining: true,
    toDOM: (node): DOMOutputSpec => {
      const params = String(node.attrs.params ?? '').trim();
      const language = params.split(/\s+/)[0];
      const codeAttrs: Record<string, string> = params.length
        ? { class: `language-${language}` }
        : {};
      // Keep extra fence info (e.g. `ts title="a"`) across an HTML copy.
      if (params.length > 0 && params !== language) codeAttrs['data-params'] = params;
      return ['pre', ['code', codeAttrs, 0]];
    },
    parseDOM: [
      {
        tag: 'pre',
        preserveWhitespace: 'full',
        getAttrs: (dom: HTMLElement) => codeBlockAttrs(dom),
      },
    ],
  },

  table: {
    // Optional layout: per-column widths / per-row heights in CSS pixels.
    // `null` means the table has no stored layout and renders as a plain
    // full-width GFM table. Arrays keep their positions aligned with cells
    // across row/column edits (see `tableLayout.ts`).
    attrs: {
      colWidths: { default: null },
      rowHeights: { default: null },
      /** False when the first row renders as ordinary body cells (no header). */
      headerRow: { default: true },
    },
    content: 'table_row+',
    group: 'block',
    isolating: true,
    toDOM: (node): DOMOutputSpec => {
      const attrs: Record<string, string> = {};
      const cols = dimensionAttr(node.attrs.colWidths, 'cols');
      const rows = dimensionAttr(node.attrs.rowHeights, 'rows');
      if (cols !== null) attrs['data-col-widths'] = cols;
      if (rows !== null) attrs['data-row-heights'] = rows;
      if (node.attrs.headerRow === false) attrs['data-header-row'] = 'false';
      return ['table', attrs, ['tbody', 0]];
    },
    parseDOM: [
      {
        tag: 'table',
        getAttrs: (dom: HTMLElement) => ({
          colWidths: parseDimensionAttr(dom.getAttribute('data-col-widths'), 'cols'),
          rowHeights: parseDimensionAttr(dom.getAttribute('data-row-heights'), 'rows'),
          headerRow: dom.getAttribute('data-header-row') !== 'false',
        }),
      },
    ],
  },

  table_row: {
    content: '(table_header | table_cell)+',
    toDOM: (): DOMOutputSpec => ['tr', 0],
    parseDOM: [{ tag: 'tr' }],
  },

  table_header: {
    attrs: { align: { default: null }, valign: { default: null } },
    content: 'block+',
    defining: true,
    toDOM: (node): DOMOutputSpec => [
      'th',
      tableAlignment(node.attrs.align, node.attrs.valign),
      0,
    ],
    parseDOM: [{ tag: 'th', getAttrs: cellAlignAttrs }],
  },

  table_cell: {
    attrs: { align: { default: null }, valign: { default: null } },
    content: 'block+',
    defining: true,
    toDOM: (node): DOMOutputSpec => [
      'td',
      tableAlignment(node.attrs.align, node.attrs.valign),
      0,
    ],
    parseDOM: [{ tag: 'td', getAttrs: cellAlignAttrs }],
  },

  hr: {
    group: 'block',
    toDOM: (): DOMOutputSpec => ['hr'],
    parseDOM: [{ tag: 'hr' }],
  },

  /**
   * A raw HTML block, carried verbatim from the Markdown layer (N54).
   *
   * The editor cannot model arbitrary HTML, but it must not rewrite it: the
   * save path writes this source back byte-for-byte, including whitespace
   * inside `<pre>`. It is rendered as text in a `<pre>` (not interpreted), so
   * the document source is visible without executing it.
   */
  html_block: {
    attrs: { value: { default: '' } },
    group: 'block',
    atom: true,
    toDOM: (node): DOMOutputSpec => [
      'pre',
      { class: 'znote-html-block' },
      String(node.attrs.value ?? ''),
    ],
    parseDOM: [
      {
        tag: 'pre.znote-html-block',
        priority: 60,
        getAttrs: (dom: HTMLElement) => ({ value: dom.textContent ?? '' }),
      },
    ],
  },

  image: {
    inline: true,
    group: 'inline',
    draggable: true,
    attrs: { src: {}, alt: { default: '' }, title: { default: null } },
    toDOM: (node): DOMOutputSpec => [
      'img',
      {
        src: String(node.attrs.src ?? ''),
        alt: String(node.attrs.alt ?? ''),
        title: node.attrs.title == null ? null : String(node.attrs.title),
      },
    ],
    parseDOM: [
      {
        tag: 'img',
        getAttrs: (dom: HTMLElement) => {
          const direct = (dom.getAttribute('src') ?? '').trim();
          const lazy = (
            dom.getAttribute('data-src') ??
            dom.getAttribute('data-original') ??
            ''
          ).trim();
          // Lazy-loaded article images (WeChat, etc.) often carry a tiny
          // data: placeholder in `src` and the real address in `data-src`.
          const placeholder = /^data:image\/(?:gif|svg\+xml)/i.test(direct);
          const src = lazy.length > 0 && (direct.length === 0 || placeholder) ? lazy : direct || lazy;
          if (src.length === 0) return false;
          return {
            src,
            alt: dom.getAttribute('alt') ?? '',
            title: dom.getAttribute('title'),
          };
        },
      },
    ],
  },

  attachment: {
    inline: true,
    group: 'inline',
    atom: true,
    draggable: true,
    attrs: {
      href: { default: '' },
      filename: { default: '' },
      mime: { default: '' },
      /** Non-MIME title slot from Markdown (N48); never written alongside `mime`. */
      caption: { default: '' },
      size: { default: null },
    },
    toDOM: (node): DOMOutputSpec => {
      const filename = String(node.attrs.filename ?? '');
      const caption = String(node.attrs.caption ?? '');
      const href = String(node.attrs.href ?? '');
      const mime = String(node.attrs.mime ?? '');
      const attrs: Record<string, string> = {
        class: 'znote-attachment',
        'data-filename': filename,
      };
      // Keep the static fallback identical to before when there is no caption,
      // but never lose one that the Markdown layer carried in.
      if (caption.length > 0) attrs['data-caption'] = caption;
      // Carry the stored metadata through clipboard HTML so copying and
      // pasting an attachment inside the editor rebuilds the same card.
      if (href.length > 0) attrs['data-href'] = href;
      if (mime.length > 0) attrs['data-mime'] = mime;
      if (node.attrs.size !== null && node.attrs.size !== undefined) {
        attrs['data-size'] = String(node.attrs.size);
      }
      return ['span', attrs, filename];
    },
    parseDOM: [
      {
        tag: 'span.znote-attachment',
        getAttrs: (dom: HTMLElement) => ({
          href: dom.getAttribute('data-href') ?? '',
          filename: dom.getAttribute('data-filename') ?? (dom.textContent ?? '').trim(),
          mime: dom.getAttribute('data-mime') ?? '',
          caption: dom.getAttribute('data-caption') ?? '',
          size: optionalInteger(dom.getAttribute('data-size')),
        }),
      },
    ],
  },

  /**
   * Inline embed atom for `![[…]]` transclusions (item 26).
   *
   * `raw` keeps the exact Markdown source (`![[Target#Heading|alias]]`) so the
   * node round-trips byte-identically through editor↔Markdown conversions and
   * clipboard plain text; the NodeView resolves what it displays.
   */
  wiki_embed: {
    inline: true,
    group: 'inline',
    atom: true,
    draggable: true,
    selectable: true,
    attrs: { raw: { default: '' } },
    toDOM: (node): DOMOutputSpec => {
      const raw = String(node.attrs.raw ?? '');
      return [
        'span',
        { class: 'znote-wiki-embed', 'data-wiki-embed': raw },
        raw,
      ];
    },
    parseDOM: [
      {
        tag: 'span.znote-wiki-embed',
        priority: 60,
        getAttrs: (dom: HTMLElement) => ({
          raw: dom.getAttribute('data-wiki-embed') ?? (dom.textContent ?? '').trim(),
        }),
      },
    ],
  },
};

/* -------------------------------------------------------------------------- */
/* Mark specs                                                                  */
/* -------------------------------------------------------------------------- */

const marks: Record<string, MarkSpec> = {
  strong: {
    toDOM: (): DOMOutputSpec => ['strong', 0],
    parseDOM: [
      {
        tag: 'strong',
        getAttrs: (dom: HTMLElement) => (styleRejectsBold(dom) ? false : null),
      },
      {
        tag: 'b',
        getAttrs: (dom: HTMLElement) => (styleRejectsBold(dom) ? false : null),
      },
      {
        style: 'font-weight',
        getAttrs: (value: string) => (weightIsBold(value) ? null : false),
      },
    ],
  },
  em: {
    toDOM: (): DOMOutputSpec => ['em', 0],
    parseDOM: [
      {
        tag: 'em',
        getAttrs: (dom: HTMLElement) => (styleRejectsItalic(dom) ? false : null),
      },
      {
        tag: 'i',
        getAttrs: (dom: HTMLElement) => (styleRejectsItalic(dom) ? false : null),
      },
      {
        style: 'font-style',
        getAttrs: (value: string) => (styleIsItalic(value) ? null : false),
      },
    ],
  },
  strike: {
    toDOM: (): DOMOutputSpec => ['s', 0],
    parseDOM: [
      {
        tag: 's',
        getAttrs: (dom: HTMLElement) => (styleRejectsStrike(dom) ? false : null),
      },
      {
        tag: 'del',
        getAttrs: (dom: HTMLElement) => (styleRejectsStrike(dom) ? false : null),
      },
      {
        tag: 'strike',
        getAttrs: (dom: HTMLElement) => (styleRejectsStrike(dom) ? false : null),
      },
      {
        style: 'text-decoration',
        getAttrs: (value: string) => (/line-through/i.test(value) ? null : false),
      },
      {
        style: 'text-decoration-line',
        getAttrs: (value: string) => (/line-through/i.test(value) ? null : false),
      },
    ],
  },
  code: {
    code: true,
    toDOM: (): DOMOutputSpec => ['code', 0],
    parseDOM: [{ tag: 'code' }],
  },
  link: {
    attrs: { href: {}, title: { default: null } },
    inclusive: false,
    toDOM: (mark): DOMOutputSpec => [
      'a',
      {
        href: String(mark.attrs.href ?? ''),
        title: mark.attrs.title == null ? null : String(mark.attrs.title),
      },
      0,
    ],
    parseDOM: [
      {
        tag: 'a',
        getAttrs: (dom: HTMLElement) => {
          const href = dom.getAttribute('href');
          if (href === null || href.trim() === '') return false;
          const title = dom.getAttribute('title');
          return { href, title: title === null || title === '' ? null : title };
        },
      },
    ],
  },
};

/**
 * The editor's ProseMirror schema. Extended beyond N12's markdown schema with
 * `task_list` / `task_item`, `table` (header/cell/row), and `attachment`.
 */
export const editorSchema = new Schema({ nodes, marks });

/** A fresh, valid empty document: a single empty paragraph. */
export function createEmptyDoc(): ReturnType<typeof editorSchema.node> {
  return editorSchema.node('doc', null, [editorSchema.node('paragraph')]);
}
