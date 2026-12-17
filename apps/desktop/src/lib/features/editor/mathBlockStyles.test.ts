import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(here, 'nodeviews/Math.css'), 'utf8');
const mathSource = readFileSync(resolve(here, 'nodeviews/math.ts'), 'utf8');
const renderSource = readFileSync(resolve(here, 'mathRender.ts'), 'utf8');
const editorSource = readFileSync(resolve(here, 'mathEditor.ts'), 'utf8');
const completionSource = readFileSync(resolve(here, 'mathCompletion.ts'), 'utf8');
const parseSource = readFileSync(resolve(here, 'md/parse.ts'), 'utf8');
const optionalSource = readFileSync(resolve(here, 'optional/katex.ts'), 'utf8');

function ruleBody(selector: string): string {
  const escaped = selector
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\s+/g, '\\s+');
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match) throw new Error(`missing CSS rule: ${selector}`);
  return match[1].replace(/\s+/g, ' ').trim();
}

describe('math block and editor styles', () => {
  it('lays out inline/block formula nodes on design tokens with a shared 12px rhythm', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    const block = ruleBody('.znote-surface .znote-math-block');
    expect(block).toContain('margin: 0 0 var(--space-3)');
    expect(block).toContain('border: var(--border-width) solid var(--color-border)');
    expect(block).toContain('border-radius: var(--radius-card)');
    expect(block).toContain('overflow-x: auto');
    expect(block).toContain('overflow-y: hidden');
    expect(block).toContain('cursor: pointer');
    const render = ruleBody('.znote-surface .znote-math-block .znote-math-render');
    expect(render).toContain('overflow: visible');
    expect(render).not.toContain('overflow-x: auto');
    const inline = ruleBody('.znote-surface .znote-math-inline');
    expect(inline).toContain('display: inline-flex');
    expect(inline).toContain('vertical-align: middle');
    expect(inline).toContain('cursor: pointer');
    expect(ruleBody('.znote-surface .znote-math-render.znote-math-error')).toContain(
      'color: var(--color-danger)',
    );
    expect(ruleBody('.znote-math-render .katex-error, .znote-math-editor-preview .katex-error')).toContain(
      'color: var(--color-danger) !important',
    );
    expect(ruleBody('.znote-surface .znote-math-placeholder')).toContain(
      'color: var(--color-text-subtle)',
    );
  });

  it('styles the fixed math editor and CodeMirror completion tooltip with shared card tokens', () => {
    const editor = ruleBody('.znote-math-editor');
    expect(editor).toContain('position: fixed');
    expect(editor).toContain('z-index: var(--z-modal)');
    expect(editor).toContain('width: min(420px, calc(100vw - 16px))');
    expect(editor).toContain('border-radius: 13px');
    expect(editor).toContain('background: var(--color-surface)');
    expect(editor).toContain('box-shadow: var(--shadow-lg)');
    const input = ruleBody('.znote-math-editor-input');
    expect(input).toContain('font-family: var(--font-mono)');
    expect(input).toContain('background: var(--color-surface-muted)');
    const preview = ruleBody('.znote-math-editor-preview');
    expect(preview).toContain('border: var(--border-width) solid var(--color-border)');
    expect(preview).toContain('background: var(--color-surface-muted)');
    const popup = ruleBody('.cm-tooltip.znote-math-completions');
    expect(popup).toContain('z-index: var(--z-modal)');
    expect(popup).toContain('border: var(--border-width) solid var(--color-border)');
    expect(popup).toContain('border-radius: 13px');
    expect(popup).toContain('background: var(--color-surface)');
    expect(popup).toContain('box-shadow: var(--shadow-popover)');
    expect(ruleBody('.znote-math-completions .cm-completionLabel')).toContain(
      'font-family: var(--font-mono)',
    );
    expect(ruleBody('.znote-math-completions .cm-completionDetail')).toContain(
      'color: var(--color-text-muted)',
    );
    expect(ruleBody('.znote-math-completions li[aria-selected]')).toContain(
      'background: var(--color-surface-muted)',
    );
  });

  it('respects reduced motion and keeps KaTeX lazily loaded', () => {
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toMatch(/prefers-reduced-motion[\s\S]*\.znote-math-editor\s*\{[^}]*animation: none/);
    // Neither the node view, the shared renderer nor the popup statically imports katex.
    const staticImport = /(^|\n)\s*import\s+[^\n]*from\s+['"]katex(\/[^'"]*)?['"]/;
    expect(mathSource).not.toMatch(staticImport);
    expect(renderSource).not.toMatch(staticImport);
    expect(editorSource).not.toMatch(staticImport);
    expect(optionalSource).not.toMatch(staticImport);
    expect(renderSource).toContain('katexLoader');
    expect(renderSource).toContain('renderToString');
  });

  it('re-applies KaTeX inline style attributes through CSSOM so CSP keeps its layout', () => {
    // Production CSP carries a style nonce, so `style="..."` attributes parsed
    // from KaTeX's HTML are ignored; `restoreKatexInlineStyles` copies them
    // back through `element.style.cssText` (inline style attribute values).
    expect(optionalSource).toContain('export function restoreKatexInlineStyles');
    expect(optionalSource).toContain("querySelectorAll('[style]')");
    expect(optionalSource).toContain('declared.cssText = raw');
    expect(renderSource).toContain('restoreKatexInlineStyles(container)');
    expect(renderSource.indexOf('container.innerHTML = html')).toBeLessThan(
      renderSource.indexOf('restoreKatexInlineStyles(container)'),
    );
    // `renderMath` (optional renderer) uses the same helper after innerHTML.
    expect(optionalSource.indexOf('container.innerHTML = html')).toBeLessThan(
      optionalSource.indexOf('restoreKatexInlineStyles(container)'),
    );
  });

  it('uses open-source LaTeX projects instead of hand-written grammar, completions and pairing', () => {
    // Markdown math syntax: markdown-it-texmath tokens, no hand-written inline rule.
    expect(parseSource).toContain("from 'markdown-it-texmath'");
    expect(parseSource).toContain('texmath.inline');
    expect(parseSource).toContain('texmath.block');
    expect(parseSource).not.toContain('function mathInlineRule');
    // Editor: CodeMirror closeBrackets/autocompletion + codemirror-lang-latex.
    expect(editorSource).toContain("from 'codemirror-lang-latex'");
    expect(editorSource).toContain('closeBrackets()');
    expect(editorSource).toContain('latex({');
    expect(editorSource).toContain('mathCompletionSource()');
    expect(editorSource).toContain('EditorView.cspNonce.of(readCspNonce())');
    // Completion wrapper delegates to the OSS source and data tables only.
    expect(completionSource).toContain('latexCompletionSource');
    expect(completionSource).toContain('latexCompletions.mathCommands');
    expect(completionSource).not.toContain('LATEX_COMPLETIONS');
    // The hand-rolled modules are gone.
    expect(existsSync(resolve(here, 'latexCompletions.ts'))).toBe(false);
    expect(existsSync(resolve(here, 'mathEditing.ts'))).toBe(false);
  });
});
