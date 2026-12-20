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
});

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

function mountPanel(api: AiApi) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = createRoot(target);
  flushSync(() => instance.render(createElement(AiPanel, { api })));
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

describe('AiPanel rendered replies and tool cards', () => {
  it('renders user text as plain text and assistant replies as Markdown while streaming', async () => {
    const { api, emit } = fakeApi();
    const target = mountPanel(api);
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '请看 **这里**');
    pressEnter(textarea);
    await vi.waitFor(() => expect(api.chat).toHaveBeenCalled());

    const user = target.querySelector('[data-testid="ai-user-message"]')!;
    expect(user.querySelector('.ai-user-bubble')?.textContent).toBe('请看 **这里**');
    expect(user.querySelector('strong')).toBeNull();

    emit({
      kind: 'text_delta',
      text: '## 结论\n\n- **加粗** 项\n- [x] 已完成\n\n```js\nconst x = 1;\n```',
    });
    // Streaming Markdown renders (throttled by ~60ms).
    await vi.waitFor(() => expect(target.querySelector('.ai-md h2')?.textContent).toBe('结论'), { timeout: 2000 });
    const markdown = target.querySelector('[data-testid="ai-markdown"]')!;
    expect(markdown.querySelector('strong')?.textContent).toBe('加粗');
    expect(markdown.querySelector('input.ai-md-checkbox')?.hasAttribute('checked')).toBe(true);
    expect(markdown.querySelector('.ai-code-lang')?.textContent).toBe('JavaScript');
    expect(markdown.querySelector('code.ai-code-content')?.textContent).toContain('const x = 1;');
    expect(markdown.querySelector('.hljs-keyword')?.textContent).toBe('const');
    expect(markdown.textContent).not.toContain('**加粗**');
    expect(markdown.textContent).not.toContain('## 结论');

    emit({ kind: 'done', content: '## 结论\n\n- **加粗** 项\n- [x] 已完成\n\n```js\nconst x = 1;\n```' });
    expect(target.querySelector('[data-testid="ai-assistant-message"]')?.getAttribute('data-status')).toBe('done');
    expect(target.querySelector('.ai-md h2')?.textContent).toBe('结论');
  });

  it('shows running, failed and mutated tool card states with icons', async () => {
    const { api, emit } = fakeApi();
    const target = mountPanel(api);
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '操作');
    pressEnter(textarea);
    await vi.waitFor(() => expect(api.chat).toHaveBeenCalled());

    emit({ kind: 'tool_started', call_id: 'c1', name: 'search_notes', label: '检索笔记', arguments: { query: '工作' } });
    const running = target.querySelector('[data-testid="ai-tool-card"]') as HTMLElement;
    expect(running.dataset.status).toBe('running');
    expect(running.classList.contains('running')).toBe(true);
    expect(running.querySelector('.ai-tool-spinner')).not.toBeNull();
    expect(running.querySelector('.ai-tool-icon svg')).not.toBeNull();
    expect(running.textContent).toContain('检索笔记');
    expect(running.textContent).toContain('执行中');

    emit({
      kind: 'tool_finished', call_id: 'c1', name: 'search_notes', ok: false,
      summary: '检索笔记失败：缺少查询词', mutated: false,
    });
    const failed = target.querySelector('[data-testid="ai-tool-card"]') as HTMLElement;
    expect(failed.dataset.status).toBe('error');
    expect(failed.classList.contains('error')).toBe(true);
    expect(failed.querySelector('.ai-tool-spinner')).toBeNull();
    expect(failed.querySelector('.ai-tool-state.error')?.textContent).toContain('失败');
    expect(failed.textContent).toContain('检索笔记失败：缺少查询词');

    emit({ kind: 'tool_started', call_id: 'c2', name: 'update_note', label: '修改笔记', arguments: { note_id: 3 } });
    emit({
      kind: 'tool_finished', call_id: 'c2', name: 'update_note', ok: true,
      summary: '修改笔记《旧标题》', mutated: true, note_id: 3,
    });
    const cards = target.querySelectorAll('[data-testid="ai-tool-card"]');
    const done = cards[1] as HTMLElement;
    expect(done.dataset.status).toBe('done');
    expect(done.querySelector('.ai-tool-state.done')?.textContent).toContain('完成');
    expect(done.querySelector('.ai-tool-badge')?.textContent).toContain('已修改笔记');

    // Targeted replacement tool shows the same refined card with an icon.
    emit({ kind: 'tool_started', call_id: 'c3', name: 'replace_in_note', label: '替换笔记内容', arguments: { note_id: 3 } });
    emit({
      kind: 'tool_finished', call_id: 'c3', name: 'replace_in_note', ok: true,
      summary: '替换笔记《长文》（1 处）', mutated: true, note_id: 3,
    });
    const replaceCard = target.querySelector('[data-tool="replace_in_note"]') as HTMLElement;
    expect(replaceCard.dataset.status).toBe('done');
    expect(replaceCard.textContent).toContain('替换笔记内容');
    expect(replaceCard.textContent).toContain('替换笔记《长文》（1 处）');
    expect(replaceCard.querySelector('.ai-tool-icon svg')).not.toBeNull();

    // JavaScript execution tool card shows the 执行代码 label and its result.
    emit({ kind: 'tool_started', call_id: 'c4', name: 'run_javascript', label: '执行代码', arguments: { code: 'return 1' } });
    emit({
      kind: 'tool_finished', call_id: 'c4', name: 'run_javascript', ok: true,
      summary: '执行代码：返回 2', mutated: false, note_id: null, note_ids: [],
    });
    const jsCard = target.querySelector('[data-tool="run_javascript"]') as HTMLElement;
    expect(jsCard.dataset.status).toBe('done');
    expect(jsCard.textContent).toContain('执行代码');
    expect(jsCard.textContent).toContain('返回 2');
    expect(jsCard.querySelector('.ai-tool-icon svg')).not.toBeNull();
  });

  it('renders incremental-workflow tool cards (outline, grep, ranged read, patch)', async () => {
    const { api, emit } = fakeApi();
    const target = mountPanel(api);
    await vi.waitFor(() => expect(api.getPreferences).toHaveBeenCalled());
    const textarea = target.querySelector('textarea') as HTMLTextAreaElement;
    setTextarea(textarea, '改一下长文');
    pressEnter(textarea);
    await vi.waitFor(() => expect(api.chat).toHaveBeenCalled());

    // Outline tool.
    emit({ kind: 'tool_started', call_id: 'n1', name: 'get_note_outline', label: '查看大纲', arguments: { note_id: 8 } });
    emit({
      kind: 'tool_finished', call_id: 'n1', name: 'get_note_outline', ok: true,
      summary: '查看笔记《长文》大纲（4 个标题，共 300 行）', mutated: false,
    });
    const outlineCard = target.querySelector('[data-tool="get_note_outline"]') as HTMLElement;
    expect(outlineCard.dataset.status).toBe('done');
    expect(outlineCard.textContent).toContain('查看大纲');
    expect(outlineCard.textContent).toContain('共 300 行');
    expect(outlineCard.querySelector('.ai-tool-icon svg')).not.toBeNull();

    // In-note grep tool.
    emit({ kind: 'tool_started', call_id: 'n2', name: 'search_note', label: '搜索笔记', arguments: { note_id: 8, query: '目标' } });
    emit({
      kind: 'tool_finished', call_id: 'n2', name: 'search_note', ok: true,
      summary: '搜索笔记《长文》「目标」：2 处匹配', mutated: false,
    });
    const searchCard = target.querySelector('[data-tool="search_note"]') as HTMLElement;
    expect(searchCard.dataset.status).toBe('done');
    expect(searchCard.textContent).toContain('搜索笔记');
    expect(searchCard.textContent).toContain('2 处匹配');
    expect(searchCard.querySelector('.ai-tool-icon svg')).not.toBeNull();

    // Ranged read tool keeps the range in its summary.
    emit({
      kind: 'tool_started', call_id: 'n3', name: 'read_note', label: '读取笔记范围',
      arguments: { note_id: 8, offset: 121, limit: 120 },
    });
    emit({
      kind: 'tool_finished', call_id: 'n3', name: 'read_note', ok: true,
      summary: '读取笔记《长文》（第 121–240 行，共 300 行）', mutated: false,
    });
    const readCard = target.querySelector('[data-tool="read_note"]') as HTMLElement;
    expect(readCard.dataset.status).toBe('done');
    expect(readCard.textContent).toContain('读取笔记范围');
    expect(readCard.textContent).toContain('第 121–240 行');

    // Patch tool shows the mutated badge and diff summary.
    emit({
      kind: 'tool_started', call_id: 'n4', name: 'edit_note', label: '编辑笔记补丁',
      arguments: { note_id: 8, old_string: '旧', new_string: '新' },
    });
    emit({
      kind: 'tool_finished', call_id: 'n4', name: 'edit_note', ok: true,
      summary: '编辑笔记《长文》（第 130 行，替换 1 处）', mutated: true, note_id: 8,
    });
    const editCard = target.querySelector('[data-tool="edit_note"]') as HTMLElement;
    expect(editCard.dataset.status).toBe('done');
    expect(editCard.textContent).toContain('编辑笔记补丁');
    expect(editCard.textContent).toContain('第 130 行');
    expect(editCard.querySelector('.ai-tool-badge')?.textContent).toContain('已修改笔记');
    expect(editCard.querySelector('.ai-tool-icon svg')).not.toBeNull();
  });
});
