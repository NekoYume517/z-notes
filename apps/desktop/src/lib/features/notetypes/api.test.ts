import { describe, expect, it, vi } from 'vitest';

import type { NodeDto, NoteDto } from '../../ipc/bindings';
import { createNoteTypeApi, type NoteTypeCommands } from './api';

function note(): NoteDto {
  const node: NodeDto = {
    id: 7,
    uid: 'uid-7',
    parent_id: null,
    node_type: 'note',
    title: '笔记',
    icon: null,
    sort: 0,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-02T00:00:00.000Z',
    deleted: false,
  };
  return { node, blocks: [] };
}

function backend(overrides: Partial<NoteTypeCommands> = {}): NoteTypeCommands {
  return {
    getNoteType: vi.fn(async () => ({ status: 'ok' as const, data: 'task' })),
    setNoteType: vi.fn(async () => ({
      status: 'ok' as const,
      data: {
        from: 'task',
        to: 'board',
        warnings: [{ code: 'order_lost', message: '顺序会丢失' }],
        note: note(),
      },
    })),
    ...overrides,
  };
}

describe('note type API seam', () => {
  it('parses the stored wire spelling into the NoteType union', async () => {
    const api = createNoteTypeApi(backend());
    await expect(api.getNoteType('/db', 7)).resolves.toBe('task');
    // The legacy alias is normalised too.
    const legacy = createNoteTypeApi(
      backend({ getNoteType: vi.fn(async () => ({ status: 'ok' as const, data: 'canvas' })) }),
    );
    await expect(legacy.getNoteType('/db', 7)).resolves.toBe('whiteboard');
  });

  it('returns the committed type, warnings and note from a switch', async () => {
    const fake = backend();
    const api = createNoteTypeApi(fake);

    const result = await api.setNoteType('/db', 7, 'board');
    expect(fake.setNoteType).toHaveBeenCalledWith('/db', 7, 'board');
    expect(result.to).toBe('board');
    expect(result.warnings).toEqual([{ code: 'order_lost', message: '顺序会丢失' }]);
    expect(result.note.node.id).toBe(7);
  });

  it('throws the backend message instead of returning an error envelope', async () => {
    const api = createNoteTypeApi(
      backend({
        setNoteType: vi.fn(async () => ({
          status: 'error' as const,
          error: { code: 'INVALID_QUERY' as const, message: '白板需要标题' },
        })),
      }),
    );
    await expect(api.setNoteType('/db', 7, 'whiteboard')).rejects.toThrow('白板需要标题');
  });
});