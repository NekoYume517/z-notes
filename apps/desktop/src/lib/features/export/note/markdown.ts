/**
 * Shared Markdown -> token preparation for every export format.
 *
 * The editor's Markdown is parsed by markdown-it (with `markdown-it-texmath`
 * tokenizing `$...$` / `$$...$$` the same way the workspace parser does). The
 * token stream is then normalized once so all renderers agree on:
 *
 *  - task list items (`- [ ]` / `- [x]`): the marker is stripped from the text
 *    and a `task_checkbox` inline token is prepended;
 *  - images: local relative references are resolved through `resolveImage`
 *    and their `src` replaced with a self-contained data URL (resolution
 *    failures keep the original reference);
 *  - the editor-only `#znotes-w=<px>` width fragment is exposed as token meta.
 */
import type { MarkdownIt, Token } from 'markdown-it';

import { parseWidthRef } from '../../editor/md/attachment-markdown';
import type { ExportImage, ExportImageResolver } from './formats';

export interface ExportTokenPrepareResult {
  tokens: Token[];
}

/** Create a markdown-it instance wired with the workspace's math tokenizers. */
export async function createExportMarkdownIt(): Promise<MarkdownIt> {
  const [{ default: MarkdownItCtor }, { default: texmath }] = await Promise.all([
    import('markdown-it'),
    import('markdown-it-texmath'),
  ]);
  const md = new (MarkdownItCtor as unknown as new (options: Record<string, unknown>) => MarkdownIt)({
    html: false,
    linkify: false,
    breaks: false,
    typographer: false,
  });
  const rules = texmath.rules.dollars;
  for (const rule of rules.inline) {
    md.inline.ruler.before('escape', rule.name, texmath.inline(rule));
  }
  for (const rule of rules.block) {
    md.block.ruler.before('fence', rule.name, texmath.block(rule), {
      alt: ['paragraph', 'reference', 'blockquote', 'list'],
    });
  }
  return md;
}

export function getAttr(token: Token, name: string): string | null {
  if (!token.attrs) return null;
  for (const [key, value] of token.attrs) {
    if (key === name) return value === null || value === undefined ? null : String(value);
  }
  return null;
}

export function setAttr(token: Token, name: string, value: string): void {
  if (!token.attrs) token.attrs = [];
  for (const entry of token.attrs) {
    if (entry[0] === name) {
      entry[1] = value;
      return;
    }
  }
  token.attrs.push([name, value]);
}

export function isMathToken(type: string): boolean {
  return (
    type === 'math_inline' ||
    type === 'math_inline_double' ||
    type === 'math_block' ||
    type === 'math_block_eqno'
  );
}

export function mathDisplayMode(type: string): boolean {
  return type !== 'math_inline';
}

function makeToken(type: string, tag: string, nesting: 0 | 1 | -1): Token {
  return {
    type,
    tag,
    attrs: null,
    map: null,
    nesting,
    level: 0,
    children: null,
    content: '',
    markup: '',
    info: '',
    meta: null,
    block: false,
    hidden: false,
  } as Token;
}

const TASK_PREFIX = /^\[([ xX])\][ \t]+/;

/** A local reference worth resolving: relative path, no URL scheme or `//`. */
export function isLocalImageRef(src: string): boolean {
  const value = (src ?? '').trim();
  if (!value) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return false;
  if (value.startsWith('//')) return false;
  return true;
}

/**
 * Parse `markdown` and normalize task lists + images in place.
 *
 * Image resolution runs in parallel; each failure leaves the original `src`
 * untouched so the export still contains a readable (if unresolved) image.
 */
export async function prepareExportTokens(
  md: MarkdownIt,
  markdown: string,
  resolveImage?: ExportImageResolver,
): Promise<Token[]> {
  const tokens = md.parse(markdown ?? '', {});

  // Task list items: `- [ ] item` / `- [x] item` inside bullet lists.
  const listStack: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type === 'bullet_list_open' || token.type === 'ordered_list_open') {
      listStack.push(token.type);
      continue;
    }
    if (token.type === 'bullet_list_close' || token.type === 'ordered_list_close') {
      listStack.pop();
      continue;
    }
    if (token.type !== 'list_item_open') continue;
    if (listStack[listStack.length - 1] !== 'bullet_list_open') continue;
    let inlineIndex = -1;
    for (let probe = index + 1; probe < tokens.length; probe += 1) {
      const next = tokens[probe];
      if (next.type === 'list_item_close' && next.level === token.level) break;
      if (next.type === 'inline') {
        inlineIndex = probe;
        break;
      }
      if (next.type === 'bullet_list_open' || next.type === 'ordered_list_open') break;
    }
    if (inlineIndex < 0) continue;
    const inline = tokens[inlineIndex];
    const children = inline.children ?? [];
    const firstText = children.find((child) => child.type === 'text');
    if (!firstText) continue;
    const match = TASK_PREFIX.exec(firstText.content);
    if (!match) continue;
    const checked = match[1].toLowerCase() === 'x';
    token.meta = { ...(token.meta ?? {}), task: true, checked };
    setAttr(token, 'class', 'task-item');
    firstText.content = firstText.content.slice(match[0].length);
    const checkbox = makeToken('task_checkbox', '', 0);
    checkbox.content = checked ? 'checked' : 'unchecked';
    checkbox.meta = { checked };
    children.unshift(checkbox);
    inline.children = children;
  }

  // Images: collect local references, resolve them once, then rewrite `src`.
  const imageTokens: Token[] = [];
  const collect = (list: Token[]): void => {
    for (const token of list) {
      if (token.type === 'image') imageTokens.push(token);
      if (token.children) collect(token.children);
    }
  };
  collect(tokens);

  const pending = new Set<string>();
  for (const token of imageTokens) {
    const src = getAttr(token, 'src') ?? '';
    if (!src || !resolveImage || !isLocalImageRef(src)) continue;
    pending.add(src);
  }
  const resolved = new Map<string, ExportImage | null>();
  await Promise.all(
    Array.from(pending).map(async (src) => {
      try {
        const image = await resolveImage!(src);
        resolved.set(src, image ?? null);
      } catch {
        resolved.set(src, null);
      }
    }),
  );

  for (const token of imageTokens) {
    const originalSrc = getAttr(token, 'src') ?? '';
    const width = parseWidthRef(originalSrc);
    const image = resolved.get(originalSrc) ?? null;
    token.meta = {
      ...(token.meta ?? {}),
      width,
      originalSrc,
      image,
      resolved: !!image,
    };
    if (image?.dataUrl) setAttr(token, 'src', image.dataUrl);
  }

  return tokens;
}
