import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  executeJavaScriptInSandbox,
  truncateJsOutput,
  type JsHostApi,
  type SandboxWorkerLike,
} from './jsSandbox';

const WORKER_SOURCE = readFileSync(
  resolve(process.cwd(), 'public/ai-sandbox-worker.js'),
  'utf8',
);

interface WorkerRunOutcome {
  ok: boolean;
  value?: string;
  stdout?: string;
  error?: string;
}

/** Run the real worker script in a VM context (no window/document/localStorage). */
async function runInWorkerVm(
  code: string,
  host: {
    fetch?: (args: Record<string, unknown>) => Promise<unknown> | unknown;
    notes?: (method: string, args: Record<string, unknown>) => Promise<unknown> | unknown;
  } = {},
): Promise<WorkerRunOutcome & { calls: Array<{ api: string; method: string; args: Record<string, unknown> }> }> {
  const calls: Array<{ api: string; method: string; args: Record<string, unknown> }> = [];
  const outbox: unknown[] = [];
  const sandbox: Record<string, unknown> = {};
  sandbox.self = sandbox;
  sandbox.postMessage = (message: unknown) => {
    outbox.push(message);
  };
  createContext(sandbox);
  runInContext(WORKER_SOURCE, sandbox);
  const onmessage = sandbox.onmessage as (event: { data: unknown }) => void;
  expect(typeof onmessage).toBe('function');
  onmessage({ data: { type: 'run', code } });

  let outcome: WorkerRunOutcome | null = null;
  for (let step = 0; step < 200 && outcome === null; step += 1) {
    await new Promise((resolveTick) => setTimeout(resolveTick, 0));
    while (outbox.length > 0) {
      const raw = outbox.shift() as Record<string, unknown>;
      if (raw.type === 'done') {
        outcome = raw as unknown as WorkerRunOutcome;
        break;
      }
      if (raw.type === 'proxy') {
        const api = String(raw.api);
        const method = String(raw.method);
        const args = (raw.args ?? {}) as Record<string, unknown>;
        calls.push({ api, method, args });
        try {
          let value: unknown;
          if (api === 'fetch') {
            if (!host.fetch) throw new Error('no fetch host');
            value = await host.fetch(args);
          } else if (api === 'notes') {
            if (!host.notes) throw new Error('no notes host');
            value = await host.notes(method, args);
          } else {
            throw new Error('unknown api ' + api);
          }
          onmessage({ data: { type: 'proxy-result', id: raw.id, ok: true, value } });
        } catch (error) {
          onmessage({
            data: {
              type: 'proxy-result',
              id: raw.id,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
      }
    }
  }
  if (!outcome) throw new Error('worker did not finish');
  return { ...outcome, calls };
}

describe('AI JavaScript sandbox worker (real script in a VM context)', () => {
  it('returns values and captures console output', async () => {
    const result = await runInWorkerVm("console.log('hi', { a: 1 }); console.warn('careful'); return 2 + 3;");
    expect(result.ok).toBe(true);
    expect(result.value).toBe('5');
    expect(result.stdout).toBe('hi {"a":1}\n[warn] careful\n');
  });

  it('reports thrown errors as structured failures', async () => {
    const result = await runInWorkerVm("console.log('before'); throw new Error('boom');");
    expect(result.ok).toBe(false);
    expect(result.error).toContain('boom');
    expect(result.stdout).toBe('before\n');
  });

  it('cannot access window, document or localStorage', async () => {
    const types = await runInWorkerVm(
      "return [typeof window, typeof document, typeof localStorage, typeof self.fetch, typeof notes];",
    );
    expect(types.ok).toBe(true);
    expect(types.value).toBe('["undefined","undefined","undefined","function","object"]');
    const failed = await runInWorkerVm("return window.document;");
    expect(failed.ok).toBe(false);
    expect(failed.error).toMatch(/window is not defined|undefined/i);
    const failedStorage = await runInWorkerVm("return localStorage.getItem('x');");
    expect(failedStorage.ok).toBe(false);
  });

  it('exposes fetch and notes through the host proxy', async () => {
    const fetchCalls: Array<Record<string, unknown>> = [];
    const noteCalls: Array<{ method: string; args: Record<string, unknown> }> = [];
    const result = await runInWorkerVm(
      `
      const response = await fetch('https://example.com/api', { headers: { Accept: 'application/json' } });
      const data = await response.json();
      const folders = await notes.listFolders();
      const search = await notes.search('工作', { limit: 3 });
      const replaced = await notes.replace('uid-1', 'old', 'new', { all: true });
      console.log('status', response.status);
      return { items: data.items.length, folders: folders.folders.length, hits: search.hits.length, replaced: replaced.replaced };
      `,
      {
        fetch: (args) => {
          fetchCalls.push(args);
          return {
            status: 200,
            ok: true,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ items: [1, 2, 3] }),
            truncated: false,
          };
        },
        notes: (method, args) => {
          noteCalls.push({ method, args });
          if (method === 'list_folders') {
            return { ok: true, folders: [{ id: 1, title: '默认' }] };
          }
          if (method === 'search_notes') {
            return { ok: true, hits: [{ id: 2 }, { id: 3 }] };
          }
          if (method === 'replace_in_note') {
            return { ok: true, replaced: 4, occurrences: 4 };
          }
          throw new Error('unexpected');
        },
      },
    );
    expect(result.ok).toBe(true);
    expect(JSON.parse(result.value ?? '')).toEqual({ items: 3, folders: 1, hits: 2, replaced: 4 });
    expect(result.stdout).toBe('status 200\n');
    expect(fetchCalls[0]).toMatchObject({
      url: 'https://example.com/api',
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    expect(noteCalls.map((call) => call.method)).toEqual(['list_folders', 'search_notes', 'replace_in_note']);
    expect(noteCalls[1].args).toMatchObject({ query: '工作', limit: 3 });
    expect(noteCalls[2].args).toMatchObject({ uid: 'uid-1', old_text: 'old', new_text: 'new', all: true });
  });

  it('surfaces failed host calls to the script', async () => {
    const result = await runInWorkerVm(
      "try { await notes.read(99); } catch (error) { return 'caught:' + error.message; }",
      {
        notes: () => {
          throw new Error('未找到笔记');
        },
      },
    );
    expect(result.ok).toBe(true);
    expect(result.value).toBe('caught:未找到笔记');
  });

  it('bounds console output and return value sizes', async () => {
    const result = await runInWorkerVm(
      "for (let i = 0; i < 400; i += 1) console.log('line-' + i + '-' + 'x'.repeat(200)); return 'y'.repeat(80000);",
    );
    expect(result.ok).toBe(true);
    expect(result.stdout).toContain('输出已截断');
    expect((result.stdout ?? '').length).toBeLessThan(51000);
    expect(result.value).toContain('输出已截断');
    expect((result.value ?? '').length).toBeLessThan(51000);
  });
});

class FakeWorker implements SandboxWorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  posted: unknown[] = [];
  terminated = false;
  constructor(private readonly onRun?: (worker: FakeWorker, code: string) => void) {}
  postMessage(message: unknown): void {
    this.posted.push(message);
    const data = message as { type?: string; code?: string };
    if (data?.type === 'run') this.onRun?.(this, String(data.code ?? ''));
  }
  terminate(): void {
    this.terminated = true;
  }
  receive(data: unknown): void {
    this.onmessage?.({ data });
  }
}

describe('executeJavaScriptInSandbox host bridge', () => {
  it('forwards proxy calls, collects mutated note ids and truncates output', async () => {
    const host: JsHostApi = {
      fetch: vi.fn(async () => ({ status: 200, ok: true, headers: {}, body: 'ok' })),
      noteTool: vi.fn(async (name) => {
        if (name === 'replace_in_note') {
          return {
            ok: true,
            mutated: true,
            note_id: 7,
            note_ids: [7, 8],
            content: JSON.stringify({ ok: true, replaced: 1 }),
          };
        }
        return { ok: true, mutated: false, content: JSON.stringify({ ok: true }) };
      }),
    };
    const worker = new FakeWorker((self, code) => {
      expect(code).toContain('replace');
      // Simulate the worker sending a proxy call, then finishing.
      self.receive({ type: 'proxy', id: 1, api: 'notes', method: 'replace_in_note', args: { note_id: 7 } });
    });
    const promise = executeJavaScriptInSandbox('replace', host, {
      timeoutMs: 5000,
      workerFactory: () => worker,
      maxOutputChars: 100,
    });
    await vi.waitFor(() => expect(host.noteTool).toHaveBeenCalledTimes(1));
    expect(worker.posted[1]).toMatchObject({ type: 'proxy-result', id: 1, ok: true, value: { ok: true, replaced: 1 } });
    worker.receive({ type: 'done', ok: true, stdout: 'a'.repeat(200), value: 'b'.repeat(200) });
    const result = await promise;
    expect(result.ok).toBe(true);
    expect(result.mutated).toBe(true);
    expect(result.note_ids).toEqual([7, 8]);
    expect(result.stdout).toContain('输出已截断');
    expect(result.value).toContain('输出已截断');
    expect(worker.terminated).toBe(true);
  });

  it('terminates the worker and reports a timeout when no result arrives', async () => {
    vi.useFakeTimers();
    try {
      const worker = new FakeWorker(() => {
        /* never responds */
      });
      const promise = executeJavaScriptInSandbox('while (true) {}', {
        fetch: vi.fn(),
        noteTool: vi.fn(),
      }, { timeoutMs: 1000, workerFactory: () => worker });
      await vi.advanceTimersByTimeAsync(1000);
      const result = await promise;
      expect(result.ok).toBe(false);
      expect(result.timed_out).toBe(true);
      expect(result.error).toContain('超时');
      expect(worker.terminated).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports unavailable workers and proxy errors clearly', async () => {
    const unavailable = await executeJavaScriptInSandbox('return 1;', { fetch: vi.fn(), noteTool: vi.fn() }, {
      workerFactory: () => {
        throw new Error('当前环境不支持 Web Worker 沙箱');
      },
    });
    expect(unavailable.ok).toBe(false);
    expect(unavailable.error).toContain('Web Worker');

    const host: JsHostApi = {
      fetch: vi.fn(async () => {
        throw new Error('CORS blocked');
      }),
      noteTool: vi.fn(),
    };
    const worker = new FakeWorker((self) => {
      self.receive({ type: 'proxy', id: 1, api: 'fetch', method: 'fetch', args: { url: 'https://x' } });
    });
    const promise = executeJavaScriptInSandbox('fetch', host, { workerFactory: () => worker });
    await vi.waitFor(() => expect(host.fetch).toHaveBeenCalled());
    expect(worker.posted[1]).toMatchObject({ type: 'proxy-result', id: 1, ok: false, error: 'CORS blocked' });
    worker.receive({ type: 'done', ok: false, stdout: '', value: '', error: 'CORS blocked' });
    const result = await promise;
    expect(result.ok).toBe(false);
    expect(result.error).toBe('CORS blocked');
  });

  it('truncates JS output deterministically', () => {
    expect(truncateJsOutput('abc', 10)).toEqual({ text: 'abc', truncated: false });
    const clipped = truncateJsOutput('abcdef', 3);
    expect(clipped.truncated).toBe(true);
    expect(clipped.text.startsWith('abc')).toBe(true);
    expect(clipped.text).toContain('输出已截断');
  });
});
