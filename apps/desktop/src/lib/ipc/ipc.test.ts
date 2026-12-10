import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { IpcError, createClient, errorCodeMessage, type CommandInvoker } from './client';
import type { AppError, ErrorCode, PingResponse } from './bindings';

const here = dirname(fileURLToPath(import.meta.url));

type Envelope =
  | { status: 'ok'; data: PingResponse }
  | { status: 'error'; error: AppError };

interface RecordedCall {
  name: string | null;
}

/** A command invoker that records calls and replies via `respond`. */
function fakeInvoker(respond: (name: string | null) => Envelope): {
  invoker: CommandInvoker;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const invoker: CommandInvoker = {
    async ping(name) {
      calls.push({ name });
      return respond(name);
    },
  };
  return { invoker, calls };
}

const ALL_CODES: ErrorCode[] = [
  'NOT_FOUND',
  'CONFLICT',
  'IO',
  'INVALID_QUERY',
  'INTERNAL',
  'TOO_LARGE',
];

describe('error code → message mapping', () => {
  it('covers every stable error code with a non-empty message', () => {
    for (const code of ALL_CODES) {
      const message = errorCodeMessage(code);
      expect(typeof message).toBe('string');
      expect(message.length).toBeGreaterThan(0);
    }
  });

  it('maps each code to a distinct message', () => {
    const messages = ALL_CODES.map(errorCodeMessage);
    expect(new Set(messages).size).toBe(ALL_CODES.length);
  });
});

describe('client.ping argument construction', () => {
  it('sends a null name when omitted', async () => {
    const { invoker, calls } = fakeInvoker(() => ({
      status: 'ok',
      data: { message: 'pong: world', count: 1 },
    }));
    const client = createClient(invoker);

    await expect(client.ping()).resolves.toEqual({ message: 'pong: world', count: 1 });
    expect(calls).toEqual([{ name: null }]);
  });

  it('passes a provided name through unchanged', async () => {
    const { invoker, calls } = fakeInvoker(() => ({
      status: 'ok',
      data: { message: 'pong: Ada', count: 2 },
    }));
    const client = createClient(invoker);

    const response = await client.ping('Ada');
    expect(response.message).toBe('pong: Ada');
    expect(response.count).toBe(2);
    expect(calls).toEqual([{ name: 'Ada' }]);
  });
});

describe('client.ping result unwrapping', () => {
  it('unwraps the ok envelope to the data payload', async () => {
    const { invoker } = fakeInvoker(() => ({
      status: 'ok',
      data: { message: 'pong: world', count: 7 },
    }));
    const client = createClient(invoker);

    const response = await client.ping();
    expect(response).toStrictEqual({ message: 'pong: world', count: 7 });
  });

  it('throws IpcError carrying the unified AppError on an error envelope', async () => {
    const { invoker } = fakeInvoker(() => ({
      status: 'error',
      error: { code: 'INVALID_QUERY', message: 'name must not be blank' },
    }));
    const client = createClient(invoker);

    await expect(client.ping('')).rejects.toBeInstanceOf(IpcError);
    await expect(client.ping('')).rejects.toMatchObject({
      name: 'IpcError',
      code: 'INVALID_QUERY',
      message: 'name must not be blank',
      detail: null,
    });
  });

  it('preserves detail when the error carries one', () => {
    const error = new IpcError({ code: 'IO', message: 'disk full', detail: 'C:/notes/x.md' });
    expect(error.code).toBe('IO');
    expect(error.message).toBe('disk full');
    expect(error.detail).toBe('C:/notes/x.md');
  });
});

describe('generated bindings contract', () => {
  const source = readFileSync(resolve(here, 'bindings.ts'), 'utf8');

  it('exports the unified AppError and the stable ErrorCode union', () => {
    expect(source).toContain('export type AppError');
    expect(source).toContain('export type ErrorCode =');
    for (const code of ALL_CODES) {
      expect(source).toContain(`"${code}"`);
    }
  });

  it('exports PingResponse and the ping command', () => {
    expect(source).toContain('export type PingResponse');
    expect(source).toMatch(/ping:\s*\(/);
  });
});
