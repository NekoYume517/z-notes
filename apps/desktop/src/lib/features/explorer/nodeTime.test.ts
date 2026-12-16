import { describe, expect, it } from 'vitest';
import { formatNodeTime } from './nodeTime';

describe('formatNodeTime', () => {
  it('formats a timestamp as local YYYY-MM-DD HH:mm', () => {
    const local = new Date(2024, 4, 6, 7, 8, 9);
    expect(formatNodeTime(local.toISOString())).toBe('2024-05-06 07:08');
  });

  it('falls back to a dash for missing or invalid values', () => {
    expect(formatNodeTime(null)).toBe('—');
    expect(formatNodeTime('')).toBe('—');
    expect(formatNodeTime('not-a-date')).toBe('—');
  });
});
