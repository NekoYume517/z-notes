/**
 * Prompt dialog model (N62): defaults, validation, keyboard mapping, and the
 * folder choices for "move to".
 *
 * These are pure functions, so they pin behaviour that the component tests
 * would otherwise have to reach through the DOM.
 */
import { describe, expect, it } from 'vitest';

import type { TreeEntryDto } from '../ipc/bindings';
import {
  buildMoveOptions,
  createPromptFormRequest,
  createPromptRequest,
  DEFAULT_CANCEL_LABEL,
  DEFAULT_CONFIRM_LABEL,
  isPromptSubmittable,
  isPromptValuesSubmittable,
  parseMoveTarget,
  promptKeyAction,
  resolvePromptConfig,
  ROOT_OPTION_LABEL,
  treeNodeValue,
  type FolderTreeNode,
} from './promptDialog';

function entry(
  id: number,
  parentId: number | null,
  title: string,
  nodeType = 'folder',
): TreeEntryDto {
  return {
    depth: 0,
    node: {
      id,
      uid: `uid-${id}`,
      parent_id: parentId,
      node_type: nodeType,
      title,
      icon: null,
      sort: id,
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
      deleted: false,
    },
  };
}

const FOREST: TreeEntryDto[] = [
  entry(1, null, '工作'),
  entry(2, 1, '项目'),
  entry(3, 2, '子目录'),
  entry(4, null, '归档'),
];

describe('resolvePromptConfig', () => {
  it('fills default button labels', () => {
    const config = resolvePromptConfig({ title: '新名称' });
    expect(config.control).toBe('text');
    expect(config.confirmLabel).toBe(DEFAULT_CONFIRM_LABEL);
    expect(config.cancelLabel).toBe(DEFAULT_CANCEL_LABEL);
    expect(config.initialValue).toBe('');
    expect(config.options).toBeNull();
  });

  it('keeps an explicit prefill and imperative confirm label', () => {
    const config = resolvePromptConfig({
      title: '重命名笔记',
      initialValue: '旧标题',
      confirmLabel: '重命名',
      label: '新标题',
    });
    expect(config.initialValue).toBe('旧标题');
    expect(config.confirmLabel).toBe('重命名');
    expect(config.label).toBe('新标题');
  });

  it('uses a select when options are supplied and defaults to the first one', () => {
    const config = resolvePromptConfig({
      title: '移动文件夹',
      options: [
        { value: '', label: ROOT_OPTION_LABEL },
        { value: '1', label: '工作' },
      ],
    });
    expect(config.control).toBe('select');
    expect(config.initialValue).toBe('');
  });

  it('ignores a select prefill that is not one of the options', () => {
    const config = resolvePromptConfig({
      title: '移动文件夹',
      initialValue: '999',
      options: [{ value: '1', label: '工作' }],
    });
    expect(config.initialValue).toBe('1');
  });

  it('resolves extra text fields with their own defaults', () => {
    const config = resolvePromptConfig({
      title: '插入链接',
      initialValue: 'https://',
      fields: [
        { label: '显示文字', initialValue: '所选文字', optional: true },
        { label: '备注' },
      ],
    });
    expect(config.control).toBe('text');
    expect(config.fields).toEqual([
      { label: '显示文字', initialValue: '所选文字', placeholder: null, optional: true },
      { label: '备注', initialValue: '', placeholder: null, optional: false },
    ]);
  });

  it('uses swatches when a palette is supplied', () => {
    const config = resolvePromptConfig({
      title: '设置标签颜色',
      swatches: ['#111111', '#222222'],
    });
    expect(config.control).toBe('swatch');
    expect(config.swatches).toEqual(['#111111', '#222222']);
    expect(config.initialValue).toBe('');
  });

  it('keeps a swatch prefill outside the palette instead of resetting it', () => {
    const config = resolvePromptConfig({
      title: '设置标签颜色',
      initialValue: '#ffffff',
      swatches: ['#111111'],
    });
    // The custom-colour entry represents this value, so reopening the prompt
    // must not silently drop the colour the user already chose.
    expect(config.initialValue).toBe('#ffffff');
  });

  it('uses a tree when folder rows are supplied and defaults to the first row', () => {
    const tree: FolderTreeNode[] = [
      { id: null, title: ROOT_OPTION_LABEL, depth: 0, parentId: null, hasChildren: false },
      { id: 1, title: '工作', depth: 0, parentId: null, hasChildren: true },
      { id: 2, title: '项目', depth: 1, parentId: 1, hasChildren: false },
    ];
    const config = resolvePromptConfig({ title: '移动', tree });
    expect(config.control).toBe('tree');
    // Root row is `''`; it is the first row, so it is preselected.
    expect(config.initialValue).toBe('');
    expect(config.tree).toEqual(tree);

    const withoutRoot = resolvePromptConfig({
      title: '移动',
      tree: tree.slice(1),
    });
    expect(withoutRoot.initialValue).toBe('1');

    const badPrefill = resolvePromptConfig({ title: '移动', initialValue: '999', tree });
    expect(badPrefill.initialValue).toBe('');
    const keptPrefill = resolvePromptConfig({ title: '移动', initialValue: '2', tree });
    expect(keptPrefill.initialValue).toBe('2');
  });

  it('resolves a tree node value as the empty string for the root row', () => {
    expect(treeNodeValue({ id: null })).toBe('');
    expect(treeNodeValue({ id: 7 })).toBe('7');
  });
});

describe('isPromptSubmittable', () => {
  const text = resolvePromptConfig({ title: '新建笔记' });

  it('rejects empty and whitespace-only names', () => {
    expect(isPromptSubmittable(text, '')).toBe(false);
    expect(isPromptSubmittable(text, '   ')).toBe(false);
    expect(isPromptSubmittable(text, '\t\n')).toBe(false);
  });

  it('accepts a non-empty name', () => {
    expect(isPromptSubmittable(text, 'a')).toBe(true);
    expect(isPromptSubmittable(text, ' 读书笔记 ')).toBe(true);
  });

  it('only accepts values listed in the options for a select', () => {
    const select = resolvePromptConfig({
      title: '移动',
      options: [
        { value: '', label: ROOT_OPTION_LABEL },
        { value: '2', label: '项目' },
      ],
    });
    expect(isPromptSubmittable(select, '')).toBe(true);
    expect(isPromptSubmittable(select, '2')).toBe(true);
    expect(isPromptSubmittable(select, '3')).toBe(false);
  });

  it('accepts "no colour", a palette entry, or a custom hex for a swatch prompt', () => {
    const swatch = resolvePromptConfig({
      title: '颜色',
      swatches: ['#111111', '#222222'],
    });
    expect(isPromptSubmittable(swatch, '')).toBe(true);
    expect(isPromptSubmittable(swatch, '#111111')).toBe(true);
    // Outside the palette is still a real colour thanks to the custom entry.
    expect(isPromptSubmittable(swatch, '#333333')).toBe(true);
    expect(isPromptSubmittable(swatch, '#abc')).toBe(true);
    expect(isPromptSubmittable(swatch, '#12345')).toBe(false);
    expect(isPromptSubmittable(swatch, 'red')).toBe(false);
  });

  it('only accepts tree rows for a tree prompt, including the root sentinel only when present', () => {
    const withRoot = resolvePromptConfig({
      title: '移动',
      tree: [
        { id: null, title: ROOT_OPTION_LABEL, depth: 0, parentId: null, hasChildren: false },
        { id: 2, title: '项目', depth: 0, parentId: null, hasChildren: false },
      ],
    });
    expect(isPromptSubmittable(withRoot, '')).toBe(true);
    expect(isPromptSubmittable(withRoot, '2')).toBe(true);
    expect(isPromptSubmittable(withRoot, '3')).toBe(false);
    // A non-numeric value cannot sneak through either.
    expect(isPromptSubmittable(withRoot, '项目')).toBe(false);

    const withoutRoot = resolvePromptConfig({
      title: '移动',
      tree: [{ id: 2, title: '项目', depth: 0, parentId: null, hasChildren: false }],
    });
    expect(isPromptSubmittable(withoutRoot, '')).toBe(false);
    expect(isPromptSubmittable(withoutRoot, '2')).toBe(true);

    const empty = resolvePromptConfig({ title: '移动', tree: [] });
    expect(isPromptSubmittable(empty, '')).toBe(false);
    expect(isPromptSubmittable(empty, '1')).toBe(false);
  });
});

describe('isPromptValuesSubmittable', () => {
  it('requires the primary value plus every required extra field', () => {
    const required = resolvePromptConfig({
      title: '链接',
      initialValue: 'https://a',
      fields: [{ label: '显示文字' }],
    });
    expect(isPromptValuesSubmittable(required, ['https://a', '文字'])).toBe(true);
    expect(isPromptValuesSubmittable(required, ['https://a', '  '])).toBe(false);
    expect(isPromptValuesSubmittable(required, ['', '文字'])).toBe(false);
  });

  it('lets optional extra fields stay empty', () => {
    const optional = resolvePromptConfig({
      title: '链接',
      initialValue: 'https://a',
      fields: [{ label: '显示文字', optional: true }],
    });
    expect(isPromptValuesSubmittable(optional, ['https://a', ''])).toBe(true);
    expect(isPromptValuesSubmittable(optional, ['https://a'])).toBe(true);
  });
});

describe('promptKeyAction', () => {
  it('maps Enter to confirm and Escape to cancel', () => {
    expect(promptKeyAction('Enter')).toBe('confirm');
    expect(promptKeyAction('Escape')).toBe('cancel');
  });

  it('leaves every other key alone', () => {
    for (const key of ['Tab', 'a', ' ', 'ArrowDown', 'Shift']) {
      expect(promptKeyAction(key)).toBe('none');
    }
  });
});

describe('createPromptRequest', () => {
  it('resolves the config and exposes the resolver', () => {
    const values: (string | null)[] = [];
    const request = createPromptRequest({ title: '新建文件夹' }, (value) => values.push(value));
    expect(request.config.title).toBe('新建文件夹');
    request.resolve(null);
    request.resolve('草稿');
    expect(values).toEqual([null, '草稿']);
  });
});

describe('createPromptFormRequest', () => {
  it('settles every field value or null', () => {
    const settled: (string[] | null)[] = [];
    const request = createPromptFormRequest(
      {
        title: '插入链接',
        initialValue: 'https://',
        fields: [{ label: '显示文字', optional: true }],
      },
      (values) => settled.push(values),
    );
    request.resolve(['https://example.com', '示例']);
    request.resolve(null);
    expect(settled).toEqual([['https://example.com', '示例'], null]);
    expect(request.config.fields).toHaveLength(1);
  });
});

describe('parseMoveTarget', () => {
  it('treats an empty value as the root', () => {
    expect(parseMoveTarget('')).toBeNull();
    expect(parseMoveTarget('   ')).toBeNull();
  });

  it('parses an integer parent id', () => {
    expect(parseMoveTarget('12')).toBe(12);
    expect(parseMoveTarget(' 12 ')).toBe(12);
  });

  it('rejects non-integer input', () => {
    expect(parseMoveTarget('abc')).toBeUndefined();
    expect(parseMoveTarget('1.5')).toBeUndefined();
    expect(parseMoveTarget('12px')).toBeUndefined();
  });
});

describe('buildMoveOptions', () => {
  it('puts the root first, then every folder as a full path', () => {
    // 99 is a note that is not in the listing, so nothing is excluded.
    const options = buildMoveOptions(FOREST, 99);
    expect(options).toEqual([
      { value: '', label: ROOT_OPTION_LABEL },
      { value: '1', label: '工作' },
      { value: '2', label: '工作 / 项目' },
      { value: '3', label: '工作 / 项目 / 子目录' },
      { value: '4', label: '归档' },
    ]);
  });

  it('excludes the moving node and its whole subtree', () => {
    const values = buildMoveOptions(FOREST, 1).map((option) => option.value);
    expect(values).toEqual(['', '4']);
  });

  it('does not offer notes as parents', () => {
    const withNote = [...FOREST, entry(5, 1, '一篇笔记', 'note')];
    const values = buildMoveOptions(withNote, 4).map((option) => option.value);
    expect(values).not.toContain('5');
  });

  it('labels untitled folders instead of leaving an empty row', () => {
    const untitled = [entry(7, null, '   ')];
    expect(buildMoveOptions(untitled, 4)[1].label).toBe('未命名');
  });
});
