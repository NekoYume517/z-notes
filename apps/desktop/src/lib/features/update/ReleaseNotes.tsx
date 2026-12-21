/**
 * Safe Markdown renderer for GitHub release notes.
 *
 * markdown-it parses with `html: false`, then tokens are converted to React
 * elements directly (no `dangerouslySetInnerHTML`), so raw HTML such as
 * `<script>` is shown as plain text. Links are limited to http(s)/mailto and
 * open in a new tab with `rel="noopener noreferrer"`; images are limited to
 * http(s). Supports headings, emphasis, strikethrough, lists, task lists,
 * blockquotes, tables, inline code, fenced code and links.
 */
import { memo, useMemo, type CSSProperties, type ReactNode } from 'react';
import MarkdownIt, { type Token } from 'markdown-it';
import './ReleaseNotes.css';

const markdown = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
  typographer: false,
});
// Let markdown-it tokenise every destination; the React renderer below
// enforces the allow-list itself so unsafe links never become anchors.
markdown.validateLink = () => true;

export function isSafeReleaseLink(href: string | null | undefined): boolean {
  return /^(https?:\/\/|mailto:)/i.test(String(href ?? '').trim());
}

export function isSafeReleaseImage(src: string | null | undefined): boolean {
  return /^https?:\/\//i.test(String(src ?? '').trim());
}

/** Turn `- [ ] item` / `- [x] item` list items into task items. */
function markTaskLists(tokens: Token[]): Token[] {
  const listStack: Token[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === 'bullet_list_open' || token.type === 'ordered_list_open') {
      listStack.push(token);
      continue;
    }
    if (token.type === 'bullet_list_close' || token.type === 'ordered_list_close') {
      listStack.pop();
      continue;
    }
    if (token.type !== 'list_item_open') continue;
    let depth = 1;
    let j = i + 1;
    let firstInline: Token | null = null;
    while (j < tokens.length && depth > 0) {
      const candidate = tokens[j];
      if (candidate.type === 'list_item_open') depth += 1;
      else if (candidate.type === 'list_item_close') depth -= 1;
      else if (depth === 1 && candidate.type === 'inline' && !firstInline) firstInline = candidate;
      j += 1;
    }
    const children = firstInline?.children;
    if (!firstInline || !children || children.length === 0) continue;
    const first = children[0];
    if (first.type !== 'text') continue;
    const match = /^\[([ xX])\](?:\s+|$)/.exec(first.content);
    if (!match) continue;
    const rest = first.content.slice(match[0].length);
    first.content = rest;
    if (rest === '') children.shift();
    const done = match[1].toLowerCase() === 'x';
    token.meta = { ...(token.meta ?? {}), task: done ? 'done' : 'todo' };
    const list = listStack[listStack.length - 1];
    if (list) list.meta = { ...(list.meta ?? {}), taskList: true };
  }
  return tokens;
}

function findClose(
  tokens: Token[],
  start: number,
  openType: string,
  closeType: string,
  end: number,
): number {
  let depth = 1;
  for (let i = start + 1; i < end; i += 1) {
    if (tokens[i].type === openType) depth += 1;
    else if (tokens[i].type === closeType) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return end;
}

function alignStyle(token: Token): CSSProperties | undefined {
  const style = String(token.attrGet('style') ?? '');
  const match = /text-align:\s*(left|center|right)/i.exec(style);
  if (!match) return undefined;
  return { textAlign: match[1].toLowerCase() as 'left' | 'center' | 'right' };
}

function renderInlineRange(
  tokens: Token[],
  start: number,
  end: number,
  keyPrefix: string,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let i = start;
  while (i < end) {
    const token = tokens[i];
    const key = `${keyPrefix}-${i}`;
    switch (token.type) {
      case 'text':
        if (token.content) nodes.push(token.content);
        i += 1;
        break;
      case 'code_inline':
        nodes.push(
          <code key={key} className="release-notes-inline-code">
            {token.content}
          </code>,
        );
        i += 1;
        break;
      case 'softbreak':
      case 'hardbreak':
        nodes.push(<br key={key} />);
        i += 1;
        break;
      case 'strong_open': {
        const close = findClose(tokens, i, 'strong_open', 'strong_close', end);
        nodes.push(<strong key={key}>{renderInlineRange(tokens, i + 1, close, key)}</strong>);
        i = close + 1;
        break;
      }
      case 'em_open': {
        const close = findClose(tokens, i, 'em_open', 'em_close', end);
        nodes.push(<em key={key}>{renderInlineRange(tokens, i + 1, close, key)}</em>);
        i = close + 1;
        break;
      }
      case 's_open': {
        const close = findClose(tokens, i, 's_open', 's_close', end);
        nodes.push(<del key={key}>{renderInlineRange(tokens, i + 1, close, key)}</del>);
        i = close + 1;
        break;
      }
      case 'link_open': {
        const close = findClose(tokens, i, 'link_open', 'link_close', end);
        const href = String(token.attrGet('href') ?? '').trim();
        const inner = renderInlineRange(tokens, i + 1, close, key);
        if (isSafeReleaseLink(href)) {
          nodes.push(
            <a
              key={key}
              className="release-notes-link"
              href={href}
              target="_blank"
              rel="noopener noreferrer"
            >
              {inner}
            </a>,
          );
        } else {
          nodes.push(
            <span key={key} className="release-notes-link-disabled" title="不支持的链接地址">
              {inner}
            </span>,
          );
        }
        i = close + 1;
        break;
      }
      case 'image': {
        const src = String(token.attrGet('src') ?? '').trim();
        const alt = token.content || src;
        if (isSafeReleaseImage(src)) {
          nodes.push(
            <img key={key} className="release-notes-image" src={src} alt={alt} loading="lazy" />,
          );
        } else {
          nodes.push(
            <span key={key} className="release-notes-link-disabled">
              {alt}
            </span>,
          );
        }
        i += 1;
        break;
      }
      case 'html_inline':
        // `html: false` keeps raw HTML as text tokens, but render defensively
        // as text if a plugin ever emits one.
        if (token.content) nodes.push(token.content);
        i += 1;
        break;
      default:
        if (token.content) nodes.push(token.content);
        i += 1;
        break;
    }
  }
  return nodes;
}

function renderInlineFromBlock(
  tokens: Token[],
  start: number,
  end: number,
  keyPrefix: string,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  for (let i = start; i < end; i += 1) {
    const token = tokens[i];
    if (token.type === 'inline' && token.children) {
      nodes.push(...renderInlineRange(token.children, 0, token.children.length, `${keyPrefix}-${i}`));
    }
  }
  return nodes;
}

function codeLanguage(info: string): string {
  return info.trim().split(/\s+/)[0] ?? '';
}

function renderBlocks(tokens: Token[], start: number, end: number, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let i = start;
  while (i < end) {
    const token = tokens[i];
    const key = `${keyPrefix}-${i}`;
    switch (token.type) {
      case 'heading_open': {
        const close = findClose(tokens, i, 'heading_open', 'heading_close', end);
        const level = Math.min(6, Math.max(1, Number(token.tag.slice(1)) || 1));
        const Tag = `h${level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
        nodes.push(
          <Tag key={key} className={`release-notes-heading release-notes-h${level}`}>
            {renderInlineFromBlock(tokens, i + 1, close, key)}
          </Tag>,
        );
        i = close + 1;
        break;
      }
      case 'paragraph_open': {
        const close = findClose(tokens, i, 'paragraph_open', 'paragraph_close', end);
        const tight = token.hidden === true;
        nodes.push(
          <p key={key} className={tight ? 'release-notes-p release-notes-p-tight' : 'release-notes-p'}>
            {renderInlineFromBlock(tokens, i + 1, close, key)}
          </p>,
        );
        i = close + 1;
        break;
      }
      case 'bullet_list_open': {
        const close = findClose(tokens, i, 'bullet_list_open', 'bullet_list_close', end);
        const taskList = token.meta?.taskList === true;
        nodes.push(
          <ul
            key={key}
            className={taskList ? 'release-notes-list release-notes-task-list' : 'release-notes-list'}
          >
            {renderBlocks(tokens, i + 1, close, key)}
          </ul>,
        );
        i = close + 1;
        break;
      }
      case 'ordered_list_open': {
        const close = findClose(tokens, i, 'ordered_list_open', 'ordered_list_close', end);
        const startAttr = Number(token.attrGet('start'));
        const startNumber = Number.isFinite(startAttr) && startAttr > 0 ? startAttr : 1;
        nodes.push(
          <ol key={key} className="release-notes-list" start={startNumber}>
            {renderBlocks(tokens, i + 1, close, key)}
          </ol>,
        );
        i = close + 1;
        break;
      }
      case 'list_item_open': {
        const close = findClose(tokens, i, 'list_item_open', 'list_item_close', end);
        const task = token.meta?.task === 'done' || token.meta?.task === 'todo' ? token.meta.task : null;
        if (task) {
          nodes.push(
            <li key={key} className="release-notes-task-item">
              <input
                type="checkbox"
                className="release-notes-checkbox"
                checked={task === 'done'}
                disabled
                readOnly
                aria-label={task === 'done' ? '已完成' : '未完成'}
              />
              {renderBlocks(tokens, i + 1, close, key)}
            </li>,
          );
        } else {
          nodes.push(<li key={key}>{renderBlocks(tokens, i + 1, close, key)}</li>);
        }
        i = close + 1;
        break;
      }
      case 'blockquote_open': {
        const close = findClose(tokens, i, 'blockquote_open', 'blockquote_close', end);
        nodes.push(
          <blockquote key={key} className="release-notes-quote">
            {renderBlocks(tokens, i + 1, close, key)}
          </blockquote>,
        );
        i = close + 1;
        break;
      }
      case 'fence':
      case 'code_block': {
        const language = codeLanguage(token.info ?? '');
        nodes.push(
          <div key={key} className="release-notes-code" data-language={language || undefined}>
            {language && <span className="release-notes-code-lang">{language}</span>}
            <pre className="release-notes-pre">
              <code className={language ? `language-${language}` : undefined}>{token.content}</code>
            </pre>
          </div>,
        );
        i += 1;
        break;
      }
      case 'table_open': {
        const close = findClose(tokens, i, 'table_open', 'table_close', end);
        nodes.push(
          <div key={key} className="release-notes-table-wrap">
            <table className="release-notes-table">{renderBlocks(tokens, i + 1, close, key)}</table>
          </div>,
        );
        i = close + 1;
        break;
      }
      case 'thead_open': {
        const close = findClose(tokens, i, 'thead_open', 'thead_close', end);
        nodes.push(<thead key={key}>{renderBlocks(tokens, i + 1, close, key)}</thead>);
        i = close + 1;
        break;
      }
      case 'tbody_open': {
        const close = findClose(tokens, i, 'tbody_open', 'tbody_close', end);
        nodes.push(<tbody key={key}>{renderBlocks(tokens, i + 1, close, key)}</tbody>);
        i = close + 1;
        break;
      }
      case 'tr_open': {
        const close = findClose(tokens, i, 'tr_open', 'tr_close', end);
        nodes.push(<tr key={key}>{renderBlocks(tokens, i + 1, close, key)}</tr>);
        i = close + 1;
        break;
      }
      case 'th_open': {
        const close = findClose(tokens, i, 'th_open', 'th_close', end);
        nodes.push(
          <th key={key} style={alignStyle(token)}>
            {renderInlineFromBlock(tokens, i + 1, close, key)}
          </th>,
        );
        i = close + 1;
        break;
      }
      case 'td_open': {
        const close = findClose(tokens, i, 'td_open', 'td_close', end);
        nodes.push(
          <td key={key} style={alignStyle(token)}>
            {renderInlineFromBlock(tokens, i + 1, close, key)}
          </td>,
        );
        i = close + 1;
        break;
      }
      case 'hr':
        nodes.push(<hr key={key} className="release-notes-hr" />);
        i += 1;
        break;
      case 'inline':
        if (token.children) {
          nodes.push(
            <span key={key}>{renderInlineRange(token.children, 0, token.children.length, key)}</span>,
          );
        }
        i += 1;
        break;
      case 'html_block':
        nodes.push(
          <p key={key} className="release-notes-p">
            {token.content}
          </p>,
        );
        i += 1;
        break;
      default:
        i += 1;
        break;
    }
  }
  return nodes;
}

/** Parse release-note Markdown into React nodes (exported for tests). */
export function renderReleaseNotes(source: string): ReactNode[] {
  const text = String(source ?? '').trim();
  if (!text) return [];
  const tokens = markTaskLists(markdown.parse(text, {}));
  return renderBlocks(tokens, 0, tokens.length, 'rn');
}

export interface ReleaseNotesProps {
  source: string | null | undefined;
  className?: string;
  emptyText?: string;
}

const ReleaseNotes = memo(function ReleaseNotes({
  source,
  className = '',
  emptyText = '此版本没有提供更新说明。',
}: ReleaseNotesProps) {
  const text = String(source ?? '').trim();
  const nodes = useMemo(() => renderReleaseNotes(text), [text]);
  if (!text) {
    return (
      <p className={`release-notes release-notes-empty ${className}`.trim()}>{emptyText}</p>
    );
  }
  return <div className={`release-notes ${className}`.trim()}>{nodes}</div>;
});

export default ReleaseNotes;
