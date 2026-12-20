/**
 * Safe Markdown renderer for AI chat replies.
 *
 * markdown-it parses the text with `html: false` (raw HTML is never
 * interpreted), then a small token-to-React converter builds elements
 * directly — no `dangerouslySetInnerHTML`, so model output can never inject
 * markup or scripts. Links are restricted to http/https/mailto and open with
 * `rel="noopener noreferrer nofollow"`. Code fences render as a card with a
 * language label, copy button and highlight.js token spans.
 *
 * While a reply is streaming, text updates are throttled (~60 ms) so long
 * answers do not re-parse/reflow on every token; the final state renders
 * immediately.
 */
import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import MarkdownIt, { type Token } from 'markdown-it';
import Glyph from '../../design/Glyph';
import { languageFromParams, languageLabel } from '../editor/codeLanguages';
import { highlightAiCode, type AiCodeRange } from './aiHighlight';

const markdown = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
  typographer: false,
});
// Let markdown-it tokenise every link destination; the React renderer below
// enforces the http/https/mailto allow-list itself (unsafe links render as
// plain text, never as anchors), so the model's `[label](javascript:…)` shows
// its label instead of raw Markdown syntax.
markdown.validateLink = () => true;

/** Only http(s) and mailto links are rendered as clickable anchors. */
export function isSafeMarkdownLink(href: string | null | undefined): boolean {
  const value = String(href ?? '').trim();
  return /^(https?:\/\/|mailto:)/i.test(value);
}

/* -------------------------------------------------------------------------- */
/* Task list preprocessing                                                     */
/* -------------------------------------------------------------------------- */

function prepareTokens(tokens: Token[]): Token[] {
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
    // Find the first inline block that belongs to this item directly (not to
    // a nested list inside it).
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
    firstInline.content = firstInline.content.slice(match[0].length);
    const done = match[1].toLowerCase() === 'x';
    token.meta = { ...(token.meta ?? {}), task: done ? 'done' : 'todo' };
    const list = listStack[listStack.length - 1];
    if (list) list.meta = { ...(list.meta ?? {}), taskList: true };
  }
  return tokens;
}

/* -------------------------------------------------------------------------- */
/* Inline rendering                                                            */
/* -------------------------------------------------------------------------- */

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
          <code key={key} className="ai-md-inline-code">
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
        const href = String(token.attrGet('href') ?? '');
        const inner = renderInlineRange(tokens, i + 1, close, key);
        if (isSafeMarkdownLink(href)) {
          nodes.push(
            <a
              key={key}
              className="ai-md-link"
              href={href.trim()}
              target="_blank"
              rel="noopener noreferrer nofollow"
            >
              {inner}
            </a>,
          );
        } else {
          nodes.push(
            <span key={key} className="ai-md-link-disabled" title="不支持的链接地址">
              {inner}
            </span>,
          );
        }
        i = close + 1;
        break;
      }
      case 'image': {
        const src = String(token.attrGet('src') ?? '');
        const alt = token.content || src;
        if (isSafeMarkdownLink(src)) {
          nodes.push(
            <a
              key={key}
              className="ai-md-link ai-md-image-link"
              href={src.trim()}
              target="_blank"
              rel="noopener noreferrer nofollow"
            >
              {alt}
            </a>,
          );
        } else {
          nodes.push(
            <span key={key} className="ai-md-image-placeholder">
              {alt}
            </span>,
          );
        }
        i += 1;
        break;
      }
      case 'html_inline':
        // html:false makes markdown-it treat raw HTML as text; keep it as
        // literal text (React escapes it) if a token still shows up.
        nodes.push(token.content);
        i += 1;
        break;
      default:
        if (token.children && token.children.length > 0) {
          nodes.push(...renderInlineRange(token.children, 0, token.children.length, key));
        } else if (token.content) {
          nodes.push(token.content);
        }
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
    } else if (token.type === 'softbreak' || token.type === 'hardbreak') {
      nodes.push(<br key={`${keyPrefix}-br-${i}`} />);
    }
  }
  return nodes;
}

/* -------------------------------------------------------------------------- */
/* Code blocks                                                                 */
/* -------------------------------------------------------------------------- */

function renderHighlighted(code: string, ranges: readonly AiCodeRange[]): ReactNode[] {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  const sorted = [...ranges].sort((a, b) => a.from - b.from || a.to - b.to);
  for (let i = 0; i < sorted.length; i += 1) {
    const range = sorted[i];
    if (range.from < cursor) continue;
    if (range.from > cursor) nodes.push(code.slice(cursor, range.from));
    if (range.to > range.from) {
      nodes.push(
        <span key={`h-${range.from}-${range.to}-${i}`} className={range.classes.join(' ')}>
          {code.slice(range.from, range.to)}
        </span>,
      );
    }
    cursor = Math.max(cursor, range.to);
  }
  if (cursor < code.length) nodes.push(code.slice(cursor));
  return nodes;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the legacy path */
  }
  try {
    if (typeof document === 'undefined') return false;
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function CodeBlock({ code, language }: { code: string; language: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clean = code.endsWith('\n') ? code.slice(0, -1) : code;
  const ranges = useMemo(() => highlightAiCode(clean, language), [clean, language]);
  const content = useMemo(() => renderHighlighted(clean, ranges), [clean, ranges]);
  const label = language ? languageLabel(language) : '代码';

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  async function copy(): Promise<void> {
    const ok = await copyToClipboard(clean);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setCopied(false);
    }, 1500);
  }

  return (
    <div className="ai-code-block" data-testid="ai-code-block" data-language={language}>
      <div className="ai-code-head">
        <span className="ai-code-lang">{label}</span>
        <button
          type="button"
          className={'ai-code-copy' + (copied ? ' copied' : '')}
          aria-label={copied ? '已复制' : '复制代码'}
          title={copied ? '已复制' : '复制代码'}
          onClick={() => void copy()}
        >
          <Glyph name={copied ? 'check' : 'copy'} size={13} />
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="ai-code-pre">
        <code className={'ai-code-content' + (language ? ` language-${language}` : '')}>{content}</code>
      </pre>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Block rendering                                                             */
/* -------------------------------------------------------------------------- */

function parseAlign(token: Token): CSSProperties | undefined {
  const style = String(token.attrGet('style') ?? '');
  const match = /text-align:\s*(left|center|right)/i.exec(style);
  if (!match) return undefined;
  return { textAlign: match[1].toLowerCase() as 'left' | 'center' | 'right' };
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
          <Tag key={key} className={`ai-md-heading ai-md-h${level}`}>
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
          <p key={key} className={tight ? 'ai-md-p ai-md-p-tight' : 'ai-md-p'}>
            {renderInlineFromBlock(tokens, i + 1, close, key)}
          </p>,
        );
        i = close + 1;
        break;
      }
      case 'bullet_list_open': {
        const close = findClose(tokens, i, 'bullet_list_open', 'bullet_list_close', end);
        const taskList = token.meta && token.meta.taskList === true;
        nodes.push(
          <ul key={key} className={taskList ? 'ai-md-list ai-md-task-list' : 'ai-md-list'}>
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
          <ol key={key} className="ai-md-list" start={startNumber}>
            {renderBlocks(tokens, i + 1, close, key)}
          </ol>,
        );
        i = close + 1;
        break;
      }
      case 'list_item_open': {
        const close = findClose(tokens, i, 'list_item_open', 'list_item_close', end);
        const task = token.meta && (token.meta.task === 'done' || token.meta.task === 'todo')
          ? token.meta.task
          : null;
        if (task) {
          nodes.push(
            <li key={key} className="ai-md-task-item">
              <input
                type="checkbox"
                className="ai-md-checkbox"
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
          <blockquote key={key} className="ai-md-quote">
            {renderBlocks(tokens, i + 1, close, key)}
          </blockquote>,
        );
        i = close + 1;
        break;
      }
      case 'fence':
      case 'code_block': {
        nodes.push(
          <CodeBlock key={key} code={token.content} language={languageFromParams(token.info)} />,
        );
        i += 1;
        break;
      }
      case 'table_open': {
        const close = findClose(tokens, i, 'table_open', 'table_close', end);
        nodes.push(
          <div key={key} className="ai-md-table-wrap">
            <table className="ai-md-table">{renderBlocks(tokens, i + 1, close, key)}</table>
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
      case 'th_open':
      case 'td_open': {
        const isHeader = token.type === 'th_open';
        const close = findClose(tokens, i, token.type, isHeader ? 'th_close' : 'td_close', end);
        const inner = renderInlineFromBlock(tokens, i + 1, close, key);
        const style = parseAlign(token);
        nodes.push(
          isHeader ? (
            <th key={key} style={style}>
              {inner}
            </th>
          ) : (
            <td key={key} style={style}>
              {inner}
            </td>
          ),
        );
        i = close + 1;
        break;
      }
      case 'hr':
        nodes.push(<hr key={key} className="ai-md-hr" />);
        i += 1;
        break;
      case 'html_block':
        // Raw HTML is never interpreted; show it as literal text.
        nodes.push(
          <p key={key} className="ai-md-raw-html">
            {token.content.trim()}
          </p>,
        );
        i += 1;
        break;
      case 'inline':
        if (token.children) {
          nodes.push(...renderInlineRange(token.children, 0, token.children.length, key));
        }
        i += 1;
        break;
      default:
        i += 1;
        break;
    }
  }
  return nodes;
}

/* -------------------------------------------------------------------------- */
/* Throttled streaming text + component                                        */
/* -------------------------------------------------------------------------- */

function useThrottledText(text: string, streaming: boolean, intervalMs = 60): string {
  const [shown, setShown] = useState(text);
  const shownRef = useRef(text);
  shownRef.current = shown;
  const latestRef = useRef(text);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    latestRef.current = text;
    if (!streaming) {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (shownRef.current !== text) setShown(text);
      return;
    }
    if (shownRef.current === text || timerRef.current !== null) return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      const latest = latestRef.current;
      if (shownRef.current !== latest) setShown(latest);
    }, intervalMs);
  }, [text, streaming, intervalMs]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  return streaming ? shown : text;
}

export interface AiMarkdownProps {
  text: string;
  /** True while the reply is still streaming (enables throttled rendering). */
  streaming?: boolean;
}

/** Rendered Markdown reply. Memoized so unrelated panel updates skip parsing. */
const AiMarkdown = memo(function AiMarkdown({ text, streaming = false }: AiMarkdownProps) {
  const displayText = useThrottledText(text, streaming);
  const nodes = useMemo(() => {
    const tokens = prepareTokens(markdown.parse(displayText, {}));
    return renderBlocks(tokens, 0, tokens.length, 'md');
  }, [displayText]);
  return (
    <div className="ai-md" data-testid="ai-markdown">
      {nodes}
    </div>
  );
});

export default AiMarkdown;
