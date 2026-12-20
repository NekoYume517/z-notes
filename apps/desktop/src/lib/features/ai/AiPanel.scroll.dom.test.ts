import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { PreferencesDto_Serialize } from '../../ipc/bindings';
import type { AiApi, AiEventPayload } from './aiApi';
import AiPanel from './AiPanel';

const PREFS: PreferencesDto_Serialize = {
  theme: null,
  editor: { autosave_delay_ms: 500, snapshot_interval_ms: 5000, first_line_indent: false },
  ai: {
    provider: 'deepseek', base_url: 'https://api.deepseek.com', model: 'deepseek-chat',
    context_length: 65536, supports_images: false, temperature: null,
    api_key_set: true, api_key_hint: '••••1234', updated_at: '2026-12-20T00:00:00.000Z',
  },
  updated_at: '2026-12-20T00:00:00.000Z',
};

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  vi.unstubAllGlobals();
});

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}

function fakeApi() {
  let current: { request: Parameters<AiApi['chat']>[0]; onEvent: (event: AiEventPayload) => void } | null = null;
  const chat = vi.fn(async (request: Parameters<AiApi['chat']>[0], onEvent: (event: AiEventPayload) => void) => {
    current = { request, onEvent };
    return { cancel: vi.fn(async () => undefined) };
  });
  const api = {
    getPreferences: vi.fn(async () => PREFS),
    updatePreferences: vi.fn(),
    updateAiConfig: vi.fn(),
    listModels: vi.fn(),
    usageSummary: vi.fn(),
    chat,
  } as unknown as AiApi;
  return {
    api,
    chat,
    emit: (partial: Partial<AiEventPayload>) => {
      if (!current) throw new Error('chat not started');
      const payload = {
        request_id: current.request.request_id,
        session_id: current.request.session_id,
        ...partial,
      } as AiEventPayload;
      flushSync(() => current!.onEvent(payload));
    },
  };
}

function mountPanel(api: AiApi, props: Partial<Parameters<typeof AiPanel>[0]> = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = createRoot(target);
  const render = (extra: Partial<Parameters<typeof AiPanel>[0]> = {}) => {
    flushSync(() => instance.render(createElement(AiPanel, { api, storage: memoryStorage(), ...props, ...extra })));
  };
  render();
  mounted.push({
    target,
    destroy: () => {
      instance.unmount();
      target.remove();
    },
  });
  return { target, render };
}

interface Metrics {
  height: number;
  client: number;
  top: number;
  scrollTo: ReturnType<typeof vi.fn>;
}

function attachScrollMetrics(element: HTMLElement, initial = { height: 1200, client: 400, top: 800 }): Metrics {
  const state = { ...initial };
  const scrollTo = vi.fn((options: ScrollToOptions | number, y?: number) => {
    if (typeof options === 'object' && options !== null) {
      state.top = typeof options.top === 'number' ? options.top : state.top;
    } else if (typeof options === 'number' && typeof y === 'number') {
      state.top = y;
    }
  });
  Object.defineProperty(element, 'scrollHeight', { configurable: true, get: () => state.height });
  Object.defineProperty(element, 'clientHeight', { configurable: true, get: () => state.client });
  Object.defineProperty(element, 'scrollTop', {
    configurable: true,
    get: () => state.top,
    set: (value: number) => {
      state.top = value;
    },
  });
  Object.defineProperty(element, 'scrollTo', { configurable: true, writable: true, value: scrollTo });
  return {
    get height() { return state.height; },
    set height(value: number) { state.height = value; },
    get client() { return state.client; },
    set client(value: number) { state.client = value; },
    get top() { return state.top; },
    set top(value: number) { state.top = value; },
    scrollTo,
  };
}

function scrollEvent(element: HTMLElement): void {
  element.dispatchEvent(new Event('scroll', { bubbles: true }));
}

/** Streamed deltas are coalesced (~30 fps) before committing. */
function settleStream(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 90));
}

function setTextarea(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
  flushSync(() => {
    if (setter) setter.call(textarea, value);
    else textarea.value = value;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function pressEnter(element: HTMLElement): void {
  flushSync(() => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
}

function buttonByLabel(target: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll('button')).find(
    (button) => button.getAttribute('aria-label') === label,
  );
  if (!found) throw new Error('no button ' + label);
  return found;
}

describe('AiPanel scrolling and composer', () => {
  it('smooth-scrolls on send and follows streamed tokens without restarting smooth scrolls', async () => {
    const { api, emit } = fakeApi();
    const { target } = mountPanel(api);
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const messages = target.querySelector('[data-testid="ai-messages"]') as HTMLElement;
    const metrics = attachScrollMetrics(messages);
    metrics.scrollTo.mockClear();

    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '你好');
    pressEnter(textarea);
    await vi.waitFor(() => expect(api.chat).toHaveBeenCalled());
    expect(metrics.scrollTo).toHaveBeenCalledWith({ top: 1200, behavior: 'smooth' });

    metrics.scrollTo.mockClear();
    metrics.top = 800;
    emit({ kind: 'text_delta', text: '正在**输出**' });
    await vi.waitFor(() => expect(metrics.top).toBe(1200));
    expect(metrics.scrollTo).not.toHaveBeenCalled();

    emit({ kind: 'tool_started', call_id: 'c1', name: 'read_note', label: '读取笔记', arguments: { note_id: 1 } });
    expect(metrics.scrollTo).toHaveBeenCalledWith({ top: 1200, behavior: 'smooth' });
    emit({ kind: 'done', content: '完成' });
  });

  it('pauses auto-follow when the user scrolls up and resumes at the bottom or on send', async () => {
    const { api, emit } = fakeApi();
    const { target } = mountPanel(api);
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const messages = target.querySelector('[data-testid="ai-messages"]') as HTMLElement;
    const metrics = attachScrollMetrics(messages);
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '第一问');
    pressEnter(textarea);
    await vi.waitFor(() => expect(api.chat).toHaveBeenCalled());
    emit({ kind: 'text_delta', text: '回答中' });
    metrics.scrollTo.mockClear();

    // User scrolls up: auto-follow pauses and the jump-to-bottom button shows.
    metrics.top = 100;
    scrollEvent(messages);
    await vi.waitFor(() => expect(target.querySelector('.ai-jump-bottom')).not.toBeNull());
    expect(buttonByLabel(target, '回到底部')).toBeTruthy();
    emit({ kind: 'text_delta', text: '更多内容' });
    await settleStream();
    expect(metrics.top).toBe(100);
    expect(metrics.scrollTo).not.toHaveBeenCalled();

    // Wheel up also pauses even during a programmatic smooth scroll.
    metrics.top = 800;
    scrollEvent(messages);
    await vi.waitFor(() => expect(target.querySelector('.ai-jump-bottom')).toBeNull());
    metrics.scrollTo.mockClear();
    emit({ kind: 'text_delta', text: '继续' });
    await vi.waitFor(() => expect(metrics.top).toBe(1200));
    expect(metrics.scrollTo).not.toHaveBeenCalled();

    // Returning to the bottom resumes following, then a new send pins again.
    metrics.top = 100;
    scrollEvent(messages);
    await vi.waitFor(() => expect(target.querySelector('.ai-jump-bottom')).not.toBeNull());
    expect(buttonByLabel(target, '回到底部')).toBeTruthy();
    metrics.top = 800;
    scrollEvent(messages);
    await vi.waitFor(() => expect(target.querySelector('.ai-jump-bottom')).toBeNull());
    emit({ kind: 'text_delta', text: '恢复跟随' });
    await vi.waitFor(() => expect(metrics.top).toBe(1200));
    emit({ kind: 'done', content: '恢复跟随' });

    metrics.top = 100;
    scrollEvent(messages);
    await vi.waitFor(() => expect(target.querySelector('.ai-jump-bottom')).not.toBeNull());
    metrics.scrollTo.mockClear();
    setTextarea(textarea, '第二问');
    pressEnter(textarea);
    await vi.waitFor(() => expect(api.chat).toHaveBeenCalledTimes(2));
    expect(metrics.scrollTo).toHaveBeenCalledWith({ top: 1200, behavior: 'smooth' });
    await vi.waitFor(() => expect(target.querySelector('.ai-jump-bottom')).toBeNull());
  });

  it('jumps to the bottom smoothly from the floating button', async () => {
    const { api, emit } = fakeApi();
    const { target } = mountPanel(api);
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const messages = target.querySelector('[data-testid="ai-messages"]') as HTMLElement;
    const metrics = attachScrollMetrics(messages);
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '你好');
    pressEnter(textarea);
    await vi.waitFor(() => expect(api.chat).toHaveBeenCalled());
    emit({ kind: 'text_delta', text: '内容' });
    metrics.top = 0;
    scrollEvent(messages);
    await vi.waitFor(() => expect(target.querySelector('.ai-jump-bottom')).not.toBeNull());
    const jump = buttonByLabel(target, '回到底部');
    metrics.scrollTo.mockClear();
    flushSync(() => jump.click());
    expect(metrics.scrollTo).toHaveBeenCalledWith({ top: 1200, behavior: 'smooth' });
    await vi.waitFor(() => expect(target.querySelector('.ai-jump-bottom')).toBeNull());
  });

  it('scrolls smoothly when switching conversations and reopening the panel', async () => {
    const { api, emit } = fakeApi();
    const { target, render } = mountPanel(api, { open: false });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const messages = target.querySelector('[data-testid="ai-messages"]') as HTMLElement;
    const metrics = attachScrollMetrics(messages);
    metrics.scrollTo.mockClear();

    render({ open: true });
    expect(metrics.scrollTo).toHaveBeenCalledWith({ top: 1200, behavior: 'smooth' });

    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '第一个会话');
    pressEnter(textarea);
    await vi.waitFor(() => expect(api.chat).toHaveBeenCalled());
    emit({ kind: 'text_delta', text: '回答' });
    emit({ kind: 'done', content: '回答' });

    flushSync(() => buttonByLabel(target, '新对话').click());
    flushSync(() => buttonByLabel(target, '历史会话').click());
    const items = target.querySelectorAll('.ai-conversation-item');
    expect(items).toHaveLength(2);
    metrics.scrollTo.mockClear();
    flushSync(() => (items[1].querySelector('.ai-conversation-open') as HTMLButtonElement).click());
    expect(metrics.scrollTo).toHaveBeenCalledWith({ top: 1200, behavior: 'smooth' });
  });

  it('uses instant jumps when prefers-reduced-motion is set', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query.includes('prefers-reduced-motion'),
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      })),
    );
    const { api, emit } = fakeApi();
    const { target } = mountPanel(api);
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const messages = target.querySelector('[data-testid="ai-messages"]') as HTMLElement;
    const metrics = attachScrollMetrics(messages);
    metrics.scrollTo.mockClear();
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '你好');
    pressEnter(textarea);
    await vi.waitFor(() => expect(api.chat).toHaveBeenCalled());
    expect(metrics.scrollTo).not.toHaveBeenCalled();
    expect(metrics.top).toBe(1200);
    metrics.top = 0;
    emit({ kind: 'text_delta', text: '内容' });
    await vi.waitFor(() => expect(metrics.top).toBe(1200));
    expect(metrics.scrollTo).not.toHaveBeenCalled();
  });

  it('auto-grows the composer textarea between 52px and 160px', async () => {
    const { api } = fakeApi();
    const { target } = mountPanel(api);
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    let contentHeight = 90;
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, get: () => contentHeight });
    setTextarea(textarea, '第一行\n第二行');
    expect(textarea.style.height).toBe('90px');
    contentHeight = 300;
    setTextarea(textarea, '很多行\n'.repeat(20));
    expect(textarea.style.height).toBe('160px');
    contentHeight = 0;
    setTextarea(textarea, '');
    expect(textarea.style.height).toBe('52px');
  });
});
