import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SearchPageDto } from '../../ipc/bindings';
import { SEARCH_DEBOUNCE_MS, SearchRunner } from './searchController';

function page(nodeIds: number[] = []): SearchPageDto {
  return {
    items: nodeIds.map((id) => ({
      node_id: id,
      uid: `u${id}`,
      title: `t${id}`,
      matched: 'body',
      snippet: '',
      rank: 0,
    })),
    has_more: false,
    next_cursor: null,
    mode: 'prefix',
  } as unknown as SearchPageDto;
}

describe('SearchRunner', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces a burst of keystrokes into a single call', async () => {
    expect(SEARCH_DEBOUNCE_MS).toBe(300);
    const calls: string[] = [];
    const runner = new SearchRunner({
      search: (query) => {
        calls.push(query);
        return Promise.resolve(page());
      },
      onResult: () => {},
    });

    runner.schedule('a');
    runner.schedule('ab');
    runner.schedule('abc');
    expect(calls).toEqual([]);

    await vi.advanceTimersByTimeAsync(299);
    expect(calls).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual(['abc']);
    runner.dispose();
  });

  it('ignores a stale reply that lands after a newer query', async () => {
    const resolvers = new Map<string, (p: SearchPageDto) => void>();
    const results: number[][] = [];
    const runner = new SearchRunner({
      search: (query) =>
        new Promise<SearchPageDto>((resolve) => {
          resolvers.set(query, resolve);
        }),
      onResult: (p) => results.push(p.items.map((item) => item.node_id)),
    });

    runner.schedule('first');
    await vi.advanceTimersByTimeAsync(300);
    runner.schedule('second');
    await vi.advanceTimersByTimeAsync(300);

    // Newer reply first, then the older one: only the newer must paint.
    resolvers.get('second')!(page([2]));
    await Promise.resolve();
    resolvers.get('first')!(page([1]));
    await Promise.resolve();
    await Promise.resolve();

    expect(results).toEqual([[2]]);
    runner.dispose();
  });

  it('cancel drops the pending query and reports idle', async () => {
    const calls: string[] = [];
    const loading: boolean[] = [];
    const runner = new SearchRunner({
      search: (query) => {
        calls.push(query);
        return Promise.resolve(page());
      },
      onResult: () => {},
      onLoading: (value) => loading.push(value),
    });

    runner.schedule('a');
    runner.cancel();
    await vi.advanceTimersByTimeAsync(1000);

    expect(calls).toEqual([]);
    expect(loading.at(-1)).toBe(false);
    runner.dispose();
  });

  it('routes failures to onError', async () => {
    const errors: unknown[] = [];
    const runner = new SearchRunner({
      search: () => Promise.reject(new Error('boom')),
      onResult: () => {},
      onError: (error) => errors.push(error),
    });

    runner.schedule('x');
    await vi.advanceTimersByTimeAsync(300);
    await Promise.resolve();
    await Promise.resolve();

    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('boom');
    runner.dispose();
  });
});
