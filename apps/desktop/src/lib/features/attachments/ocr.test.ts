// Unit tests for the OCR frontend wrapper (N47): the outcome classifier that
// distinguishes "not enabled", "models not installed" and genuine failures.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppError } from '../../ipc/bindings';

const { ocrAttachmentMock } = vi.hoisted(() => ({ ocrAttachmentMock: vi.fn() }));
vi.mock('../../ipc/bindings', () => ({ commands: { ocrAttachment: ocrAttachmentMock } }));

import {
  describeOcrOutcome,
  isOcrDisabledError,
  isOcrModelMissingError,
  ocrAttachment,
} from './ocr';

function appError(partial: Partial<AppError> = {}): AppError {
  return { code: 'INTERNAL', message: 'boom', detail: null, ...partial } as AppError;
}

beforeEach(() => {
  ocrAttachmentMock.mockReset();
});

describe('ocrAttachment', () => {
  it('reports a successful, indexed pass', async () => {
    ocrAttachmentMock.mockResolvedValue({
      status: 'ok',
      data: { attachment_id: 7, chars: 42, indexed: true, note: null },
    });

    const outcome = await ocrAttachment('/vault/.znotes/index.db', 7);

    expect(outcome).toEqual({
      attachmentId: 7,
      enabled: true,
      indexed: true,
      chars: 42,
      status: 'ok',
      error: null,
      note: null,
    });
    expect(describeOcrOutcome(outcome)).toBe('');
  });

  it('keeps the text and surfaces the note when recognition degraded to embedded text', async () => {
    ocrAttachmentMock.mockResolvedValue({
      status: 'ok',
      data: {
        attachment_id: 9,
        chars: 21,
        indexed: true,
        note: '图片识别失败，已保留文档内文本',
      },
    });

    const outcome = await ocrAttachment('/db', 9);

    expect(outcome.status).toBe('ok');
    expect(outcome.indexed).toBe(true);
    expect(outcome.chars).toBe(21);
    expect(outcome.note).toBe('图片识别失败，已保留文档内文本');
    expect(describeOcrOutcome(outcome)).toBe('图片识别失败，已保留文档内文本');
  });

  it('surfaces the reason when the engine fails with no text to keep', async () => {
    const error = appError({
      message: 'OCR extraction failed: ocr engine error: fake engine failure',
    });
    ocrAttachmentMock.mockResolvedValue({ status: 'error', error });

    const outcome = await ocrAttachment('/db', 10);

    expect(outcome.status).toBe('error');
    expect(outcome.indexed).toBe(false);
    expect(outcome.note).toBeNull();
    expect(outcome.error).toContain('fake engine failure');
    expect(describeOcrOutcome(outcome)).toContain('fake engine failure');
  });

  it('classifies a build without the feature as disabled', async () => {
    ocrAttachmentMock.mockResolvedValue({
      status: 'error',
      error: appError({
        message: 'OCR is not enabled in this build (the `ocr` feature is off)',
      }),
    });

    const outcome = await ocrAttachment('/db', 1);

    expect(outcome.status).toBe('disabled');
    expect(outcome.enabled).toBe(false);
    expect(outcome.indexed).toBe(false);
    expect(describeOcrOutcome(outcome)).toBe('该功能未启用');
    expect(isOcrDisabledError(appError({
      message: 'OCR is not enabled in this build (the `ocr` feature is off)',
    }))).toBe(true);
  });

  it('classifies missing model files as an actionable model_missing state', async () => {
    const error = appError({ message: 'OCR model files are not installed' });
    ocrAttachmentMock.mockResolvedValue({ status: 'error', error });

    const outcome = await ocrAttachment('/db', 2);

    expect(outcome.status).toBe('model_missing');
    expect(outcome.enabled).toBe(true);
    expect(outcome.indexed).toBe(false);
    expect(describeOcrOutcome(outcome)).toBe('OCR 模型未安装');
    expect(isOcrModelMissingError(error)).toBe(true);
    // A missing model is NOT the same as a disabled feature.
    expect(isOcrDisabledError(error)).toBe(false);
  });

  it('falls through to a generic error with the backend detail', async () => {
    const error = appError({ code: 'NOT_FOUND', message: 'attachment not found' });
    ocrAttachmentMock.mockResolvedValue({ status: 'error', error });

    const outcome = await ocrAttachment('/db', 3);

    expect(outcome.status).toBe('error');
    expect(outcome.enabled).toBe(true);
    expect(outcome.error).toBe('attachment not found');
    expect(describeOcrOutcome(outcome)).toBe('attachment not found');
  });

  it('never throws on a transport rejection', async () => {
    ocrAttachmentMock.mockRejectedValue(new Error('ipc down'));

    const outcome = await ocrAttachment('/db', 4);

    expect(outcome.status).toBe('error');
    expect(outcome.indexed).toBe(false);
    expect(outcome.error).toBe('ipc down');
  });
});

describe('error classifiers', () => {
  it('ignore non-internal error codes', () => {
    expect(isOcrDisabledError(appError({ code: 'NOT_FOUND', message: 'not enabled' }))).toBe(false);
    expect(isOcrModelMissingError(appError({ code: 'IO', message: 'model not found' }))).toBe(false);
  });

  it('do not confuse a disabled build with a missing model', () => {
    const disabled = appError({ message: 'OCR is not enabled in this build' });
    expect(isOcrDisabledError(disabled)).toBe(true);
    expect(isOcrModelMissingError(disabled)).toBe(false);
  });
});
