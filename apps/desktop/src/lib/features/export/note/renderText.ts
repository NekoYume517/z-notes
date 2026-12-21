/**
 * Plain-text export: a readable outline of the note with no Markdown noise.
 *
 * Headings become underlined lines, lists keep markers, tables become padded
 * text columns, code blocks keep their line structure and images/links keep
 * their alt text / URLs.
 */
import type { Token } from 'markdown-it';

import {
  localRefBasename,
  normalizeNoteTitle,
  type NoteExportInput,
  type NoteExportRenderDeps,
} from './formats';
import {
  attachmentInfoFromToken,
  createExportMarkdownIt,
  getAttr,
  isMathToken,
  mathDisplayMode,
  prepareExportTokens,
  type ExportAttachmentInfo,
} from './markdown';

function findClose(tokens: Token[], openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < tokens.length; index += 1) {
    const nesting = tokens[index].nesting;
    if (nesting === 1) depth += 1;
    else if (nesting === -1) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return tokens.length - 1;
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  return width;
}

function padDisplay(text: string, width: number): string {
  const pad = width - displayWidth(text);
  return pad > 0 ? text + ' '.repeat(pad) : text;
}

function isExternalUrl(href: string): boolean {
  return /^(?:https?:|mailto:)/i.test(href.trim());
}

function inlineText(token: Token | undefined): string {
  if (!token) return '';
  if (token.type !== 'inline') return token.content ?? '';
  const parts: string[] = [];
  const links: Array<{
    href: string;
    start: number;
    attachment?: ExportAttachmentInfo;
  }> = [];
  for (const child of token.children ?? []) {
    switch (child.type) {
      case 'text':
        parts.push(child.content);
        break;
      case 'code_inline':
        parts.push(child.content);
        break;
      case 'softbreak':
        parts.push(' ');
        break;
      case 'hardbreak':
        parts.push('\n');
        break;
      case 'image': {
        const alt = (child.content ?? '').trim();
        const meta = child.meta as
          | { image?: { filename?: string } | null; decodedSrc?: string; originalSrc?: string }
          | null;
        const name =
          alt ||
          meta?.image?.filename ||
          localRefBasename(meta?.decodedSrc ?? meta?.originalSrc ?? '') ||
          '';
        parts.push(name ? `[图片：${name}]` : '[图片]');
        break;
      }
      case 'task_checkbox':
        // The list marker already carries `[ ]` / `[x]`.
        break;
      case 'link_open': {
        const href = getAttr(child, 'href') ?? '';
        links.push({
          href,
          start: parts.length,
          attachment: attachmentInfoFromToken(child) ?? undefined,
        });
        break;
      }
      case 'link_close': {
        const link = links.pop();
        if (link && link.href) {
          const inner = parts.slice(link.start).join('').trim();
          if (link.attachment) {
            const info = link.attachment;
            const mimeOrPath = info.mime || info.decodedHref || link.href;
            parts.splice(
              link.start,
              parts.length - link.start,
              `[附件] ${info.filename}（${mimeOrPath}）`,
            );
          } else if (!inner) {
            parts.splice(link.start, parts.length - link.start, link.href);
          } else if (isExternalUrl(link.href) && inner !== link.href) {
            parts.push(` (${link.href})`);
          }
        }
        break;
      }
      default:
        if (isMathToken(child.type)) {
          parts.push(mathDisplayMode(child.type) ? `\n${child.content.trim()}\n` : child.content.trim());
        }
        break;
    }
  }
  return parts.join('');
}

function prefixQuote(text: string): string {
  return text
    .split('\n')
    .map((line) => (line.length === 0 ? '>' : `> ${line}`))
    .join('\n');
}

function renderTable(tokens: Token[], start: number, end: number): string {
  const rows: string[][] = [];
  let current: string[] | null = null;
  let headerRows = 0;
  let inHeader = false;
  for (let index = start + 1; index < end; index += 1) {
    const token = tokens[index];
    if (token.type === 'thead_open') inHeader = true;
    if (token.type === 'thead_close') inHeader = false;
    if (token.type === 'tr_open') current = [];
    if (token.type === 'tr_close' && current) {
      rows.push(current);
      if (inHeader) headerRows += 1;
      current = null;
    }
    if ((token.type === 'th_open' || token.type === 'td_open') && current) {
      const inline = tokens[index + 1];
      current.push((inline && inline.type === 'inline' ? inlineText(inline) : '').replace(/\s+/g, ' ').trim());
    }
  }
  if (rows.length === 0) return '';
  const columns = Math.max(...rows.map((row) => row.length));
  const widths: number[] = [];
  for (let column = 0; column < columns; column += 1) {
    widths[column] = Math.max(3, ...rows.map((row) => displayWidth(row[column] ?? '')));
  }
  const lines = rows.map((row) =>
    widths.map((width, column) => padDisplay(row[column] ?? '', width)).join(' | '),
  );
  if (headerRows > 0) {
    lines.splice(headerRows, 0, widths.map((width) => '-'.repeat(width)).join('-+-'));
  }
  return lines.join('\n');
}

function renderList(
  tokens: Token[],
  start: number,
  end: number,
  ordered: boolean,
  startNumber: number,
): string[] {
  const items: string[] = [];
  let index = start;
  let itemNumber = startNumber;
  while (index < end) {
    const token = tokens[index];
    if (token.type !== 'list_item_open') {
      index += 1;
      continue;
    }
    const itemClose = findClose(tokens, index);
    const meta = token.meta as { task?: boolean; checked?: boolean } | null;
    const task = meta?.task ? !!meta.checked : null;
    const marker = task !== null ? `- ${task ? '[x]' : '[ ]'}` : ordered ? `${itemNumber}.` : '-';
    const parts: string[] = [];
    let first = true;
    let probe = index + 1;
    while (probe < itemClose) {
      const child = tokens[probe];
      if (child.type === 'paragraph_open') {
        const close = findClose(tokens, probe);
        const inline = tokens[probe + 1];
        const text = (inline && inline.type === 'inline' ? inlineText(inline) : '').trim();
        if (first) {
          parts.push(`${marker} ${text}`.replace(/\s+$/, ''));
          first = false;
        } else if (text) {
          parts.push(`  ${text}`);
        }
        probe = close + 1;
        continue;
      }
      if (child.type === 'bullet_list_open' || child.type === 'ordered_list_open') {
        const close = findClose(tokens, probe);
        const nestedOrdered = child.type === 'ordered_list_open';
        const nestedStart = nestedOrdered ? Number(getAttr(child, 'start') ?? '1') || 1 : 1;
        const nested = renderList(tokens, probe + 1, close, nestedOrdered, nestedStart);
        const pad = ' '.repeat(Math.min(6, marker.length + 1));
        for (const line of nested) parts.push(`${pad}${line}`);
        probe = close + 1;
        continue;
      }
      if (child.type === 'fence' || child.type === 'code_block') {
        for (const line of child.content.replace(/\n$/, '').split('\n')) {
          parts.push(`  ${line}`);
        }
        probe += 1;
        continue;
      }
      if (child.type === 'blockquote_open') {
        const close = findClose(tokens, probe);
        const blocks = renderBlocks(tokens, probe + 1, close);
        for (const block of blocks) {
          for (const line of prefixQuote(block).split('\n')) parts.push(`  ${line}`);
        }
        probe = close + 1;
        continue;
      }
      if (isMathToken(child.type)) {
        parts.push(`  ${child.content.trim()}`);
        probe += 1;
        continue;
      }
      probe += 1;
    }
    if (first) parts.push(marker);
    items.push(parts.join('\n'));
    index = itemClose + 1;
    itemNumber += 1;
  }
  return items;
}

function renderBlocks(tokens: Token[], start: number, end: number): string[] {
  const blocks: string[] = [];
  let index = start;
  while (index < end) {
    const token = tokens[index];
    if (token.type === 'heading_open') {
      const close = findClose(tokens, index);
      const inline = tokens[index + 1];
      const level = Number(token.tag.slice(1)) || 1;
      const text = (inline && inline.type === 'inline' ? inlineText(inline) : '').trim();
      if (text) {
        if (level <= 2) {
          const underline = level === 1 ? '=' : '-';
          blocks.push(`${text}\n${underline.repeat(Math.max(3, displayWidth(text)))}`);
        } else {
          blocks.push(text);
        }
      }
      index = close + 1;
      continue;
    }
    if (token.type === 'paragraph_open') {
      const close = findClose(tokens, index);
      const inline = tokens[index + 1];
      const text = (inline && inline.type === 'inline' ? inlineText(inline) : '').trim();
      if (text) blocks.push(text);
      index = close + 1;
      continue;
    }
    if (token.type === 'bullet_list_open' || token.type === 'ordered_list_open') {
      const close = findClose(tokens, index);
      const ordered = token.type === 'ordered_list_open';
      const startNumber = ordered ? Number(getAttr(token, 'start') ?? '1') || 1 : 1;
      const items = renderList(tokens, index + 1, close, ordered, startNumber);
      if (items.length > 0) blocks.push(items.join('\n'));
      index = close + 1;
      continue;
    }
    if (token.type === 'blockquote_open') {
      const close = findClose(tokens, index);
      const inner = renderBlocks(tokens, index + 1, close);
      if (inner.length > 0) blocks.push(prefixQuote(inner.join('\n\n')));
      index = close + 1;
      continue;
    }
    if (token.type === 'fence' || token.type === 'code_block') {
      const content = token.content.replace(/\n$/, '');
      if (content) blocks.push(content);
      index += 1;
      continue;
    }
    if (token.type === 'table_open') {
      const close = findClose(tokens, index);
      const table = renderTable(tokens, index, close);
      if (table) blocks.push(table);
      index = close + 1;
      continue;
    }
    if (token.type === 'hr') {
      blocks.push('---');
      index += 1;
      continue;
    }
    if (isMathToken(token.type)) {
      if (token.content.trim()) blocks.push(token.content.trim());
      index += 1;
      continue;
    }
    index += 1;
  }
  return blocks;
}

export async function renderTextNote(
  input: NoteExportInput,
  deps: NoteExportRenderDeps = {},
): Promise<string> {
  const md = await createExportMarkdownIt();
  const tokens = await prepareExportTokens(md, input.markdown, deps.resolveImage);
  const blocks = renderBlocks(tokens, 0, tokens.length);
  const title = normalizeNoteTitle(input.title);
  const body = blocks.join('\n\n').replace(/\s+$/, '');
  return body ? `${title}\n\n${body}\n` : `${title}\n`;
}
