/**
 * Shared Markdown -> token preparation for every export format.
 *
 * The editor's Markdown is parsed by markdown-it (with `markdown-it-texmath`
 * tokenizing `$...$` / `$$...$$` the same way the workspace parser does). The
 * token stream is then normalized once so all renderers agree on:
 *
 *  - task list items (`- [ ]` / `- [x]`): the marker is stripped from the text
 *    and a `task_checkbox` inline token is prepended;
 *  - images and local attachment links: markdown-it percent-encodes non-ASCII
 *    destinations, so local references are decoded before calling
 *    `resolveImage` (trying decoded → canonical `assets/<name>` → raw href),
 *    and resolved payloads are attached as token meta;
 *  - the editor-only `#znotes-w=<px>` width fragment is exposed as token meta.
 */
import type { MarkdownIt, Token } from 'markdown-it';

import { parseWidthRef } from '../../editor/md/attachment-markdown';
import {
  assetRefCandidates,
  assetTailFromDecoded,
  decodeLocalRef,
  isLocalRef,
  isMimeType,
  localRefBasename,
  mimeFromDataUrl,
  mimeFromFilename,
  type ExportImage,
  type ExportImageResolver,
} from './formats';

export interface ExportTokenPrepareResult {
  tokens: Token[];
}

export interface ExportAttachmentInfo {
  /** Resolved data URL payload, or null when the attachment could not be read. */
  resolved: ExportImage | null;
  filename: string;
  mime: string;
  /** Non-MIME title/caption (MIME titles are folded into `mime`). */
  caption: string;
  originalHref: string;
  decodedHref: string;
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
  return isLocalRef(src);
}

function normalizeResolved(got: ExportImage | null | undefined, candidate: string): ExportImage | null {
  if (!got || typeof got.dataUrl !== 'string') return null;
  const dataUrl = got.dataUrl.trim();
  if (!dataUrl.startsWith('data:')) return null;
  const filename = (got.filename ?? '').trim() || localRefBasename(candidate) || undefined;
  const mime =
    (got.mime ?? '').trim().toLowerCase() ||
    mimeFromDataUrl(dataUrl) ||
    (filename ? mimeFromFilename(filename) : undefined);
  return { dataUrl, filename, mime };
}

/**
 * Parse `markdown` and normalize task lists, images and local attachment
 * links in place.
 *
 * Resolution failures (null, throw, non-data URL) degrade to unresolved tokens
 * so renderers can keep the original text/reference or print an attachment
 * description without blocking the export.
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

  const imageTokens: Token[] = [];
  const linkTargets: Array<{ token: Token; label: string }> = [];
  const collect = (list: Token[]): void => {
    for (let index = 0; index < list.length; index += 1) {
      const token = list[index];
      if (token.type === 'image') imageTokens.push(token);
      if (token.type === 'link_open') {
        let label = '';
        let depth = 0;
        for (let probe = index + 1; probe < list.length; probe += 1) {
          const inner = list[probe];
          if (inner.type === 'link_open') {
            depth += 1;
          } else if (inner.type === 'link_close') {
            if (depth === 0) break;
            depth -= 1;
          } else if (inner.type === 'text' || inner.type === 'code_inline') {
            label += inner.content;
          } else if (inner.type === 'softbreak' || inner.type === 'hardbreak') {
            label += ' ';
          }
        }
        linkTargets.push({ token, label: label.trim() });
      }
      if (token.children) collect(token.children);
    }
  };
  collect(tokens);

  // One resolver call per distinct candidate list; resolved images and
  // attachment links share the cache.
  const cache = new Map<string, ExportImage | null>();
  async function resolveRef(raw: string): Promise<ExportImage | null> {
    if (!resolveImage) return null;
    const candidates = assetRefCandidates(raw);
    if (candidates.length === 0) return null;
    const key = candidates.join('\u0001');
    if (cache.has(key)) return cache.get(key) ?? null;
    let found: ExportImage | null = null;
    for (const candidate of candidates) {
      try {
        const got = await resolveImage(candidate);
        const normalized = normalizeResolved(got, candidate);
        if (normalized) {
          found = normalized;
          break;
        }
      } catch {
        /* Try the next candidate spelling. */
      }
    }
    cache.set(key, found);
    return found;
  }

  await Promise.all(
    imageTokens.map(async (token) => {
      const originalSrc = getAttr(token, 'src') ?? '';
      const width = parseWidthRef(originalSrc);
      const decodedSrc = decodeLocalRef(originalSrc);
      let image: ExportImage | null = null;
      if (originalSrc && isLocalRef(originalSrc)) {
        image = await resolveRef(originalSrc);
      }
      token.meta = {
        ...(token.meta ?? {}),
        width,
        originalSrc,
        decodedSrc,
        image,
        resolved: !!image,
      };
      if (image?.dataUrl) setAttr(token, 'src', image.dataUrl);
    }),
  );

  await Promise.all(
    linkTargets.map(async ({ token, label }) => {
      const originalHref = getAttr(token, 'href') ?? '';
      const rawTitle = (getAttr(token, 'title') ?? '').trim();
      if (!originalHref || !isLocalRef(originalHref)) return;
      const decodedHref = decodeLocalRef(originalHref);
      const assetRef = assetTailFromDecoded(decodedHref) !== null;
      const mimeFromTitle = isMimeType(rawTitle) ? rawTitle.toLowerCase() : '';
      if (!assetRef && !mimeFromTitle) return;
      const resolved = await resolveRef(originalHref);
      const resolvedFilename =
        (resolved?.filename ?? '').trim() ||
        localRefBasename(decodedHref) ||
        localRefBasename(originalHref) ||
        '附件';
      // The editor writes attachment cards with the file name as the link
      // label; prefer that friendly name when it looks like a file name.
      const useLabel =
        label.length > 0 &&
        label.length <= 160 &&
        !/[\\/]/.test(label) &&
        /\.[A-Za-z0-9]{1,8}$/.test(label);
      const filename = useLabel ? label : resolvedFilename;
      const mime =
        (resolved?.mime ?? '').trim().toLowerCase() ||
        mimeFromTitle ||
        mimeFromFilename(filename) ||
        '';
      const info: ExportAttachmentInfo = {
        resolved,
        filename,
        mime,
        caption: rawTitle && !mimeFromTitle ? rawTitle : '',
        originalHref,
        decodedHref,
      };
      token.meta = { ...(token.meta ?? {}), attachment: info };
    }),
  );

  return tokens;
}

export function attachmentInfoFromToken(token: Token): ExportAttachmentInfo | null {
  const meta = token.meta as { attachment?: ExportAttachmentInfo } | null;
  return meta?.attachment ?? null;
}
