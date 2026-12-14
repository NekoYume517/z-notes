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
 * view is installed; `parseDOM` is omitted because the editor initialises from
 * a ProseMirror document rather than from pasted DOM.
 *
 * Module boundary: this module is imported only by the lazily-loaded editor
 * (`createEditor` / `Editor.svelte`), never by the first-paint bundle.
 */
import {
  Schema,
  type DOMOutputSpec,
  type MarkSpec,
  type NodeSpec,
} from 'prosemirror-model';

/* -------------------------------------------------------------------------- */
/* Node specs                                                                  */
/* -------------------------------------------------------------------------- */

function tableAlignment(align: unknown): Record<string, string> {
  if (align === 'left' || align === 'center' || align === 'right') {
    return { style: `text-align: ${align}` };
  }
  return {};
}

const nodes: Record<string, NodeSpec> = {
  doc: {
    content: 'block+',
    toDOM: (): DOMOutputSpec => ['div', 0],
  },

  paragraph: {
    content: 'inline*',
    group: 'block',
    toDOM: (): DOMOutputSpec => ['p', 0],
  },

  heading: {
    attrs: { level: { default: 1 } },
    content: 'inline*',
    group: 'block',
    defining: true,
    toDOM: (node): DOMOutputSpec => [`h${Number(node.attrs.level) || 1}`, 0],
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
  },

  blockquote: {
    content: 'block+',
    group: 'block',
    defining: true,
    toDOM: (): DOMOutputSpec => ['blockquote', 0],
  },

  bullet_list: {
    content: 'list_item+',
    group: 'block',
    toDOM: (): DOMOutputSpec => ['ul', 0],
  },

  ordered_list: {
    attrs: { start: { default: 1 } },
    content: 'list_item+',
    group: 'block',
    toDOM: (node): DOMOutputSpec => ['ol', { start: Number(node.attrs.start) || 1 }, 0],
  },

  list_item: {
    content: 'paragraph block*',
    group: 'block',
    defining: true,
    toDOM: (): DOMOutputSpec => ['li', 0],
  },

  task_list: {
    content: 'task_item+',
    group: 'block',
    defining: true,
    toDOM: (): DOMOutputSpec => ['ul', { class: 'znote-task-list' }, 0],
  },

  task_item: {
    attrs: { checked: { default: false } },
    content: 'paragraph block*',
    group: 'block',
    defining: true,
    toDOM: (node): DOMOutputSpec => [
      'li',
      { class: 'znote-task-item', 'data-checked': String(node.attrs.checked === true) },
      0,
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
      const codeAttrs: Record<string, string> = params.length
        ? { class: `language-${params.split(/\s+/)[0]}` }
        : {};
      return ['pre', ['code', codeAttrs, 0]];
    },
  },

  table: {
    content: 'table_row+',
    group: 'block',
    isolating: true,
    toDOM: (): DOMOutputSpec => ['table', ['tbody', 0]],
  },

  table_row: {
    content: '(table_header | table_cell)+',
    toDOM: (): DOMOutputSpec => ['tr', 0],
  },

  table_header: {
    attrs: { align: { default: null } },
    content: 'block+',
    defining: true,
    toDOM: (node): DOMOutputSpec => ['th', tableAlignment(node.attrs.align), 0],
  },

  table_cell: {
    attrs: { align: { default: null } },
    content: 'block+',
    defining: true,
    toDOM: (node): DOMOutputSpec => ['td', tableAlignment(node.attrs.align), 0],
  },

  hr: {
    group: 'block',
    toDOM: (): DOMOutputSpec => ['hr'],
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
      const attrs: Record<string, string> = {
        class: 'znote-attachment',
        'data-filename': filename,
      };
      // Keep the static fallback identical to before when there is no caption,
      // but never lose one that the Markdown layer carried in.
      if (caption.length > 0) attrs['data-caption'] = caption;
      return ['span', attrs, filename];
    },
  },
};

/* -------------------------------------------------------------------------- */
/* Mark specs                                                                  */
/* -------------------------------------------------------------------------- */

const marks: Record<string, MarkSpec> = {
  strong: {
    toDOM: (): DOMOutputSpec => ['strong', 0],
  },
  em: {
    toDOM: (): DOMOutputSpec => ['em', 0],
  },
  strike: {
    toDOM: (): DOMOutputSpec => ['s', 0],
  },
  code: {
    code: true,
    toDOM: (): DOMOutputSpec => ['code', 0],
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
