import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const panelCss = readFileSync(resolve(here, 'AiPanel.css'), 'utf8');
const workspaceCss = readFileSync(resolve(here, '../shell/styles/workspace.css'), 'utf8');
const appShell = readFileSync(resolve(here, '../shell/AppShell.tsx'), 'utf8');
const aiDock = readFileSync(resolve(here, 'AiDock.tsx'), 'utf8');
const paneControls = readFileSync(resolve(here, '../shell/PaneControls.tsx'), 'utf8');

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

  it('docks the AI column as a normal rightmost flex column instead of an absolute overlay', () => {
    const sheet = ruleBody(panelCss, '.ai-sheet');
    expect(sheet).toContain('display: flex');
    expect(sheet).toContain('flex: 0 0 auto');
    expect(sheet).toContain('width: 360px');
    expect(sheet).toContain('min-width: 0');
    expect(sheet).toContain('min-height: 0');
    expect(sheet).toContain('height: 100%');
    expect(sheet).toContain('flex-direction: column');
    expect(sheet).toContain('overflow: hidden');
    expect(sheet).toContain('border-left: var(--border-width) solid var(--color-border)');
    expect(sheet).toContain('background: var(--color-surface)');
    // The old overlay positioning / shadow is gone: the workspace lays out
    // beside the column instead of being covered by it.
    expect(sheet).not.toContain('position: absolute');
    expect(sheet).not.toContain('position: fixed');
    expect(sheet).not.toContain('right: 0');
    expect(sheet).not.toContain('bottom: 0');
    expect(sheet).not.toContain('z-index');
    expect(sheet).not.toContain('box-shadow');

    // Smooth show/hide: the closed column stays mounted at width 0 (faded out,
    // hidden and click-through) instead of display:none, and transitions in/out
    // over ~240ms / 200ms on the shared ease-out curve.
    expect(panelCss).not.toContain('.ai-sheet:not(.open)');
    expect(sheet).toContain('opacity: 0');
    expect(sheet).toContain('visibility: hidden');
    expect(sheet).toContain('pointer-events: none');
    expect(sheet).toContain('border-left-width: 0');
    expect(sheet).toContain('width 200ms cubic-bezier(0.16, 1, 0.3, 1)');
    const openSheet = ruleBody(panelCss, '.ai-sheet.open');
    expect(openSheet).toContain('opacity: 1');
    expect(openSheet).toContain('visibility: visible');
    expect(openSheet).toContain('pointer-events: auto');
    expect(openSheet).toContain('border-left-width: var(--border-width)');
    expect(openSheet).toContain('width 240ms cubic-bezier(0.16, 1, 0.3, 1)');
    expect(openSheet).toContain('opacity 200ms cubic-bezier(0.16, 1, 0.3, 1)');
    expect(openSheet).toContain('visibility 0s');
    // Dragging the splitter never fights a width transition.
    expect(ruleBody(panelCss, '.ai-sheet.dragging')).toContain('transition: none');
    // Inner content slides in from the right while fading.
    const inner = ruleBody(panelCss, '.ai-sheet .ai-panel, .ai-sheet .ai-sheet-loading');
    expect(inner).toContain('opacity: 0');
    expect(inner).toContain('transform: translateX(18px)');
    const innerOpen = ruleBody(panelCss, '.ai-sheet.open .ai-panel, .ai-sheet.open .ai-sheet-loading');
    expect(innerOpen).toContain('opacity: 1');
    expect(innerOpen).toContain('transform: none');
    expect(innerOpen).toContain('transform 240ms cubic-bezier(0.16, 1, 0.3, 1)');
    // The dock's splitter grows/shrinks with the column and stays click-through
    // until fully open.
    const splitterClosed = ruleBody(panelCss, '.workspace-main > .splitter.ai-splitter');
    expect(splitterClosed).toContain('width: 0');
    expect(splitterClosed).toContain('opacity: 0');
    expect(splitterClosed).toContain('pointer-events: none');
    expect(splitterClosed).toContain('width 200ms cubic-bezier(0.16, 1, 0.3, 1)');
    const splitterOpen = ruleBody(panelCss, '.workspace-main > .splitter.ai-splitter.open');
    expect(splitterOpen).toContain('width: 6px');
    expect(splitterOpen).toContain('opacity: 1');
    expect(splitterOpen).toContain('pointer-events: auto');
    expect(splitterOpen).toContain('width 240ms cubic-bezier(0.16, 1, 0.3, 1)');

    // The editor sheet keeps shrinking in the editor-open row.
    const editorSheet = ruleBody(workspaceCss, '.editor-sheet');
    expect(editorSheet).toContain('flex: 1 1 auto');
    expect(editorSheet).toContain('min-width: 0');

    // The AI dock is a sibling of the workspace stage inside `.workspace-main`
    // (not inside `.workspace-split`), so it stays the rightmost column for
    // every tab and editor state.
    const stageIndex = appShell.indexOf('className="workspace-stage"');
    const aiIndex = appShell.indexOf('<AiDock');
    expect(stageIndex).toBeGreaterThan(-1);
    expect(aiIndex).toBeGreaterThan(stageIndex);
    expect(appShell).toContain('</div>\n            <AiDock');
    expect(appShell).toContain('store={aiPanel}');
    expect(appShell).toContain('layout={layout}');
    expect(appShell).toContain('maxWidth={aiMaxWidth}');
    expect(appShell).toContain('const aiMaxWidth = Math.max(');
    expect(appShell).toContain('AI_MAX_WIDTH');
    expect(appShell).toContain('AI_MIN_WIDTH');
    expect(appShell).toContain('workspaceStageWidth - 6 - 360');
    // Switching tabs/pages must not close the persistent column.
    expect(appShell).not.toContain('aiPanel.close()');
    // The shell delegates the AI column to the store-driven dock: toggling
    // it must not publish/re-render AppShell, the editor or the outline.
    expect(appShell).not.toContain('aiOpen');
    expect(appShell).not.toContain('toggleAi');

    // The dock renders the shared Splitter on its left edge with inverted drag
    // semantics (dragging left widens the right-hand pane) and persists the
    // width through LayoutStore.
    expect(aiDock).toContain('memo(function AiDock');
    expect(aiDock).toContain("from '../shell/PaneControls'");
    expect(aiDock).toContain('label="调整 AI 助手宽度"');
    expect(aiDock).toContain('invert');
    expect(aiDock).toContain('layout.setAiWidth(width, { persist: commit })');
    expect(aiDock).toContain('useSyncExternalStore(layout.subscribe');
    expect(aiDock).toContain("'ai-sheet'");
    expect(aiDock).toContain("visualOpen ? ' open' : ''");
    expect(aiDock).toContain("(closing ? ' closing' : '')");
    expect(aiDock).toContain('style={{ width: visualOpen ? width : 0 }}');
    expect(aiDock).toContain('const showSplitter = open || closing;');
    expect(aiDock).toContain("'ai-splitter'");
    expect(aiDock).toContain('inert={!visualOpen}');
    expect(aiDock).toContain('ariaHidden={!visualOpen}');
    expect(aiDock).toContain('const AI_DOCK_CLOSE_ANIMATION_MS = 200');
    expect(aiDock).toContain("matchMedia('(prefers-reduced-motion: reduce)')");
    expect(aiDock).toContain('const [entered, setEntered] = useState(!motion)');
    expect(aiDock).toContain('setClosing(true)');
    expect(aiDock).toContain('nextFrame');
    // The splitter accepts animation/inert hooks without changing its API.
    expect(paneControls).toContain('className?: string');
    expect(paneControls).toContain('inert = false');
    expect(paneControls).toContain('if (inert) return;');
    const aiToggle = readFileSync(resolve(here, 'AiToggleButton.tsx'), 'utf8');
    expect(aiToggle).toContain('memo(function AiToggleButton');

    // The shared Splitter supports right-hand panes and keeps the same 6px
    // strip / 24px grab zone styling used by the rail and content dividers.
    expect(paneControls).toContain('invert = false');
    expect(paneControls).toContain('event.clientX + value');
    expect(paneControls).toContain('invert ? drag.current.origin - event.clientX');
    expect(paneControls).toContain('invert ? 1 : -1');
    expect(workspaceCss).toContain('.workspace-main > .splitter');
    expect(workspaceCss).toContain('inset: 0 -9px');
  });

  it('keeps the docked AI column shrinkable on narrow screens without fixed overlay widths', () => {
    const match = /@media \(max-width: 900px\) \{([\s\S]*?)\n\}/.exec(panelCss);
    expect(match).not.toBeNull();
    const narrow = match![1];
    expect(narrow).toContain('.ai-sheet');
    expect(narrow).toContain('max-width: calc(100vw - 96px)');
    expect(narrow).not.toContain('width: min(360px, 92vw)');
    expect(narrow).not.toContain('max-width: 92vw');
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
    // Reduced motion also disables the dock show/hide transitions.
    expect(reduced).toContain('.ai-sheet.open');
    expect(reduced).toContain('.workspace-main > .splitter.ai-splitter.open');
    expect(reduced).toContain('transition: none');
  });
});
