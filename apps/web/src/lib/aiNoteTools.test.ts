import { describe, expect, it, vi } from 'vitest';
import { replaceMarkdownText, runWebNoteTool } from './aiNoteTools';

describe('web sandbox notes API', () => {
  it('replaces exact text with occurrence/all/heading/paragraph scoping', () => {
    const body = '## 第一节\n\n相同内容\n\n第一段 target\n\n## 第二节\n\n相同内容\n\n第二段 target\n';
    expect(replaceMarkdownText(body, '相同内容', '改', {})).toMatchObject({ ok: false, extra: { occurrences: 2 } });
    const second = replaceMarkdownText(body, '相同内容', '改', { occurrence: 2 });
    expect(second.ok).toBe(true);
    expect(second.replaced).toBe(1);
    expect(second.newMarkdown).toContain('## 第一节\n\n相同内容');
    expect(second.newMarkdown).toContain('## 第二节\n\n改');
    const scoped = replaceMarkdownText(body, 'target', '已改', { heading: '第二节' });
    expect(scoped.ok).toBe(true);
    expect(scoped.newMarkdown).toContain('第一段 target');
    expect(scoped.newMarkdown).toContain('第二段 已改');
    const para = replaceMarkdownText(body, 'target', '段落改', { paragraph: 6, all: true });
    expect(para.ok).toBe(true);
    expect(para.newMarkdown).toContain('第二段 段落改');
    expect(para.newMarkdown).toContain('第一段 target');
    expect(replaceMarkdownText(body, '不存在', 'x')).toMatchObject({ ok: false });
  });

  it('routes notes.replace to the RPC write_note path and reports mutation', async () => {
    const note = {
      node: { id: 5, uid: 'uid-5', title: '长文', updated_at: '2026-12-20T00:00:00.000Z', parent_id: 1 },
      blocks: [{ content: 'hello old world' }],
    };
    const call = vi.fn(async (command: string) => {
      if (command === 'list_tree') {
        return [{ node: { id: 5, uid: 'uid-5', node_type: 'note', title: '长文', parent_id: 1, deleted: false }, depth: 1 }];
      }
      if (command === 'get_note') return note;
      if (command === 'write_note') return { note_id: 5, mtime: '2026-12-20T00:00:01.000Z' };
      return null;
    });
    const markMutation = vi.fn();
    const notifySaved = vi.fn();
    const result = await runWebNoteTool(
      'replace_in_note',
      { uid: 'uid-5', old_text: 'old', new_text: 'new' },
      { call, markMutation, notifySaved },
    );
    expect(result.ok).toBe(true);
    expect(result.mutated).toBe(true);
    expect(result.note_ids).toEqual([5]);
    expect(JSON.parse(result.content)).toMatchObject({ replaced: 1 });
    expect(call).toHaveBeenCalledWith('write_note', expect.objectContaining({
      noteId: 5,
      content: 'hello new world',
    }));
    expect(markMutation).toHaveBeenCalledTimes(1);
    expect(notifySaved).toHaveBeenCalledTimes(1);
  });
});
