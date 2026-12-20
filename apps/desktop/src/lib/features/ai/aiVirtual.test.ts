import { describe, expect, it } from 'vitest';
import {
  AI_FALLBACK_VIEWPORT_HEIGHT,
  AI_MESSAGE_GAP,
  AI_PART_GAP,
  computeVirtualWindow,
  estimateMessageHeight,
  estimatePartHeight,
  estimateTextHeight,
  partKeyFor,
  shouldVirtualizeMessages,
  shouldVirtualizeParts,
} from './aiVirtual';
import type { AiMessage, AiPart, AiToolPart } from './aiChatModel';

function items(count: number, height = 100) {
  return Array.from({ length: count }, (_, index) => ({ index, height }));
}

describe('aiVirtual windowing math', () => {
  it('computes the rendered range and spacer heights including gaps', () => {
    const list = items(10, 100);
    const win = computeVirtualWindow({
      items: list,
      heightOf: (item) => item.height,
      scrollTop: 0,
      viewportHeight: 300,
      gap: 16,
      overscan: 0,
    });
    expect(win.start).toBe(0);
    expect(win.end).toBe(3); // tops 0, 116, 232 intersect [0, 300)
    expect(win.topHeight).toBe(0);
    // 7 skipped items (3..9) + 7 gaps after the window.
    expect(win.bottomHeight).toBe(7 * 100 + 7 * 16);
    // Rendered height + gap + spacer (bottomHeight - gap) equals total.
    const rendered = 3 * 100 + 2 * 16;
    const domHeight = rendered + 16 + (win.bottomHeight - 16);
    const total = 10 * 100 + 9 * 16;
    expect(domHeight).toBe(total);
  });

  it('pins the window to the end when auto-following', () => {
    const list = items(10, 100);
    const win = computeVirtualWindow({
      items: list,
      heightOf: (item) => item.height,
      scrollTop: 0,
      viewportHeight: 300,
      gap: 16,
      overscan: 0,
      pinnedEnd: true,
    });
    expect(win.start).toBe(7);
    expect(win.end).toBe(10);
    expect(win.topHeight).toBe(7 * 100 + 7 * 16);
    expect(win.bottomHeight).toBe(0);
    // The pinned range always ends at the newest item even with stale scrollTop.
    expect(win.end).toBe(list.length);
  });

  it('honours overscan on both sides and clamps outside the list', () => {
    const list = items(5, 100);
    const win = computeVirtualWindow({
      items: list,
      heightOf: (item) => item.height,
      scrollTop: 300,
      viewportHeight: 100,
      gap: 0,
      overscan: 100,
    });
    expect(win.start).toBe(2); // band is [200, 500); item 1 ends exactly at 200
    expect(win.end).toBe(5);
    expect(win.topHeight).toBe(200);
    expect(win.bottomHeight).toBe(0);

    const past = computeVirtualWindow({
      items: list,
      heightOf: (item) => item.height,
      scrollTop: 5000,
      viewportHeight: 100,
      gap: 0,
      overscan: 0,
    });
    expect(past.start).toBe(4);
    expect(past.end).toBe(5);

    const empty = computeVirtualWindow({
      items: [],
      heightOf: () => 100,
      scrollTop: 0,
      viewportHeight: 300,
      gap: 16,
      overscan: 0,
    });
    expect(empty).toEqual({ start: 0, end: 0, topHeight: 0, bottomHeight: 0 });
  });

  it('uses the fallback viewport height when layout is unavailable', () => {
    const list = items(20, 100);
    const win = computeVirtualWindow({
      items: list,
      heightOf: (item) => item.height,
      scrollTop: 0,
      viewportHeight: 0,
      gap: 0,
      overscan: 0,
      pinnedEnd: true,
    });
    expect(win.end).toBe(20);
    expect(win.start).toBe(20 - Math.ceil(AI_FALLBACK_VIEWPORT_HEIGHT / 100));
  });

  it('exposes stable thresholds and part keys', () => {
    expect(shouldVirtualizeMessages(12)).toBe(false);
    expect(shouldVirtualizeMessages(13)).toBe(true);
    expect(shouldVirtualizeParts(16)).toBe(false);
    expect(shouldVirtualizeParts(17)).toBe(true);
    expect(AI_MESSAGE_GAP).toBe(16);
    expect(AI_PART_GAP).toBe(8);

    const tool: AiToolPart = {
      kind: 'tool',
      callId: 'call_1',
      name: 'read_note',
      label: '读取',
      arguments: null,
      status: 'done',
      summary: '',
      mutated: false,
      noteId: null,
      createdNoteId: null,
    };
    const text: AiPart = { kind: 'text', text: 'hello' };
    expect(partKeyFor(tool, 2)).toBe('call_1-2');
    expect(partKeyFor(text, 3)).toBe('text-3');
  });

  it('estimates positive heights that grow with content', () => {
    expect(estimateTextHeight('')).toBe(0);
    expect(estimateTextHeight('hello')).toBeGreaterThan(0);
    expect(estimateTextHeight('line\n'.repeat(20))).toBeGreaterThan(estimateTextHeight('line'));

    const small: AiToolPart = {
      kind: 'tool', callId: 'a', name: 'x', label: 'x', arguments: null,
      status: 'done', summary: '', mutated: false, noteId: null, createdNoteId: null,
    };
    const rich: AiToolPart = {
      ...small, callId: 'b', status: 'running', arguments: { q: 1 },
      summary: 'summary '.repeat(12), mutated: true,
    };
    expect(estimatePartHeight(rich)).toBeGreaterThan(estimatePartHeight(small));

    const user: AiMessage = { id: 'u', role: 'user', content: '你好', parts: [] };
    const assistant: AiMessage = {
      id: 'a',
      role: 'assistant',
      status: 'done',
      parts: [small, { kind: 'text', text: '回答'.repeat(100) }],
      reasoning: '想一想',
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
    expect(estimateMessageHeight(user)).toBeGreaterThanOrEqual(42);
    expect(estimateMessageHeight(assistant)).toBeGreaterThan(estimateMessageHeight(user));
  });
});
