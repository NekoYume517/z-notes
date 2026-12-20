import { createRoot } from 'react-dom/client';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import MetadataPanel from './MetadataPanel';
import type { MetadataApi } from './metadataApi';
import type { AttributeDto, NoteAttributeValueDto } from '../../ipc/bindings';
import type { TagsApi } from '../tags/tagsApi';

interface Harness {
  target: HTMLElement;
  destroy: () => void;
}

const mounted: Harness[] = [];

afterEach(() => {
  while (mounted.length > 0) {
    mounted.pop()?.destroy();
  }
});

function attr(
  id: number,
  name: string,
  attrType: string,
  options: string[] = [],
  uid = `uid-${id}`,
): AttributeDto {
  return {
    id,
    uid,
    name,
    attr_type: attrType,
    options: JSON.stringify(options),
    created_at: '2026-12-18T00:00:00.000Z',
  };
}

const DEFINITIONS: AttributeDto[] = [
  attr(1, '备注', 'text'),
  attr(2, '状态', 'select', ['todo', 'done']),
  attr(3, '评分', 'number'),
  attr(4, '完成', 'checkbox'),
  attr(5, '分类', 'multiselect', ['A', 'B']),
  attr(6, '来源', 'url'),
];

function initialEntries(): NoteAttributeValueDto[] {
  return DEFINITIONS.map((attribute) => ({
    attribute,
    value:
      attribute.id === 1 ? '原有' : attribute.id === 2 ? 'todo' : null,
  }));
}

function fakeApi(overrides: Partial<MetadataApi> = {}): MetadataApi {
  return {
    listAttributes: vi.fn(async () => DEFINITIONS),
    noteAttributes: vi.fn(async () => initialEntries()),
    setAttributeValue: vi.fn(async () => {}),
    createAttribute: vi.fn(async (_dbPath, name, attrType, options) =>
      attr(99, name, attrType, options, 'uid-99'),
    ),
    ...overrides,
  };
}

function fakeTags(overrides: Partial<TagsApi> = {}): TagsApi {
  let current = ['work', 'a/b'];
  return {
    listTags: vi.fn(async () => []),
    createTag: vi.fn(async () => []),
    renameTag: vi.fn(async () => []),
    deleteTag: vi.fn(async () => []),
    assignTag: vi.fn(async (_dbPath, _noteId, tag) => {
      current = [...current, tag];
      return current;
    }),
    unassignTag: vi.fn(async (_dbPath, _noteId, tag) => {
      current = current.filter((item) => item !== tag);
      return current;
    }),
    listNoteTags: vi.fn(async () => current),
    crossFilterTags: vi.fn(async () => []),
    ...overrides,
  };
}

interface MountOptions {
  api?: MetadataApi;
  tags?: TagsApi;
  title?: string;
  createdAt?: string;
  updatedAt?: string;
  onRenameTitle?: (title: string) => Promise<boolean> | boolean;
  onSetCreatedAt?: (iso: string) => Promise<boolean> | boolean;
  waitForLoad?: boolean;
}

async function mountPanel(options: MountOptions = {}): Promise<Harness> {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = createRoot(target);
  flushSync(() =>
    instance.render(
      createElement(MetadataPanel, {
        dbPath: '/vault.db',
        noteId: 7,
        title: options.title ?? '原标题',
        createdAt: options.createdAt ?? '2026-12-16T01:22:00.000Z',
        updatedAt: options.updatedAt ?? '2026-12-18T02:00:00.000Z',
        api: options.api ?? fakeApi(),
        tags: options.tags ?? fakeTags(),
        onRenameTitle: options.onRenameTitle,
        onSetCreatedAt: options.onSetCreatedAt,
      }),
    ),
  );
  const harness: Harness = {
    target,
    destroy: () => {
      instance.unmount();
      target.remove();
    },
  };
  mounted.push(harness);
  if (options.waitForLoad !== false) {
    await vi.waitFor(() => {
      expect(target.querySelector('.metadata-panel .metadata-title-input')).not.toBeNull();
      expect(target.querySelectorAll('.metadata-attr').length).toBe(2);
    });
  }
  return harness;
}

function byLabel<T extends HTMLElement = HTMLInputElement>(
  target: HTMLElement,
  label: string,
): T {
  const found = target.querySelector<T>(`[aria-label="${label}"]`);
  if (!found) throw new Error(`no control labelled ${label}`);
  return found;
}

function buttonByText(target: HTMLElement, text: string): HTMLButtonElement {
  const found = Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
    (button) => button.textContent?.trim() === text,
  );
  if (!found) throw new Error(`no button labelled ${text}`);
  return found;
}

function setInput(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  flushSync(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function chooseSelect(trigger: HTMLElement, value: string): void {
  flushSync(() => trigger.click());
  const list = document.body.querySelector<HTMLElement>('.znote-select-panel[role="listbox"]');
  if (!list) throw new Error('select did not open');
  const option = list.querySelector<HTMLElement>(`[role="option"][data-value="${value}"]`);
  if (!option) throw new Error(`no select option ${value}`);
  flushSync(() => option.click());
}

function blur(input: HTMLElement): void {
  flushSync(() => {
    input.focus();
    input.blur();
  });
}

function click(button: HTMLElement): void {
  flushSync(() => button.click());
}

function preview(target: HTMLElement): string {
  return byLabel<HTMLPreElement>(target, 'YAML Front Matter 预览').textContent ?? '';
}

function attrRow(target: HTMLElement, name: string): HTMLElement | null {
  const row = Array.from(target.querySelectorAll<HTMLElement>('.metadata-attr')).find(
    (item) => item.querySelector('.metadata-attr-name')?.textContent === name,
  );
  return row ?? null;
}

describe('MetadataPanel', () => {
  it('loads title, tags, timestamps, attributes and the front matter preview', async () => {
    const api = fakeApi();
    const h = await mountPanel({ api });

    expect(api.listAttributes).toHaveBeenCalledWith('/vault.db');
    expect(api.noteAttributes).toHaveBeenCalledWith('/vault.db', 7);
    expect(byLabel(h.target, '笔记标题').value).toBe('原标题');
    expect(byLabel(h.target, '创建时间').value).toBe('2026-12-16T09:22');
    expect(h.target.querySelector('.metadata-readonly')?.textContent).toContain(
      '2026-12-18 10:00',
    );
    expect(
      Array.from(h.target.querySelectorAll('.metadata-chip-label')).map(
        (chip) => chip.textContent,
      ),
    ).toEqual(['work', 'a/b']);
    expect(attrRow(h.target, '备注')).not.toBeNull();
    expect(attrRow(h.target, '状态')).not.toBeNull();
    expect(attrRow(h.target, '评分')).toBeNull();
    const yaml = preview(h.target);
    expect(yaml).toContain('title: 原标题');
    expect(yaml).toContain('tags: [work, a/b]');
    expect(yaml).toContain('备注: 原有');
    expect(yaml).toContain('状态: todo');
  });

  it('renames the note title on blur and keeps Escape as cancel', async () => {
    const onRenameTitle = vi.fn(async () => true);
    const h = await mountPanel({ onRenameTitle });
    const title = byLabel(h.target, '笔记标题');

    setInput(title, '新标题');
    blur(title);
    await vi.waitFor(() => {
      expect(onRenameTitle).toHaveBeenCalledWith('新标题');
    });
    expect(preview(h.target)).toContain('title: 新标题');

    setInput(title, '不要保存');
    flushSync(() => {
      title.focus();
      title.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(title.value).toBe('原标题');
    expect(onRenameTitle).toHaveBeenCalledTimes(1);
  });

  it('shows an inline error when a title rename fails', async () => {
    const h = await mountPanel({ onRenameTitle: async () => false });
    const title = byLabel(h.target, '笔记标题');
    setInput(title, '失败标题');
    blur(title);
    await vi.waitFor(() => {
      expect(h.target.querySelector('.metadata-error')?.textContent).toContain('标题保存失败');
    });
  });

  it('edits custom attribute values, validates locally and shows backend errors', async () => {
    let failNext = false;
    const api = fakeApi({
      setAttributeValue: vi.fn(async () => {
        if (failNext) throw new Error('后端拒绝该值');
      }),
    });
    const h = await mountPanel({ api });

    const note = byLabel(h.target, '备注 值');
    setInput(note, '更新内容');
    blur(note);
    await vi.waitFor(() => {
      expect(api.setAttributeValue).toHaveBeenCalledWith('/vault.db', 7, 1, '更新内容');
    });
    await vi.waitFor(() => {
      expect(preview(h.target)).toContain('备注: 更新内容');
    });

    // Add unassigned existing attributes (评分 number, 来源 url).
    chooseSelect(byLabel<HTMLElement>(h.target, '选择要添加的属性'), '3');
    click(buttonByText(h.target, '添加属性'));
    expect(attrRow(h.target, '评分')).not.toBeNull();
    chooseSelect(byLabel<HTMLElement>(h.target, '选择要添加的属性'), '6');
    click(buttonByText(h.target, '添加属性'));
    expect(attrRow(h.target, '来源')).not.toBeNull();

    const source = byLabel(h.target, '来源 值');
    setInput(source, 'not-a-url');
    blur(source);
    await vi.waitFor(() => {
      expect(attrRow(h.target, '来源')?.querySelector('[role="alert"]')?.textContent).toContain(
        '协议',
      );
    });
    expect(api.setAttributeValue).toHaveBeenCalledTimes(1);

    setInput(source, 'https://example.com/a');
    blur(source);
    await vi.waitFor(() => {
      expect(api.setAttributeValue).toHaveBeenCalledWith(
        '/vault.db',
        7,
        6,
        'https://example.com/a',
      );
    });
    await vi.waitFor(() => {
      expect(preview(h.target)).toContain('来源: https://example.com/a');
    });

    const score = byLabel(h.target, '评分 值');
    setInput(score, '4.5');
    blur(score);
    await vi.waitFor(() => {
      expect(api.setAttributeValue).toHaveBeenCalledWith('/vault.db', 7, 3, '4.5');
    });
    await vi.waitFor(() => {
      expect(preview(h.target)).toContain('评分: "4.5"');
    });

    // Backend rejection surfaces inline.
    failNext = true;
    setInput(note, '错误值');
    blur(note);
    await vi.waitFor(() => {
      expect(attrRow(h.target, '备注')?.querySelector('[role="alert"]')?.textContent).toContain(
        '后端拒绝该值',
      );
    });
  });

  it('saves checkbox/select changes immediately and clears a value', async () => {
    const api = fakeApi();
    const h = await mountPanel({ api });

    chooseSelect(byLabel<HTMLElement>(h.target, '选择要添加的属性'), '4');
    click(buttonByText(h.target, '添加属性'));
    const checkbox = byLabel(h.target, '完成 值');
    click(checkbox);
    await vi.waitFor(() => {
      expect(api.setAttributeValue).toHaveBeenCalledWith('/vault.db', 7, 4, 'true');
    });
    await vi.waitFor(() => {
      expect(preview(h.target)).toContain('完成: "true"');
    });

    chooseSelect(byLabel<HTMLElement>(h.target, '状态 值'), 'done');
    await vi.waitFor(() => {
      expect(api.setAttributeValue).toHaveBeenCalledWith('/vault.db', 7, 2, 'done');
    });
    await vi.waitFor(() => {
      expect(preview(h.target)).toContain('状态: done');
    });

    click(byLabel<HTMLButtonElement>(h.target, '清除 备注'));
    await vi.waitFor(() => {
      expect(api.setAttributeValue).toHaveBeenCalledWith('/vault.db', 7, 1, null);
    });
    await vi.waitFor(() => {
      expect(attrRow(h.target, '备注')).toBeNull();
    });
    expect(preview(h.target)).not.toContain('备注');
    const addSelect = byLabel<HTMLElement>(h.target, '选择要添加的属性');
    flushSync(() => addSelect.click());
    const addOptions = document.body.querySelector<HTMLElement>('.znote-select-panel[role="listbox"]');
    expect(
      Array.from(addOptions?.querySelectorAll('[role="option"]') ?? []).map(
        (option) => option.textContent,
      ),
    ).toContain('备注（文本）');
    flushSync(() => addSelect.click());
  });

  it('adds and removes tags', async () => {
    const tags = fakeTags();
    const h = await mountPanel({ tags });

    const input = byLabel(h.target, '添加标签');
    setInput(input, 'new');
    click(buttonByText(h.target, '添加'));
    await vi.waitFor(() => {
      expect(tags.assignTag).toHaveBeenCalledWith('/vault.db', 7, 'new');
    });
    await vi.waitFor(() => {
      const labels = Array.from(h.target.querySelectorAll('.metadata-chip-label')).map(
        (chip) => chip.textContent,
      );
      expect(labels).toContain('new');
    });

    click(byLabel<HTMLButtonElement>(h.target, '移除标签 work'));
    await vi.waitFor(() => {
      expect(tags.unassignTag).toHaveBeenCalledWith('/vault.db', 7, 'work');
    });
    await vi.waitFor(() => {
      const labels = Array.from(h.target.querySelectorAll('.metadata-chip-label')).map(
        (chip) => chip.textContent,
      );
      expect(labels).not.toContain('work');
    });
    expect(preview(h.target)).not.toContain('work');
  });

  it('creates a new select/multiselect attribute and saves its value', async () => {
    const api = fakeApi();
    const h = await mountPanel({ api });

    click(buttonByText(h.target, '新建属性'));
    setInput(byLabel(h.target, '属性名称'), '标签2');
    chooseSelect(byLabel<HTMLElement>(h.target, '属性类型'), 'multiselect');
    setInput(byLabel(h.target, '可选项'), 'A, B');
    click(buttonByText(h.target, '创建属性'));

    await vi.waitFor(() => {
      expect(api.createAttribute).toHaveBeenCalledWith('/vault.db', '标签2', 'multiselect', [
        'A',
        'B',
      ]);
    });
    await vi.waitFor(() => {
      expect(attrRow(h.target, '标签2')).not.toBeNull();
    });
    const groups = h.target.querySelectorAll('[role="group"]');
    const multi = groups[groups.length - 1];
    const optionA = Array.from(multi.querySelectorAll<HTMLInputElement>('input')).find(
      (input) => input.getAttribute('aria-label') === 'A',
    );
    expect(optionA).toBeDefined();
    click(optionA!);
    await vi.waitFor(() => {
      expect(api.setAttributeValue).toHaveBeenCalledWith('/vault.db', 7, 99, '["A"]');
    });
    await vi.waitFor(() => {
      expect(preview(h.target)).toContain('标签2: "[\\"A\\"]"');
    });
  });

  it('requires an option list for select-like attributes before creating', async () => {
    const api = fakeApi();
    const h = await mountPanel({ api });
    click(buttonByText(h.target, '新建属性'));
    setInput(byLabel(h.target, '属性名称'), '空选项');
    chooseSelect(byLabel<HTMLElement>(h.target, '属性类型'), 'select');
    click(buttonByText(h.target, '创建属性'));
    await vi.waitFor(() => {
      expect(h.target.querySelector('.metadata-new-attr [role="alert"]')?.textContent).toContain(
        '至少填写一个选项',
      );
    });
    expect(api.createAttribute).not.toHaveBeenCalled();
  });

  it('updates the creation timestamp through the shell callback', async () => {
    const onSetCreatedAt = vi.fn(async () => true);
    const h = await mountPanel({ onSetCreatedAt });
    const created = byLabel(h.target, '创建时间');
    setInput(created, '2026-12-20T10:00');
    blur(created);
    await vi.waitFor(() => {
      expect(onSetCreatedAt).toHaveBeenCalledWith(new Date('2026-12-20T10:00').toISOString());
    });
  });

  it('reports a load failure inside the panel', async () => {
    const api = fakeApi({
      noteAttributes: vi.fn(async () => {
        throw new Error('数据库不可用');
      }),
    });
    const h = await mountPanel({ api, waitForLoad: false });
    await vi.waitFor(() => {
      expect(h.target.querySelector('[role="alert"]')?.textContent).toContain('数据库不可用');
    });
  });
});
