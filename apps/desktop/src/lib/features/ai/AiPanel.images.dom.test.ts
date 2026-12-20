import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { PreferencesDto_Serialize } from '../../ipc/bindings';
import type { AiApi, AiEventPayload } from './aiApi';
import AiPanel from './AiPanel';
import type { ConversationStorage } from './aiConversations';

const PNG_BASE64 = 'iVBORw0KGgp6bm90ZXMtYWktaW1hZ2UtZml4dHVyZQ==';
const PNG_DATA_URL = `data:image/png;base64,${PNG_BASE64}`;
const PNG_BYTES = Uint8Array.from(atob(PNG_BASE64), (ch) => ch.charCodeAt(0));

function makePrefs(overrides: Partial<PreferencesDto_Serialize['ai']> = {}): PreferencesDto_Serialize {
  return {
    theme: null,
    editor: { autosave_delay_ms: 500, snapshot_interval_ms: 5000, first_line_indent: false },
    ai: {
      provider: 'custom',
      base_url: 'https://api.example.com',
      model: 'antmaas/deepseek-v4.1-flash-1214',
      context_length: 65536,
      supports_images: true,
      temperature: null,
      api_key_set: true,
      api_key_hint: '••••1234',
      updated_at: '2026-12-20T00:00:00.000Z',
      ...overrides,
    },
    updated_at: '2026-12-20T00:00:00.000Z',
  };
}

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function memoryStorage(): ConversationStorage {
  const data = new Map<string, string>();
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

function fakeApi(prefs: PreferencesDto_Serialize = makePrefs()) {
  let current: { request: Parameters<AiApi['chat']>[0]; onEvent: (event: AiEventPayload) => void } | null = null;
  const cancel = vi.fn(async () => undefined);
  const chat = vi.fn(async (request: Parameters<AiApi['chat']>[0], onEvent: (event: AiEventPayload) => void) => {
    current = { request, onEvent };
    return { cancel };
  });
  const api = {
    getPreferences: vi.fn(async () => prefs),
    updatePreferences: vi.fn(),
    updateAiConfig: vi.fn(),
    listModels: vi.fn(),
    usageSummary: vi.fn(),
    chat,
  } as unknown as AiApi;
  return {
    api,
    chat,
    cancel,
    getRequest: () => current?.request,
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

function mountPanel(props: Partial<Parameters<typeof AiPanel>[0]> = {}) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = createRoot(target);
  flushSync(() => instance.render(createElement(AiPanel, { storage: memoryStorage(), ...props })));
  mounted.push({
    target,
    destroy: () => {
      instance.unmount();
      target.remove();
    },
  });
  return target;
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

function pngFile(name = 'shot.png'): File {
  return new File([PNG_BYTES], name, { type: 'image/png' });
}

function pasteWithFiles(element: HTMLElement, files: File[], text = ''): Event {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  const items = files.map((file) => ({
    kind: 'file',
    type: file.type,
    getAsFile: () => file,
  }));
  Object.defineProperty(event, 'clipboardData', {
    value: {
      items,
      files,
      types: files.length > 0 ? ['Files'] : ['text/plain'],
      getData: () => text,
    },
  });
  flushSync(() => {
    element.dispatchEvent(event);
  });
  return event;
}

function dropFiles(element: HTMLElement, files: File[]): void {
  const dataTransfer = {
    types: ['Files'],
    files,
    dropEffect: '',
  };
  for (const type of ['dragenter', 'dragover', 'drop']) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
    flushSync(() => {
      element.dispatchEvent(event);
    });
  }
}

function pendingImages(target: HTMLElement): HTMLElement[] {
  return Array.from(target.querySelectorAll<HTMLElement>('[data-testid="ai-pending-image"]'));
}

describe('AiPanel image input', () => {
  it('pastes clipboard images as thumbnails, sends them with the message and renders them in the user bubble', async () => {
    const { api, getRequest } = fakeApi();
    const target = mountPanel({ api });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;

    const event = pasteWithFiles(textarea, [pngFile('乘法表.png')]);
    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(pendingImages(target)).toHaveLength(1));
    expect(pendingImages(target)[0].querySelector('img')?.getAttribute('src')).toBe(PNG_DATA_URL);

    setTextarea(textarea, '最后一行我插入了一个图片你能看到吗');
    pressEnter(textarea);
    await vi.waitFor(() => expect(api.chat).toHaveBeenCalledTimes(1));
    const request = getRequest()!;
    expect(request.messages).toEqual([
      {
        role: 'user',
        content: '最后一行我插入了一个图片你能看到吗',
        images: [{ data_url: PNG_DATA_URL }],
      },
    ]);
    // Pending thumbnails clear after send; the user bubble keeps the image.
    expect(pendingImages(target)).toHaveLength(0);
    const bubbleImage = target.querySelector('[data-testid="ai-user-image"] img');
    expect(bubbleImage?.getAttribute('src')).toBe(PNG_DATA_URL);
    expect(target.querySelector('[data-testid="ai-user-message"]')?.textContent).toContain('最后一行');
  });

  it('allows sending an image-only message', async () => {
    const { api, getRequest } = fakeApi();
    const target = mountPanel({ api });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    pasteWithFiles(textarea, [pngFile()]);
    await vi.waitFor(() => expect(pendingImages(target)).toHaveLength(1));
    const send = Array.from(target.querySelectorAll('button')).find((b) => b.textContent?.trim() === '发送') as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    flushSync(() => send.click());
    await vi.waitFor(() => expect(api.chat).toHaveBeenCalledTimes(1));
    expect(getRequest()!.messages).toEqual([
      { role: 'user', content: '', images: [{ data_url: PNG_DATA_URL }] },
    ]);
  });

  it('accepts multiple images, caps at 4 and lets the user remove one', async () => {
    const { api } = fakeApi();
    const target = mountPanel({ api });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    pasteWithFiles(textarea, [pngFile('a.png'), pngFile('b.png'), pngFile('c.png')]);
    await vi.waitFor(() => expect(pendingImages(target)).toHaveLength(3));
    pasteWithFiles(textarea, [pngFile('d.png'), pngFile('e.png')]);
    await vi.waitFor(() => expect(pendingImages(target)).toHaveLength(4));
    expect(target.querySelector('[data-testid="ai-image-notice"]')?.textContent).toContain('最多只能添加 4 张图片');

    const removeFirst = target.querySelector('button[aria-label="移除图片 1"]') as HTMLButtonElement;
    flushSync(() => removeFirst.click());
    expect(pendingImages(target)).toHaveLength(3);
    expect(pendingImages(target)[0].querySelector('img')?.getAttribute('alt')).toBe('b.png');
  });

  it('leaves normal text paste untouched', async () => {
    const { api } = fakeApi();
    const target = mountPanel({ api });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    const event = pasteWithFiles(textarea, [], '粘贴的文本');
    expect(event.defaultPrevented).toBe(false);
    expect(pendingImages(target)).toHaveLength(0);
    expect(target.querySelector('[data-testid="ai-image-notice"]')).toBeNull();
  });

  it('warns and blocks sending when the configured model does not support images', async () => {
    const { api, chat } = fakeApi(makePrefs({ supports_images: false }));
    const target = mountPanel({ api });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    pasteWithFiles(textarea, [pngFile()]);
    await vi.waitFor(() => expect(pendingImages(target)).toHaveLength(1));
    expect(target.querySelector('[data-testid="ai-vision-notice"]')?.textContent).toContain('当前模型标记为不支持图片');
    setTextarea(textarea, '看看这张图');
    const send = Array.from(target.querySelectorAll('button')).find((b) => b.textContent?.trim() === '发送') as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    expect(send.title).toContain('不支持图片');
    pressEnter(textarea);
    expect(chat).not.toHaveBeenCalled();

    // Removing the image clears the warning and re-enables sending.
    const remove = target.querySelector('button[aria-label="移除图片 1"]') as HTMLButtonElement;
    flushSync(() => remove.click());
    expect(target.querySelector('[data-testid="ai-vision-notice"]')).toBeNull();
    expect(send.disabled).toBe(false);
  });

  it('accepts images dropped onto the panel and rejects non-image drops with a hint', async () => {
    const { api } = fakeApi();
    const target = mountPanel({ api });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const panel = target.querySelector('.ai-panel') as HTMLElement;

    dropFiles(panel, [new File(['hello'], 'notes.txt', { type: 'text/plain' })]);
    expect(pendingImages(target)).toHaveLength(0);
    expect(target.querySelector('[data-testid="ai-image-notice"]')?.textContent).toContain('只能拖入 PNG、JPEG、WebP、GIF');

    dropFiles(panel, [pngFile('dropped.png')]);
    await vi.waitFor(() => expect(pendingImages(target)).toHaveLength(1));
    expect(pendingImages(target)[0].querySelector('img')?.getAttribute('alt')).toBe('dropped.png');
  });

  it('supports the attach-image file picker', async () => {
    const { api } = fakeApi();
    const target = mountPanel({ api });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const input = target.querySelector('input[data-testid="ai-image-input"]') as HTMLInputElement;
    expect(input.accept).toBe('image/png,image/jpeg,image/webp,image/gif');
    expect(input.multiple).toBe(true);
    const file = pngFile('picked.png');
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    flushSync(() => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await vi.waitFor(() => expect(pendingImages(target)).toHaveLength(1));
  });

  it('opens a lightbox when a sent image is clicked and closes it with Escape', async () => {
    const { api, emit } = fakeApi();
    const target = mountPanel({ api });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    pasteWithFiles(textarea, [pngFile()]);
    await vi.waitFor(() => expect(pendingImages(target)).toHaveLength(1));
    setTextarea(textarea, '看图');
    pressEnter(textarea);
    await vi.waitFor(() => expect(api.chat).toHaveBeenCalled());
    emit({ kind: 'done', content: '看到了' });

    const thumb = target.querySelector('[data-testid="ai-user-image"]') as HTMLButtonElement;
    flushSync(() => thumb.click());
    expect(target.querySelector('[data-testid="ai-image-lightbox"]')).not.toBeNull();
    flushSync(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(target.querySelector('[data-testid="ai-image-lightbox"]')).toBeNull();
  });

  it('persists attached images in conversation history across remounts', async () => {
    const storage = memoryStorage();
    const first = fakeApi();
    const target = mountPanel({ api: first.api, storage });
    await vi.waitFor(() => expect(first.api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    pasteWithFiles(textarea, [pngFile('history.png')]);
    await vi.waitFor(() => expect(pendingImages(target)).toHaveLength(1));
    setTextarea(textarea, '记住这张图');
    pressEnter(textarea);
    await vi.waitFor(() => expect(first.chat).toHaveBeenCalled());
    first.emit({ kind: 'done', content: '记住了' });
    mounted.pop()?.destroy();

    const second = fakeApi();
    const restored = mountPanel({ api: second.api, storage });
    await vi.waitFor(() => expect(second.api.getPreferences).toHaveBeenCalled());
    expect(restored.querySelector('[data-testid="ai-user-image"] img')?.getAttribute('src')).toBe(PNG_DATA_URL);
    expect(restored.textContent).toContain('记住这张图');
  });

  it('renders the view_note_image tool card with its icon and summary', async () => {
    const { api, emit } = fakeApi();
    const target = mountPanel({ api });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '最后一行图片里是什么？');
    pressEnter(textarea);
    await vi.waitFor(() => expect(api.chat).toHaveBeenCalled());
    emit({
      kind: 'tool_started',
      call_id: 'call_img',
      name: 'view_note_image',
      label: '查看图片',
      arguments: { note_id: 7, index: 1 },
    });
    let card = target.querySelector('[data-testid="ai-tool-card"]');
    expect(card?.getAttribute('data-tool')).toBe('view_note_image');
    expect(card?.querySelector('svg')).not.toBeNull();
    expect(card?.textContent).toContain('查看图片');
    expect(card?.textContent).toContain('执行中');
    emit({
      kind: 'tool_finished',
      call_id: 'call_img',
      name: 'view_note_image',
      label: '查看图片',
      ok: true,
      summary: '查看笔记《九九乘法表》图片：乘法表.png',
      mutated: false,
      note_id: 7,
    });
    card = target.querySelector('[data-testid="ai-tool-card"]');
    expect(card?.textContent).toContain('查看笔记《九九乘法表》图片：乘法表.png');
    expect(card?.textContent).toContain('完成');
  });

  it('hides the model name and shows a context ring that updates from usage', async () => {
    const { api, emit } = fakeApi();
    const target = mountPanel({ api });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    expect(target.textContent).not.toContain('antmaas/deepseek-v4.1-flash-1214');
    expect(target.querySelector('[data-testid="ai-model-chip"]')).toBeNull();
    const ring = target.querySelector('[data-testid="ai-context-ring"]') as HTMLElement;
    expect(ring).not.toBeNull();
    expect(ring.getAttribute('aria-label')).toContain('上下文已用');

    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '你好');
    pressEnter(textarea);
    await vi.waitFor(() => expect(api.chat).toHaveBeenCalled());
    emit({ kind: 'usage', step: 0, model: 'm', prompt_tokens: 8000, completion_tokens: 234, total_tokens: 8234 });
    const updated = target.querySelector('[data-testid="ai-context-ring"]') as HTMLElement;
    expect(updated.getAttribute('aria-label')).toBe('上下文已用 8.2K / 65.5K（13%）');
    expect(updated.getAttribute('data-level')).toBe('normal');
    expect(updated.querySelector('.ai-context-ring-fill')).not.toBeNull();
  });

  it('shows a subtle empty ring when context_length is not configured', async () => {
    const { api } = fakeApi(makePrefs({ context_length: null }));
    const target = mountPanel({ api });
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const ring = target.querySelector('[data-testid="ai-context-ring"]') as HTMLElement;
    expect(ring.getAttribute('data-level')).toBe('unknown');
    expect(ring.getAttribute('aria-label')).toContain('未配置上下文长度');
    expect(ring.querySelector('.ai-context-ring-fill')).toBeNull();
  });
});
