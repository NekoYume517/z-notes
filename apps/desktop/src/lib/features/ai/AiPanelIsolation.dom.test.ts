import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { AiPanelStore } from './aiPanelStore';
import { AiToggleButton } from './AiToggleButton';
import { AiDock } from './AiDock';

vi.mock('./AiPanel', async () => {
  const React = await import('react');
  return {
    default: (props: { open?: boolean }) =>
      React.createElement('div', {
        'data-testid': 'fake-ai-panel',
        'data-open': String(props.open === true),
      }),
  };
});

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

describe('AI panel store isolation', () => {
  it('keeps the panel visible after closing and notifies once per toggle', () => {
    const store = new AiPanelStore();
    const listener = vi.fn();
    store.subscribe(listener);
    expect(store.open).toBe(false);
    expect(store.visible).toBe(false);

    store.toggle();
    expect(store.open).toBe(true);
    expect(store.visible).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    store.close();
    expect(store.open).toBe(false);
    expect(store.visible).toBe(true);
    expect(listener).toHaveBeenCalledTimes(2);

    // Closing again is a no-op.
    store.close();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('toggling the AI column does not re-render its parent (AppShell/editor tree)', async () => {
    const store = new AiPanelStore();
    let parentRenders = 0;
    const getNoteMarkdown = () => null;
    const onOpenSettings = () => {};
    const onNotesMutated = () => {};
    function Parent() {
      parentRenders += 1;
      return createElement(
        'div',
        null,
        createElement(AiToggleButton, { store }),
        createElement(AiDock, {
          store,
          activeNoteId: null,
          activeNoteTitle: '',
          getNoteMarkdown,
          onOpenSettings,
          onNotesMutated,
          revision: 0,
        }),
      );
    }
    const target = document.createElement('div');
    document.body.appendChild(target);
    const root = createRoot(target);
    flushSync(() => root.render(createElement(Parent)));
    mounted.push({
      target,
      destroy: () => {
        root.unmount();
        target.remove();
      },
    });

    expect(parentRenders).toBe(1);
    expect(target.querySelector('.ai-sheet')).toBeNull();

    const toggle = target.querySelector<HTMLButtonElement>('button[aria-label="AI 助手"]')!;
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    flushSync(() => toggle.click());
    expect(parentRenders).toBe(1);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    const sheet = target.querySelector<HTMLElement>('.ai-sheet')!;
    expect(sheet.classList.contains('open')).toBe(true);
    expect(sheet.getAttribute('aria-hidden')).toBe('false');
    await vi.waitFor(() => expect(target.querySelector('[data-testid="fake-ai-panel"]')).not.toBeNull());
    expect(target.querySelector('[data-testid="fake-ai-panel"]')?.getAttribute('data-open')).toBe('true');

    // Closing keeps the panel mounted (conversations survive) and still does
    // not touch the parent.
    flushSync(() => toggle.click());
    expect(parentRenders).toBe(1);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    const closed = target.querySelector<HTMLElement>('.ai-sheet')!;
    expect(closed.classList.contains('open')).toBe(false);
    expect(closed.getAttribute('aria-hidden')).toBe('true');
    expect(target.querySelector('[data-testid="fake-ai-panel"]')?.getAttribute('data-open')).toBe('false');

    // Reopening reuses the already-loaded chunk without remounting the dock.
    flushSync(() => toggle.click());
    expect(parentRenders).toBe(1);
    expect(target.querySelector('[data-testid="fake-ai-panel"]')?.getAttribute('data-open')).toBe('true');
  });
});

describe('AiPanel streaming render isolation', () => {
  it('memoizes messages and tool cards so token deltas only re-render the active part', () => {
    const source = readFileSync(resolve(__dirname, 'AiPanel.tsx'), 'utf8');
    expect(source).toContain('memo(function AiToolCard');
    expect(source).toContain('memo(function AiPartView');
    expect(source).toContain('memo(function AssistantMessageView');
    expect(source).toContain('memo(function UserMessageView');
    expect(source).not.toContain('function renderPart(');
  });
});
