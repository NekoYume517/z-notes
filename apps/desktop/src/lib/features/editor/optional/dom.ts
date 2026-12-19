/**
 * DOM helpers for the N27 optional renderers.
 *
 * Everything here is styled exclusively through the N40 design tokens
 * (`var(--color-…)`, `var(--space-…)`, …). There are deliberately no color
 * literals in this file: the whole feature inherits the active theme, light or
 * dark, without knowing any palette values.
 */

import { showToast } from '../../../components/toast';

const STYLE_ID = 'znote-optional-styles';

/**
 * Inject the feature's stylesheet once per document. Scoped class names only, so
 * it cannot leak into the rest of the editor. Safe to call repeatedly and safe
 * when no document exists (SSR / tests).
 */
export function ensureOptionalStyles(doc: Document = document): void {
  if (typeof doc === 'undefined' || !doc.head) return;
  if (doc.getElementById(STYLE_ID)) return;

  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
.znote-optional-math,
.znote-optional-mermaid {
  overflow-x: auto;
  padding: var(--space-3);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-card);
  background: var(--color-surface);
  color: var(--color-text);
}

.znote-optional-mermaid svg {
  display: block;
  max-width: 100%;
  height: auto;
  margin: 0 auto;
}

.znote-optional-fallback {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: var(--space-3);
  border: var(--border-width) solid var(--color-warning);
  border-radius: var(--radius-card);
  background: var(--color-surface-muted);
  color: var(--color-text);
}

.znote-optional-fallback-note {
  color: var(--color-text-muted);
  font-family: var(--font-sans);
  font-size: var(--text-sm);
}

.znote-optional-fallback-source {
  overflow-x: auto;
  margin: 0;
  padding: 0;
  background: transparent;
  color: var(--color-text);
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  white-space: pre;
}
`;
  doc.head.appendChild(style);
}

/**
 * Build a degraded view for a block whose renderer failed: a labelled code
 * block containing the original source, so the note is never blank.
 */
export function buildFallback(source: string, label: string): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'znote-optional-fallback';
  wrap.setAttribute('data-znote-fallback', 'true');

  const note = document.createElement('span');
  note.className = 'znote-optional-fallback-note';
  note.textContent = `${label}渲染失败，已显示原文`;

  const pre = document.createElement('pre');
  pre.className = 'znote-optional-fallback-source';
  const code = document.createElement('code');
  code.textContent = source;
  pre.appendChild(code);

  wrap.append(note, pre);
  return wrap;
}

/** Message for the transient, non-blocking "first load" size hint. */
export function sizeHintMessage(name: string, sizeHint?: string): string {
  const size = sizeHint ? `（${sizeHint}）` : '';
  return `正在首次加载 ${name}${size}，仅在出现对应内容时按需载入`;
}

/**
 * Show the size hint once through the global bottom-left toast.
 * Returns `true` when the hint was announced.
 */
export function announceSizeHint(
  name: string,
  sizeHint?: string,
): boolean {
  showToast(sizeHintMessage(name, sizeHint), 'info');
  return true;
}
