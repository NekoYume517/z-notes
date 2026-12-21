/**
 * Self-contained HTML export (also the shared layout source for PDF export).
 *
 * Markdown is rendered with markdown-it (`html: false` so raw HTML is shown as
 * text, never executed), math is rendered by KaTeX, code blocks are highlighted
 * by highlight.js when the language is known, and local images resolved to data
 * URLs are embedded directly. The result is one UTF-8 HTML file with no
 * external stylesheet or script.
 */
import 'katex/dist/katex.min.css';
import katexRawCss from 'katex/dist/katex.min.css?raw';
import type { Token } from 'markdown-it';

import {
  MAX_EMBEDDED_ATTACHMENT_BYTES,
  attachmentKind,
  attachmentTypeLabel,
  dataUrlByteSize,
  formatFileSize,
  normalizeNoteTitle,
  type NoteExportInput,
  type NoteExportRenderDeps,
} from './formats';
import {
  attachmentInfoFromToken,
  createExportMarkdownIt,
  getAttr,
  mathDisplayMode,
  prepareExportTokens,
  setAttr,
  type ExportAttachmentInfo,
} from './markdown';

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Page-level styles used only by the standalone HTML file. */
export const EXPORT_PAGE_CSS = `
* { box-sizing: border-box; }
html { color-scheme: light; }
html, body { margin: 0; padding: 0; }
body {
  background: #f3f4f6;
  color: #1f2328;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
  -webkit-font-smoothing: antialiased;
}
@page { size: A4; margin: 16mm; }
@media print {
  body { background: #ffffff; color: #1f2328; }
  .znote-export {
    max-width: none;
    margin: 0;
    padding: 0;
    border-radius: 0;
    box-shadow: none;
  }
}
`.trim();

/** Scoped `.znote-export` styles shared by HTML export and PDF capture. */
export const EXPORT_BASE_CSS = `
.znote-export {
  color-scheme: light;
  color: #1f2328;
  max-width: 860px;
  margin: 32px auto;
  padding: 48px 56px;
  background: #ffffff;
  border-radius: 12px;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.08);
  font-size: 16px;
  line-height: 1.75;
  overflow-wrap: break-word;
  word-break: break-word;
}
.znote-export .note-title {
  margin: 0 0 0.9em;
  color: #1f2328;
  font-size: 2em;
  line-height: 1.3;
  font-weight: 700;
  letter-spacing: -0.01em;
}
.znote-export h1, .znote-export h2, .znote-export h3,
.znote-export h4, .znote-export h5, .znote-export h6 {
  margin: 1.4em 0 0.6em;
  color: #1f2328;
  line-height: 1.35;
  font-weight: 650;
}
.znote-export h1 { font-size: 1.65em; }
.znote-export h2 { font-size: 1.4em; }
.znote-export h3 { font-size: 1.22em; }
.znote-export h4 { font-size: 1.08em; }
.znote-export h5 { font-size: 1em; }
.znote-export h6 { font-size: 0.92em; letter-spacing: 0.02em; color: #57606a; }
.znote-export p { margin: 0 0 0.9em; color: #1f2328; }
.znote-export a { color: #2563eb; text-decoration: underline; text-underline-offset: 2px; }
.znote-export strong { font-weight: 650; }
.znote-export del, .znote-export s { color: #6b7280; }
.znote-export blockquote {
  margin: 0 0 0.9em;
  padding: 0.1em 1em;
  border-left: 3px solid #d0d7de;
  color: #57606a;
}
.znote-export ul, .znote-export ol { margin: 0 0 0.9em; padding-left: 1.6em; color: #1f2328; }
.znote-export ul { list-style: disc; }
.znote-export ol { list-style: decimal; }
.znote-export ul ul { list-style: circle; }
.znote-export ul ul ul { list-style: square; }
.znote-export li { margin: 0.2em 0; color: #1f2328; }
.znote-export li > p { margin: 0; }
.znote-export li.task-item { list-style: none; }
.znote-export .task-checkbox {
  display: inline-block;
  margin-right: 0.35em;
  color: #2563eb;
  font-size: 1.05em;
  line-height: 1;
}
.znote-export code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  font-size: 0.9em;
  padding: 0.15em 0.35em;
  border-radius: 4px;
  color: #24292f;
  background: #f3f4f6;
}
.znote-export pre {
  margin: 0 0 1em;
  padding: 14px 16px;
  border: 1px solid #e5e7eb;
  border-radius: 10px;
  background: #f6f8fa;
  color: #24292f;
  overflow-x: auto;
  line-height: 1.55;
}
.znote-export pre code {
  padding: 0;
  background: transparent;
  font-size: 0.88em;
  white-space: pre;
}
.znote-export table {
  width: 100%;
  margin: 0 0 1em;
  border-collapse: collapse;
  font-size: 0.95em;
}
.znote-export th, .znote-export td {
  padding: 7px 10px;
  border: 1px solid #d0d7de;
  color: #1f2328;
  text-align: left;
  vertical-align: top;
}
.znote-export th { background: #f6f8fa; font-weight: 600; }
.znote-export hr { border: 0; border-top: 1px solid #d0d7de; margin: 1.5em 0; }
.znote-export img { max-width: 100%; height: auto; border-radius: 6px; }
.znote-export .math-block { margin: 0.9em 0; color: #1f2328; overflow-x: auto; text-align: center; }
.znote-export .math-inline { color: inherit; white-space: nowrap; }
.znote-export .katex { color: inherit; }
.znote-export .math-eqno { color: #57606a; font-size: 0.9em; margin-left: 0.4em; }
.znote-export .attachment-link {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.35em;
  padding: 0.35em 0.75em;
  border: 1px solid #d0d7de;
  border-radius: 8px;
  background: #f6f8fa;
  color: #1f2328;
  text-decoration: none;
}
.znote-export .attachment-icon { flex: none; }
.znote-export .attachment-meta { color: #57606a; font-size: 0.85em; }
.znote-export .attachment-note { color: #374151; }
.znote-export .attachment-media { display: inline-flex; flex-direction: column; gap: 0.35em; max-width: 100%; }
.znote-export .attachment-media audio,
.znote-export .attachment-media video { max-width: 100%; }
.znote-export .attachment-media video { border-radius: 8px; }
.znote-export .attachment-caption { display: inline-flex; align-items: center; gap: 0.35em; color: #374151; font-size: 0.92em; }
.znote-export .hljs-keyword, .znote-export .hljs-doctag, .znote-export .hljs-literal,
.znote-export .hljs-template-tag, .znote-export .hljs-template-variable { color: #cf222e; }
.znote-export .hljs-string, .znote-export .hljs-char { color: #116329; }
.znote-export .hljs-number, .znote-export .hljs-symbol, .znote-export .hljs-bullet { color: #0550ae; }
.znote-export .hljs-comment, .znote-export .hljs-quote { color: #6e7781; font-style: italic; }
.znote-export .hljs-title, .znote-export .hljs-function { color: #8250df; }
.znote-export .hljs-type, .znote-export .hljs-class { color: #953800; }
.znote-export .hljs-attr, .znote-export .hljs-attribute, .znote-export .hljs-property { color: #0f766e; }
.znote-export .hljs-tag, .znote-export .hljs-name, .znote-export .hljs-selector-tag,
.znote-export .hljs-selector-class, .znote-export .hljs-selector-id { color: #bf3989; }
.znote-export .hljs-built_in, .znote-export .hljs-builtin-name { color: #0550ae; }
.znote-export .hljs-meta { color: #6e7781; }
.znote-export .hljs-operator, .znote-export .hljs-punctuation { color: #24292f; }
.znote-export .hljs-regexp { color: #116329; }
.znote-export .hljs-deletion { color: #cf222e; }
.znote-export .hljs-addition { color: #116329; }

/* PDF capture container: fixed 680px column, margins come from jsPDF. */
.znote-export.znote-export-pdf {
  width: 680px;
  max-width: none;
  margin: 0;
  padding: 0;
  border-radius: 0;
  box-shadow: none;
  background: #ffffff;
  font-size: 15px;
  line-height: 1.7;
}
.znote-export.znote-export-pdf .note-title { font-size: 1.9em; }
`.trim();

export interface HtmlParts {
  title: string;
  /** Inner HTML of the `<article>`: title heading + rendered Markdown. */
  bodyHtml: string;
}

type KatexLike = { renderToString(source: string, options?: Record<string, unknown>): string };
type HighlightLike = {
  getLanguage(name: string): unknown;
  highlight(code: string, options: { language: string; ignoreIllegals?: boolean }): { value: string };
};

export interface HtmlPartsOptions {
  /**
   * PDF capture: non-image attachments are rendered as plain attachment notes
   * (no download links to local `assets/` paths or huge media elements).
   */
  forPdf?: boolean;
}

interface LinkStackEntry {
  kind: 'default' | 'anchor' | 'media' | 'note';
  meta?: string;
}

function linkStack(env: unknown): LinkStackEntry[] {
  const holder = (env ?? {}) as { __znoteExportLinkStack?: LinkStackEntry[] };
  if (!holder.__znoteExportLinkStack) holder.__znoteExportLinkStack = [];
  return holder.__znoteExportLinkStack;
}

function attachmentMeta(info: ExportAttachmentInfo): { label: string; size: number; sizeText: string } {
  const size = info.resolved?.dataUrl ? dataUrlByteSize(info.resolved.dataUrl) : 0;
  return {
    label: attachmentTypeLabel(info.mime, info.filename),
    size,
    sizeText: size > 0 ? formatFileSize(size) : '',
  };
}

/**
 * Render the note body to an HTML fragment plus its CSS-free structure.
 * Shared by the standalone HTML exporter and the PDF canvas capture.
 */
export async function renderHtmlParts(
  input: NoteExportInput,
  deps: NoteExportRenderDeps = {},
  options: HtmlPartsOptions = {},
): Promise<HtmlParts> {
  const forPdf = options.forPdf === true;
  const md = await createExportMarkdownIt();
  const [katexModule, hljsModule] = await Promise.all([
    import('katex').catch(() => null),
    import('highlight.js/lib/common').catch(() => null),
  ]);
  const katex = katexModule
    ? (((katexModule as unknown as { default?: KatexLike }).default ?? katexModule) as unknown as KatexLike)
    : null;
  const hljs = hljsModule
    ? (((hljsModule as unknown as { default?: HighlightLike }).default ?? hljsModule) as unknown as HighlightLike)
    : null;

  if (hljs) {
    md.options.highlight = (code: string, lang: string) => {
      const language = (lang ?? '').trim().split(/\s+/)[0].toLowerCase();
      if (!language) return '';
      try {
        if (!hljs.getLanguage(language)) return '';
        return hljs.highlight(code, { language, ignoreIllegals: true }).value;
      } catch {
        return '';
      }
    };
  }

  const tokens = await prepareExportTokens(md, input.markdown, deps.resolveImage);

  const renderMath = (token: Token): string => {
    const display = mathDisplayMode(token.type);
    const source = token.content ?? '';
    let html: string;
    try {
      html = katex
        ? katex.renderToString(source, {
            displayMode: display,
            throwOnError: false,
            strict: 'ignore',
            output: 'html',
          })
        : `<code>${escapeHtml(source)}</code>`;
    } catch {
      html = `<code>${escapeHtml(source)}</code>`;
    }
    const equationNumber =
      token.type === 'math_block_eqno' && token.info
        ? `<span class="math-eqno">(${escapeHtml(token.info)})</span>`
        : '';
    return display
      ? `<div class="math-block">${html}${equationNumber}</div>\n`
      : `<span class="math-inline">${html}</span>`;
  };
  for (const type of ['math_inline', 'math_inline_double', 'math_block', 'math_block_eqno']) {
    md.renderer.rules[type] = (list, index) => renderMath(list[index]);
  }

  md.renderer.rules.task_checkbox = (list, index) => {
    const checked = !!(list[index].meta as { checked?: boolean } | null)?.checked;
    return `<span class="task-checkbox" role="img" aria-label="${checked ? '已完成' : '未完成'}">${checked ? '☑' : '☐'}</span>`;
  };

  md.renderer.rules.image = (list, index) => {
    const token = list[index];
    const src = getAttr(token, 'src') ?? '';
    const alt = token.content ?? '';
    const title = getAttr(token, 'title');
    const width = (token.meta as { width?: number | null } | null)?.width ?? null;
    const attrs = [`src="${escapeHtml(src)}"`, `alt="${escapeHtml(alt)}"`];
    if (title) attrs.push(`title="${escapeHtml(title)}"`);
    if (width) attrs.push(`width="${Math.round(width)}"`);
    return `<img ${attrs.join(' ')} loading="lazy">`;
  };

  md.renderer.rules.link_open = (list, index, renderOptions, env) => {
    const token = list[index];
    const href = getAttr(token, 'href') ?? '';
    const stack = linkStack(env);
    const info = attachmentInfoFromToken(token);
    if (info) {
      const { label, size, sizeText } = attachmentMeta(info);
      const meta = `${label}${sizeText ? ` · ${sizeText}` : ''}`;
      const resolved = info.resolved;
      const tooLarge = size > MAX_EMBEDDED_ATTACHMENT_BYTES;
      const kind = attachmentKind(info.mime, info.filename);
      if (forPdf) {
        stack.push({ kind: 'note', meta });
        return '<span class="attachment-note"><span class="attachment-icon" aria-hidden="true">📎</span> 附件：';
      }
      if (resolved?.dataUrl && !tooLarge && (kind === 'audio' || kind === 'video')) {
        stack.push({ kind: 'media', meta });
        const tag = kind === 'audio' ? 'audio' : 'video';
        const mediaAttrs =
          kind === 'video'
            ? ' controls preload="metadata" playsinline'
            : ' controls preload="metadata"';
        return `<span class="attachment-media"><${tag}${mediaAttrs} src="${escapeHtml(resolved.dataUrl)}"></${tag}><span class="attachment-caption"><span class="attachment-icon" aria-hidden="true">📎</span>`;
      }
      if (resolved?.dataUrl && !tooLarge) {
        stack.push({ kind: 'anchor', meta });
        return `<a class="attachment-link" href="${escapeHtml(resolved.dataUrl)}" download="${escapeHtml(info.filename)}" title="${escapeHtml(info.filename)}"><span class="attachment-icon" aria-hidden="true">📎</span>`;
      }
      if (resolved?.dataUrl && tooLarge) {
        stack.push({ kind: 'note', meta: `${meta}，文件过大未内嵌` });
        return '<span class="attachment-note"><span class="attachment-icon" aria-hidden="true">📎</span> ';
      }
      // Unresolved local attachment: fall back to the original link.
      stack.push({ kind: 'default' });
      return md.renderer.renderToken(list, index, renderOptions);
    }
    if (/^https?:\/\//i.test(href)) {
      setAttr(token, 'target', '_blank');
      setAttr(token, 'rel', 'noopener noreferrer');
    }
    stack.push({ kind: 'default' });
    return md.renderer.renderToken(list, index, renderOptions);
  };

  md.renderer.rules.link_close = (list, index, renderOptions, env) => {
    const stack = linkStack(env);
    const entry = stack.pop();
    if (!entry || entry.kind === 'default') {
      return md.renderer.renderToken(list, index, renderOptions);
    }
    const meta = escapeHtml(entry.meta ?? '');
    if (entry.kind === 'anchor') {
      return `<span class="attachment-meta">${meta}</span></a>`;
    }
    if (entry.kind === 'media') {
      return `<span class="attachment-meta">${meta}</span></span></span>`;
    }
    return ` <span class="attachment-meta">（${meta}）</span></span>`;
  };

  const title = normalizeNoteTitle(input.title);
  const env: Record<string, unknown> = {};
  const body = md.renderer.render(tokens, md.options, env);
  return {
    title,
    bodyHtml: `<h1 class="note-title">${escapeHtml(title)}</h1>\n${body}`,
  };
}

export function wrapHtmlDocument(input: HtmlParts, katexCss: string = katexRawCss): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(input.title)}</title>
<style>
${EXPORT_PAGE_CSS}
${EXPORT_BASE_CSS}
${katexCss}
</style>
</head>
<body>
<article class="znote-export">
${input.bodyHtml}
</article>
</body>
</html>
`;
}

export async function renderHtmlNote(
  input: NoteExportInput,
  deps: NoteExportRenderDeps = {},
): Promise<string> {
  const [parts, fonts] = await Promise.all([
    renderHtmlParts(input, deps),
    import('./katexFonts').catch(() => null),
  ]);
  // Embed woff2 fonts as data URLs so the standalone HTML renders formulas
  // offline with no relative `fonts/…` references.
  const katexCss = fonts ? fonts.inlineKatexFontCss(katexRawCss) : katexRawCss;
  return wrapHtmlDocument(parts, katexCss);
}
