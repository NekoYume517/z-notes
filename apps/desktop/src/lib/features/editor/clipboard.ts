/**
 * Rich-text clipboard support for the editor.
 *
 * ProseMirror builds the clipboard HTML from each schema type's `toDOM` and
 * parses pasted HTML back through `DOMParser.fromSchema(schema)` (using the
 * schema's `parseDOM` rules). This module adds the pieces the raw schema
 * rules cannot express on their own:
 *
 * * tolerant clean-up of external HTML before parsing (drop document metadata,
 *   and wrap bare inline runs such as `<b>bold</b>` or a lone `<img>` in a
 *   paragraph so the parser always sees valid block structure);
 * * a `clipboardParser` view prop that applies that clean-up to the DOM
 *   ProseMirror already extracted from the clipboard, without touching
 *   ProseMirror's own `data-pm-slice` structured-copy path;
 * * a plain-text serializer that includes image alt text / attachment file
 *   names and uses single newlines between blocks, so the plain-text flavour
 *   of a copy is readable and never duplicates text.
 *
 * Word / Google Docs inline styles (`style="font-weight:700"`, etc.) are
 * handled by the schema's `parseDOM` style rules; this module only deals with
 * document-level structure.
 */
import {
  DOMParser as PMDOMParser,
  type Node as PMNode,
  type ParseOptions,
  type Schema,
  type Slice,
} from 'prosemirror-model';

const BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
]);

const BLOCK_SELECTOR = Array.from(BLOCK_TAGS).join(',');

/** Metadata elements that must not become paragraph content. */
const JUNK_SELECTOR = 'meta,link,style,script,title,head,noscript,template';

/**
 * Wrapper elements for HTML fragments that the browser parser would drop when
 * inserted into a `<body>` context (a copied table row/cell, for example).
 * Mirrors the map ProseMirror's own `readHTML` uses.
 */
const WRAP_MAP: Record<string, string[]> = {
  tr: ['table', 'tbody'],
  td: ['table', 'tbody', 'tr'],
  th: ['table', 'tbody', 'tr'],
  tbody: ['table'],
  thead: ['table'],
  tfoot: ['table'],
  colgroup: ['table'],
  caption: ['table'],
  option: ['select'],
  optgroup: ['select'],
};

/**
 * Remove document-level metadata and wrap top-level inline runs in paragraphs.
 *
 * ProseMirror's HTML parser needs a block context to place text and inline
 * nodes; a fragment like `<b>hi</b>` otherwise parses to a bare text node at
 * the slice root. Internal ProseMirror copies carry `data-pm-slice` and are
 * already well-formed, so they are left untouched (their open-slice metadata
 * drives structured paste).
 */
export function normalizeClipboardRoot(root: HTMLElement): void {
  if (root.querySelector('[data-pm-slice]') !== null) return;
  for (const junk of Array.from(root.querySelectorAll(JUNK_SELECTOR))) {
    junk.remove();
  }

  const doc = root.ownerDocument;
  const isBlock = (node: Node): boolean => {
    if (node.nodeType !== 1) return false;
    const el = node as Element;
    if (BLOCK_TAGS.has(el.tagName.toLowerCase())) return true;
    // A custom wrapper around block content is a container, not inline text.
    return el.querySelector(BLOCK_SELECTOR) !== null;
  };
  const isMeaningful = (node: Node): boolean => {
    if (node.nodeType === 3) return (node.nodeValue ?? '').trim().length > 0;
    if (node.nodeType !== 1) return false;
    const el = node as Element;
    if (/^(?:br|img|hr)$/i.test(el.tagName)) return true;
    return (el.textContent ?? '').trim().length > 0 || el.querySelector('img,br') !== null;
  };

  let run: Node[] = [];
  const flush = (): void => {
    if (run.length === 0) return;
    if (!run.some(isMeaningful)) {
      run = [];
      return;
    }
    const paragraph = doc.createElement('p');
    root.insertBefore(paragraph, run[0]);
    for (const node of run) paragraph.appendChild(node);
    run = [];
  };

  for (const child of Array.from(root.childNodes)) {
    if (isBlock(child)) flush();
    else run.push(child);
  }
  flush();
}

/** Parse an HTML string into a detached container element (like clipboard HTML). */
export function htmlToClipboardRoot(html: string): HTMLElement {
  let source = html;
  // Clipboard HTML on Windows often begins with a `<meta charset>` preamble.
  const metas = /^(\s*<meta [^>]*>)*/i.exec(source);
  if (metas) source = source.slice(metas[0].length);
  const firstTag = /<([a-z][^>\s]+)/i.exec(source);
  const wrap = firstTag ? WRAP_MAP[firstTag[1].toLowerCase()] : undefined;
  if (wrap) {
    source =
      wrap.map((name) => `<${name}>`).join('') +
      source +
      wrap
        .map((name) => `</${name}>`)
        .reverse()
        .join('');
  }
  const doc = document.implementation.createHTMLDocument('');
  const body = doc.body;
  body.innerHTML = source;
  return body;
}

/**
 * ProseMirror `clipboardParser` that normalises external HTML fragments before
 * delegating to the schema's default parser (the same parser ProseMirror's
 * paste pipeline would otherwise instantiate).
 */
export function createClipboardParser(schema: Schema): PMDOMParser {
  const base = PMDOMParser.fromSchema(schema);
  class ZNotesClipboardParser extends PMDOMParser {
    constructor() {
      super(schema, base.rules);
    }

    override parseSlice(dom: Node, options?: ParseOptions): Slice {
      if (dom.nodeType === 1) normalizeClipboardRoot(dom as HTMLElement);
      return super.parseSlice(dom, options);
    }
  }
  return new ZNotesClipboardParser();
}

/**
 * Parse an HTML clipboard string into a ProseMirror document.
 *
 * Convenience wrapper around the same normalisation + schema parser the
 * editor uses for paste, exported so tests (and any host preview) can check
 * HTML -> document conversion without a mounted view.
 */
export function parsePastedHtml(schema: Schema, html: string): PMNode {
  const root = htmlToClipboardRoot(html);
  normalizeClipboardRoot(root);
  return PMDOMParser.fromSchema(schema).parse(root);
}

/**
 * Plain-text flavour of a copied selection.
 *
 * Uses one newline between blocks, and gives leaf atoms readable text (image
 * alt / source, attachment file name) rather than silently dropping them.
 * Each text node is visited once by `textBetween`, so nothing is duplicated.
 */
export function clipboardText(slice: Slice): string {
  return slice.content.textBetween(0, slice.content.size, '\n', (leaf) => {
    switch (leaf.type.name) {
      case 'hard_break':
        return '\n';
      case 'image':
        return String(leaf.attrs.alt || leaf.attrs.title || leaf.attrs.src || '');
      case 'attachment':
        return String(
          leaf.attrs.filename || leaf.attrs.caption || leaf.attrs.href || '',
        );
      case 'math_inline':
        return `$${String(leaf.attrs.source ?? '')}$`;
      case 'wiki_embed':
        return String(leaf.attrs.raw ?? '');
      case 'math_block':
        return `$$\n${String(leaf.attrs.source ?? '')}\n$$`;
      case 'html_block':
        return String(leaf.attrs.value ?? '');
      default:
        return '';
    }
  });
}
