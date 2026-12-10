import { describe, expect, it } from 'vitest';

import {
  ORDER_LOST_WARNING,
  WHITEBOARD_NEEDS_HEADINGS,
  hasHeadingStructure,
  planSwitch,
  switchConfirmLabel,
} from './switchPlan';

const paragraph = { block_type: 'paragraph', props: '{}' };
const heading = { block_type: 'heading', props: '{"level":1}' };

describe('hasHeadingStructure', () => {
  it('detects a heading block or a level prop', () => {
    expect(hasHeadingStructure([paragraph])).toBe(false);
    expect(hasHeadingStructure([heading])).toBe(true);
    expect(hasHeadingStructure([paragraph, { block_type: 'text', props: '{"level":2}' }])).toBe(
      true,
    );
  });

  it('tolerates malformed props', () => {
    expect(hasHeadingStructure([{ block_type: 'text', props: '{bad' }])).toBe(false);
    expect(hasHeadingStructure([{ block_type: 'text', props: null }])).toBe(false);
  });
});

describe('planSwitch', () => {
  it('is a no-op when the target is the current type', () => {
    const decision = planSwitch('task', 'task', [paragraph]);
    expect(decision).toEqual({
      allowed: true,
      reason: null,
      requiresConfirmation: false,
      warning: null,
    });
  });

  it('blocks the whiteboard without headings', () => {
    const decision = planSwitch('whiteboard', 'text', [paragraph]);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe(WHITEBOARD_NEEDS_HEADINGS);
    expect(decision.warning).toBeNull();
  });

  it('allows the whiteboard with headings and no confirmation', () => {
    const decision = planSwitch('whiteboard', 'text', [heading]);
    expect(decision.allowed).toBe(true);
    expect(decision.requiresConfirmation).toBe(false);
  });

  it('requires confirmation for the lossy board switch', () => {
    const decision = planSwitch('board', 'task', [paragraph]);
    expect(decision.allowed).toBe(true);
    expect(decision.requiresConfirmation).toBe(true);
    expect(decision.warning).toEqual(ORDER_LOST_WARNING);
  });

  it('allows lossless switches without confirmation', () => {
    for (const target of ['task', 'table', 'text'] as const) {
      const decision = planSwitch(target, 'text', [paragraph]);
      expect(decision.allowed).toBe(true);
      expect(decision.requiresConfirmation).toBe(false);
      expect(decision.warning).toBeNull();
    }
  });
});

describe('switchConfirmLabel', () => {
  it('names the target in the imperative', () => {
    expect(switchConfirmLabel('board')).toBe('切换为看板');
    expect(switchConfirmLabel('task')).toBe('切换为任务');
  });
});
