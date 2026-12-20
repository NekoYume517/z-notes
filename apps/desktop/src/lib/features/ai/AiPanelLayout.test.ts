import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const panelCss = readFileSync(resolve(here, 'AiPanel.css'), 'utf8');
const workspaceCss = readFileSync(resolve(here, '../shell/styles/workspace.css'), 'utf8');
const appShell = readFileSync(resolve(here, '../shell/AppShell.tsx'), 'utf8');
const aiDock = readFileSync(resolve(here, 'AiDock.tsx'), 'utf8');

function ruleBody(source: string, selector: string): string {
  const escaped = selector
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\s+/g, '\\s+');
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(source);
  if (!match) throw new Error(`missing CSS rule: ${selector}`);
  return match[1].replace(/\s+/g, ' ').trim();
}

describe('AI panel workspace layout', () => {
  it('gives a closed editor sheet no flex share so full-width pages fill up to the AI column', () => {
    const closed = ruleBody(workspaceCss, '.workspace-split:not(.editor-open) .editor-sheet');
    expect(closed).toContain('flex: 0 0 0');
    expect(closed).toContain('width: 0');
    expect(closed).toContain('min-width: 0');
    expect(closed).toContain('max-width: 0');
    expect(closed).toContain('overflow: hidden');

    const content = ruleBody(
      workspaceCss,
      '.workspace-split:not(.editor-open) .workspace-content',
    );
    expect(content).toContain('flex: 1 1 auto');
    expect(content).toContain('width: auto');
    // No :has() ancestor selector over the huge editor subtree: it made style
    // invalidation/layout scale with every ProseMirror node.
    expect(panelCss).not.toContain(':has(');
    expect(workspaceCss).not.toContain(':has(');
  });

  it('keeps editor-open layouts as content | splitter | editor | AI overlay without reflow', () => {
    const sheet = ruleBody(panelCss, '.ai-sheet');
    // AI opens as an overlay side column so it never changes the editor width
    // (no ProseMirror reflow on long notes).
    expect(sheet).toContain('position: absolute');
    expect(sheet).toContain('top: 0');
    expect(sheet).toContain('right: 0');
    expect(sheet).toContain('bottom: 0');
    expect(sheet).toContain('z-index: calc(var(--z-overlay) + 1)');
    expect(sheet).toContain('width: clamp(320px, 26vw, 380px)');
    expect(sheet).toContain('min-width: 0');
    expect(sheet).toContain('max-width: min(45vw, 420px)');
    expect(sheet).toContain('box-shadow: var(--shadow-lg)');
    expect(sheet).not.toContain('flex: 0 0 clamp');
    expect(ruleBody(panelCss, '.ai-sheet:not(.open)')).toContain('display: none');
    expect(ruleBody(workspaceCss, '.workspace-split')).toContain('position: relative');

    // The editor sheet keeps shrinking in the editor-open row.
    const editorSheet = ruleBody(workspaceCss, '.editor-sheet');
    expect(editorSheet).toContain('flex: 1 1 auto');
    expect(editorSheet).toContain('min-width: 0');
    // The AI column sits after the editor sheet in the workspace split.
    const aiIndex = appShell.indexOf('<AiDock');
    const editorIndex = appShell.indexOf('className={\'editor-sheet\'');
    expect(editorIndex).toBeGreaterThan(-1);
    expect(aiIndex).toBeGreaterThan(editorIndex);
    expect(aiDock).toContain("className={'ai-sheet' + (store.open ? ' open' : '')}");
    expect(aiDock).toContain('memo(function AiDock');
    const aiToggle = readFileSync(resolve(here, 'AiToggleButton.tsx'), 'utf8');
    expect(aiToggle).toContain('memo(function AiToggleButton');
    // The shell delegates the AI column to the store-driven dock: toggling
    // it must not publish/re-render AppShell, the editor or the outline.
    expect(appShell).toContain('store={aiPanel}');
    expect(appShell).not.toContain('aiOpen');
    expect(appShell).not.toContain('toggleAi');
  });

  it('caps the overlay AI column on narrow screens', () => {
    const match = /@media \(max-width: 900px\) \{([\s\S]*?)\n\}/.exec(panelCss);
    expect(match).not.toBeNull();
    const narrow = match![1];
    expect(narrow).toContain('.ai-sheet');
    expect(narrow).toContain('width: min(360px, 92vw)');
    expect(narrow).toContain('max-width: 92vw');
  });

  it('styles messages, markdown, tool cards and composer with design tokens and reduced motion', () => {
    const user = ruleBody(panelCss, '.ai-user-bubble');
    expect(user).toContain('max-width: 86%');
    expect(user).toContain('border-radius: 16px 16px 5px 16px');
    expect(user).toContain('background: var(--color-accent-soft)');
    expect(user).toContain('white-space: pre-wrap');

    const assistant = ruleBody(panelCss, '.ai-message.assistant');
    expect(assistant).toContain('border: 0');
    expect(assistant).toContain('background: transparent');

    const md = ruleBody(panelCss, '.ai-md');
    expect(md).toContain('line-height: 1.68');
    expect(ruleBody(panelCss, '.ai-code-block')).toContain('border-radius: 12px');
    expect(panelCss).toContain('.ai-code-content .hljs-keyword');
    expect(panelCss).toContain('var(--code-syntax-keyword)');
    expect(ruleBody(panelCss, '.ai-tool-spinner')).toContain('border-radius: 50%');

    const reduced = panelCss.slice(panelCss.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced).toContain('.ai-tool-spinner');
    expect(reduced).toContain('.ai-thinking-dots span');
    expect(reduced).toContain('animation: none');
  });
});
