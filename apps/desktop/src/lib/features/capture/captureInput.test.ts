import { describe, expect, it } from 'vitest';

import {
  beginSave,
  canSubmit,
  classifyKey,
  initialCaptureState,
  saveFailed,
  saveSucceeded,
  setText,
} from './captureInput';

describe('capture input state', () => {
  it('starts idle and empty', () => {
    const state = initialCaptureState();
    expect(state).toEqual({ text: '', status: 'idle', error: null });
    expect(canSubmit(state)).toBe(false);
  });

  it('cannot submit blank or whitespace-only text', () => {
    expect(canSubmit(setText(initialCaptureState(), ''))).toBe(false);
    expect(canSubmit(setText(initialCaptureState(), '   \n\t '))).toBe(false);
  });

  it('can submit once there is real text', () => {
    expect(canSubmit(setText(initialCaptureState(), '买牛奶'))).toBe(true);
  });

  it('typing clears a previous error', () => {
    const failed = saveFailed(setText(initialCaptureState(), 'x'), '磁盘已满');
    expect(failed.status).toBe('error');
    expect(failed.error).toBe('磁盘已满');
    const retyped = setText(failed, 'xy');
    expect(retyped.error).toBeNull();
    expect(retyped.status).toBe('idle');
  });

  it('beginSave only advances when a submit is allowed', () => {
    expect(beginSave(initialCaptureState()).status).toBe('idle');
    const saving = beginSave(setText(initialCaptureState(), 'hello'));
    expect(saving.status).toBe('saving');
    expect(canSubmit(saving)).toBe(false);
  });

  it('moves through saving -> saved and keeps the text on failure', () => {
    const saving = beginSave(setText(initialCaptureState(), 'hello'));
    expect(saveSucceeded(saving).status).toBe('saved');

    const failed = saveFailed(saving, 'boom');
    expect(failed.status).toBe('error');
    expect(failed.text).toBe('hello');
    expect(canSubmit(failed)).toBe(true);
  });

  it('leaves a saving status alone while typing continues', () => {
    const saving = beginSave(setText(initialCaptureState(), 'hello'));
    expect(setText(saving, 'hello world').status).toBe('saving');
  });
});

describe('capture key handling', () => {
  it('Enter submits and Shift+Enter inserts a newline', () => {
    expect(classifyKey({ key: 'Enter' })).toBe('save');
    expect(classifyKey({ key: 'Enter', shiftKey: true })).toBe('newline');
  });

  it('Escape cancels', () => {
    expect(classifyKey({ key: 'Escape' })).toBe('cancel');
  });

  it('ordinary keys do nothing and IME composition swallows Enter', () => {
    expect(classifyKey({ key: 'a' })).toBe('none');
    expect(classifyKey({ key: 'Enter', isComposing: true })).toBe('none');
  });
});