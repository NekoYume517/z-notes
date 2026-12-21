/**
 * Safe, compact Markdown renderer for the note hover preview card.
 *
 * `markdown-it` parses with `html: false`, then tokens become React elements
 * directly (no `dangerouslySetInnerHTML`), so raw HTML such as `<script>` is
 * shown as plain text. Links are restricted to http(s)/mailto; images render
 * as their alt text so a preview never loads remote resources or breaks the
 * card layout. In-card links stop click/keydown propagation so following a
 * link never triggers the card's "open note" click.
 */
import { memo, useMemo, type CSSProperties, type MouseEvent, type KeyboardEvent, type ReactNode } from 'react';
import MarkdownIt, { type Token } from 'markdown-it';
import './HoverMarkdown.css';

const markdown = new MarkdownIt({
  html: false,
  linkify: false,
  breaks: true,
  typographer: false,
});
// Tokenise every destination; the renderer below enforces the safe allow-list.
markdown.validateLink = () => true;

export function isSafeHoverLink(href: string | null | undefined): boolean {
  return /^(https?:\/\/|mailto:)/i.test(String(href ?? '').trim());
}

function stopCardEvent(event: MouseEvent | KeyboardEvent): void {
  event.stopPropagation();
}

function findClose(tokens: Token[], start: number, openType: string, closeType: string, end: number): number {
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

function renderInlineRange(tokens: Token[], start: number, end: number, keyPrefix: string): ReactNode[] {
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
          <code key={key} className="hover-md-inline-code">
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
        if (isSafeHoverLink(href)) {
          nodes.push(
            <a
              key={key}
              className="hover-md-link"
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              onClick={stopCardEvent}
              onKeyDown={stopCardEvent}
              onMouseDown={stopCardEvent}
            >
              {inner}
            </a>,
          );
        } else {
          nodes.push(
            <span key={key} className="hover-md-link-disabled">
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
        nodes.push(
          <span key={key} className="hover-md-image-alt">
            {alt ? `[图片：${alt}]` : '[图片]'}
          </span>,
        );
        i += 1;
        break;
      }
      case 'html_inline':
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

function renderInlineFromBlock(tokens: Token[], start: number, end: number, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  for (let i = start; i < end; i += 1) {
    const token = tokens[i];
    if (token.type === 'inline' && token.children) {
      nodes.push(...renderInlineRange(token.children, 0, token.children.length, `${keyPrefix}-${i}`));
    }
  }
  return nodes;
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
          <Tag key={key} className={`hover-md-heading hover-md-h${level}`}>
            {renderInlineFromBlock(tokens, i + 1, close, key)}
          </Tag>,
        );
        i = close + 1;
        break;
      }
      case 'paragraph_open': {
        const close = findClose(tokens, i, 'paragraph_open', 'paragraph_close', end);
        nodes.push(
          <p key={key} className={token.hidden ? 'hover-md-p hover-md-p-tight' : 'hover-md-p'}>
            {renderInlineFromBlock(tokens, i + 1, close, key)}
          </p>,
        );
        i = close + 1;
        break;
      }
      case 'bullet_list_open': {
        const close = findClose(tokens, i, 'bullet_list_open', 'bullet_list_close', end);
        nodes.push(
          <ul key={key} className="hover-md-list">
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
          <ol key={key} className="hover-md-list" start={startNumber}>
            {renderBlocks(tokens, i + 1, close, key)}
          </ol>,
        );
        i = close + 1;
        break;
      }
      case 'list_item_open': {
        const close = findClose(tokens, i, 'list_item_open', 'list_item_close', end);
        nodes.push(<li key={key}>{renderBlocks(tokens, i + 1, close, key)}</li>);
        i = close + 1;
        break;
      }
      case 'blockquote_open': {
        const close = findClose(tokens, i, 'blockquote_open', 'blockquote_close', end);
        nodes.push(
          <blockquote key={key} className="hover-md-quote">
            {renderBlocks(tokens, i + 1, close, key)}
          </blockquote>,
        );
        i = close + 1;
        break;
      }
      case 'fence':
      case 'code_block': {
        nodes.push(
          <pre key={key} className="hover-md-pre">
            <code>{token.content}</code>
          </pre>,
        );
        i += 1;
        break;
      }
      case 'table_open': {
        const close = findClose(tokens, i, 'table_open', 'table_close', end);
        nodes.push(
          <div key={key} className="hover-md-table-wrap">
            <table className="hover-md-table">{renderBlocks(tokens, i + 1, close, key)}</table>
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
        nodes.push(<hr key={key} className="hover-md-hr" />);
        i += 1;
        break;
      case 'inline':
        if (token.children) {
          nodes.push(<span key={key}>{renderInlineRange(token.children, 0, token.children.length, key)}</span>);
        }
        i += 1;
        break;
      case 'html_block':
        nodes.push(
          <p key={key} className="hover-md-p">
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

/** Parse Markdown into React nodes (exported for tests). */
export function renderHoverMarkdown(source: string): ReactNode[] {
  const text = String(source ?? '').trim();
  if (!text) return [];
  const tokens = markdown.parse(text, {});
  return renderBlocks(tokens, 0, tokens.length, 'hm');
}

export interface HoverMarkdownProps {
  source: string;
  className?: string;
}

const HoverMarkdown = memo(function HoverMarkdown({ source, className = '' }: HoverMarkdownProps) {
  const text = String(source ?? '').trim();
  const nodes = useMemo(() => renderHoverMarkdown(text), [text]);
  if (!text) return null;
  return <div className={`hover-markdown ${className}`.trim()}>{nodes}</div>;
});

export default HoverMarkdown;
