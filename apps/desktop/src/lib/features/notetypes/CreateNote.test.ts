import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(here, 'CreateNote.tsx'), 'utf8');

describe('CreateNote dialog', () => {
  it('offers only the default editor — no note-type picker', () => {
    expect(source).toContain('创建笔记');
    expect(source).toContain("oncreate(name.current?.value.trim() || '未命名笔记')");
    expect(source).not.toContain('笔记类型');
    expect(source).not.toContain('type="radio"');
    expect(source).not.toContain('fieldset');
    expect(source).not.toContain('任务');
    expect(source).not.toContain('看板');
    expect(source).not.toContain('白板');
    expect(source).not.toContain('表格');
    expect(source).not.toMatch(/oncreate:\s*\([^)]*,/);
  });
});
