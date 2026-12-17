import { describe, expect, it, vi } from 'vitest';

import type { AttachmentListDto, AttachmentEntryDto } from '../../ipc/bindings';
import { loadNoteAttachmentSizes, ATTACHMENT_SIZE_PAGE_LIMIT } from './attachmentSizes';

function entry(overrides: Partial<AttachmentEntryDto> = {}): AttachmentEntryDto {
  return {
    id: 1,
    uid: 'uid',
    node_id: 7,
    hash: 'a'.repeat(64),
    mime: 'application/pdf',
    size: 2048,
    path: '.znotes/cache/attachments/7/assets/paper.pdf',
    filename: 'paper.pdf',
    created_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function page(
  items: AttachmentEntryDto[],
  hasMore: boolean,
  offset = 0,
): AttachmentListDto {
  return { items, total: items.length, offset, limit: ATTACHMENT_SIZE_PAGE_LIMIT, has_more: hasMore };
}

describe('loadNoteAttachmentSizes', () => {
  it('pages through all attachment rows for the note and builds a size map', async () => {
    const listAttachments = vi
      .fn()
      .mockResolvedValueOnce(page([entry({ filename: 'paper.pdf', size: 2048 })], true, 0))
      .mockResolvedValueOnce(
        page(
          [entry({ id: 2, filename: 'clip.mp4', path: '.znotes/cache/attachments/7/assets/clip.mp4', size: 4096 })],
          false,
          1,
        ),
      );
    const map = await loadNoteAttachmentSizes('db.sqlite', 7, { listAttachments });

    expect(listAttachments).toHaveBeenNthCalledWith(1, 'db.sqlite', {
      nodeId: 7,
      offset: 0,
      limit: ATTACHMENT_SIZE_PAGE_LIMIT,
    });
    expect(listAttachments).toHaveBeenNthCalledWith(2, 'db.sqlite', {
      nodeId: 7,
      offset: 1,
      limit: ATTACHMENT_SIZE_PAGE_LIMIT,
    });
    expect(map['paper.pdf']).toBe(2048);
    expect(map['clip.mp4']).toBe(4096);
  });

  it('returns an empty map when the lookup fails or the database path is absent', async () => {
    const failing = vi.fn(async () => {
      throw new Error('database unavailable');
    });
    expect(await loadNoteAttachmentSizes('db.sqlite', 7, { listAttachments: failing })).toEqual({});
    const unused = vi.fn();
    expect(await loadNoteAttachmentSizes('', 7, { listAttachments: unused })).toEqual({});
    expect(await loadNoteAttachmentSizes('db.sqlite', Number.NaN, { listAttachments: unused })).toEqual({});
    expect(unused).not.toHaveBeenCalled();
  });
});
