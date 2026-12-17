import { describe, expect, it } from 'vitest';

import {
  ATTRIBUTE_TYPES,
  ATTRIBUTE_TYPE_LABELS,
  attributeInputPlaceholder,
  attributeTypeLabel,
  attributeValueError,
  buildFrontmatterPreview,
  draftForValue,
  formatAttributeValue,
  formatLocalDateTime,
  fromLocalDateTimeInput,
  parseAttributeOptions,
  parseMultiselect,
  parseOptionInput,
  toLocalDateTimeInput,
  usesOptions,
  yamlScalar,
} from './metadataModel';

describe('metadata attribute model', () => {
  it('labels every backend attribute type', () => {
    expect(ATTRIBUTE_TYPES).toEqual([
      'text',
      'number',
      'date',
      'select',
      'multiselect',
      'checkbox',
      'url',
      'relation',
    ]);
    expect(attributeTypeLabel('text')).toBe('文本');
    expect(attributeTypeLabel('multiselect')).toBe('多选');
    expect(attributeTypeLabel('unknown')).toBe('unknown');
    expect(Object.keys(ATTRIBUTE_TYPE_LABELS)).toHaveLength(8);
    expect(usesOptions('select')).toBe(true);
    expect(usesOptions('multiselect')).toBe(true);
    expect(usesOptions('text')).toBe(false);
    expect(attributeInputPlaceholder('url')).toContain('https://');
  });

  it('parses option lists and option input defensively', () => {
    expect(parseAttributeOptions('["todo","done"]')).toEqual(['todo', 'done']);
    expect(parseAttributeOptions('not json')).toEqual([]);
    expect(parseAttributeOptions('{"a":1}')).toEqual([]);
    expect(parseAttributeOptions('[1,"x",null]')).toEqual(['x']);
    expect(parseAttributeOptions(null)).toEqual([]);
    expect(parseOptionInput('A, B\nC，A')).toEqual(['A', 'B', 'C']);
    expect(parseMultiselect('["a","b"]')).toEqual(['a', 'b']);
    expect(parseMultiselect('')).toEqual([]);
  });

  it('derives initial drafts and formatted display per type', () => {
    expect(draftForValue('text', 'hello')).toBe('hello');
    expect(draftForValue('text', null)).toBe('');
    expect(draftForValue('date', '2026-12-18T10:00:00.000Z')).toBe('2026-12-18');
    expect(draftForValue('checkbox', null)).toBe('false');
    expect(draftForValue('multiselect', null)).toBe('[]');

    expect(formatAttributeValue('checkbox', 'true')).toBe('是');
    expect(formatAttributeValue('checkbox', 'false')).toBe('否');
    expect(formatAttributeValue('multiselect', '["a","b"]')).toBe('a、b');
    expect(formatAttributeValue('multiselect', '[]')).toBe('—');
    expect(formatAttributeValue('text', null)).toBe('—');
    expect(formatAttributeValue('text', '值')).toBe('值');
  });

  it('validates values locally with the same rules as the backend', () => {
    expect(attributeValueError('number', '12.5')).toBeNull();
    expect(attributeValueError('number', 'abc')).toContain('数字');
    expect(attributeValueError('number', '')).toBeNull();
    expect(attributeValueError('date', '2026-12-18')).toBeNull();
    expect(attributeValueError('date', '2026-12-18T10:00:00Z')).toBeNull();
    expect(attributeValueError('date', '18/12/2026')).toContain('YYYY-MM-DD');
    expect(attributeValueError('checkbox', 'true')).toBeNull();
    expect(attributeValueError('checkbox', 'yes')).toContain('true');
    expect(attributeValueError('url', 'https://example.com')).toBeNull();
    expect(attributeValueError('url', 'example.com')).toContain('协议');
    expect(attributeValueError('relation', '42')).toBeNull();
    expect(attributeValueError('relation', 'note-1')).toContain('节点 ID');
    expect(attributeValueError('text', '任意内容')).toBeNull();
    expect(attributeValueError('select', 'anything')).toBeNull();
  });

  it('round-trips local datetime input values', () => {
    const local = new Date(2026, 11, 18, 9, 30, 0, 0);
    const iso = local.toISOString();
    expect(toLocalDateTimeInput(iso)).toBe('2026-12-18T09:30');
    expect(fromLocalDateTimeInput('2026-12-18T09:30')).toBe(iso);
    expect(fromLocalDateTimeInput('')).toBeNull();
    expect(fromLocalDateTimeInput('not-a-date')).toBeNull();
    expect(formatLocalDateTime(iso)).toBe('2026-12-18 09:30');
    expect(formatLocalDateTime('garbage')).toBe('garbage');
  });

  it('quotes YAML scalars only when needed', () => {
    expect(yamlScalar('我的笔记')).toBe('我的笔记');
    expect(yamlScalar('work/projects')).toBe('work/projects');
    expect(yamlScalar('a: b')).toBe('"a: b"');
    expect(yamlScalar('#tag')).toBe('"#tag"');
    expect(yamlScalar('- item')).toBe('"- item"');
    expect(yamlScalar('')).toBe('""');
    expect(yamlScalar(' true ')).toBe('" true "');
    expect(yamlScalar('true')).toBe('"true"');
    expect(yamlScalar('123')).toBe('"123"');
    expect(yamlScalar('say "hi"')).toBe('"say \\"hi\\""');
    expect(yamlScalar('a\nb')).toBe('"a\\nb"');
  });

  it('builds the YAML front matter preview with tags and custom attributes', () => {
    const yaml = buildFrontmatterPreview({
      title: '会议纪要',
      createdAt: '2026-12-16T01:22:00.000Z',
      updatedAt: '2026-12-18T02:00:00.000Z',
      tags: ['work', 'a/b'],
      attributes: [
        { name: '状态', value: 'done' },
        { name: '评分', value: null },
        { name: '备注', value: '重要: 事项' },
      ],
    });
    expect(yaml.startsWith('---\n')).toBe(true);
    expect(yaml.endsWith('---\n')).toBe(true);
    expect(yaml).toContain('title: 会议纪要\n');
    expect(yaml).toContain('created_at: 2026-12-16T01:22:00.000Z\n');
    expect(yaml).toContain('updated_at: 2026-12-18T02:00:00.000Z\n');
    expect(yaml).toContain('tags: [work, a/b]\n');
    expect(yaml).toContain('状态: done\n');
    expect(yaml).toContain('备注: "重要: 事项"\n');
    expect(yaml).not.toContain('评分');
  });

  it('shows empty tags and a fallback title in the preview', () => {
    const yaml = buildFrontmatterPreview({
      title: '',
      createdAt: '2026-12-16T01:22:00.000Z',
      updatedAt: '2026-12-16T01:22:00.000Z',
      tags: [],
      attributes: [],
    });
    expect(yaml).toContain('title: 未命名\n');
    expect(yaml).toContain('tags: []\n');
  });
});
