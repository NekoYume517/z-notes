// Frontend wrapper for optional attachment OCR (N37, N47).
//
// OCR is a feature-gated backend capability. The `ocr_attachment` command can
// resolve to three distinct failure shapes that the UI must tell apart:
//
// * a build without the `ocr` feature → "not enabled";
// * an `ocr-ocrs` build with no model files → "models not installed";
// * a genuine extraction failure while processing one attachment.
//
// This module hides that wire detail behind a single, never-throwing call that
// classifies the outcome into a `status`, so UI code can always call it and
// render an actionable message.

import { commands } from '../../ipc/bindings';
import type { AppError, OcrResultDto } from '../../ipc/bindings';

/** The classified result of an OCR attempt. */
export type OcrStatus = 'ok' | 'disabled' | 'model_missing' | 'error';

/** Result of attempting to OCR one attachment. */
export interface OcrOutcome {
  /** The attachment that was processed. */
  attachmentId: number;
  /** Whether this build includes the OCR feature at all (`false` when disabled). */
  enabled: boolean;
  /** Whether non-empty text was written to the full-text index. */
  indexed: boolean;
  /** Number of characters extracted (0 when degraded). */
  chars: number;
  /** Classified outcome; drives which message the UI shows. */
  status: OcrStatus;
  /** Human-readable failure reason, or `null` on success. */
  error: string | null;
  /**
   * Optional note on a degraded-but-successful pass (e.g. the pixel engine
   * failed but the document's embedded text was kept), or `null`.
   */
  note: string | null;
}

/**
 * True when an error means the current build simply has no OCR support, as
 * opposed to a real failure while processing the attachment.
 */
export function isOcrDisabledError(error: AppError): boolean {
  if (error.code !== 'INTERNAL') {
    return false;
  }
  return /(not enabled|未启用|feature)/i.test(error.message);
}

/**
 * True when the build has OCR but its neural model files are not installed, so
 * the user can act on it (drop the models in place / set `ZNOTES_OCR_MODELS`).
 */
export function isOcrModelMissingError(error: AppError): boolean {
  if (error.code !== 'INTERNAL') {
    return false;
  }
  if (isOcrDisabledError(error)) {
    return false;
  }
  return /(model|模型)/i.test(error.message) && /(not installed|not found|missing|未安装)/i.test(error.message);
}

function messageOf(cause: unknown): string {
  if (cause instanceof Error) {
    return cause.message;
  }
  return String(cause);
}

/**
 * Extract text from an attachment and index it for full-text search.
 *
 * Never throws: a "not enabled" response degrades to `status: 'disabled'`, a
 * missing-model response to `status: 'model_missing'`, and any other failure to
 * `status: 'error'`, so the caller can continue without special-casing the
 * transport.
 */
export async function ocrAttachment(
  dbPath: string,
  attachmentId: number,
): Promise<OcrOutcome> {
  let envelope: Awaited<ReturnType<typeof commands.ocrAttachment>>;
  try {
    envelope = await commands.ocrAttachment(dbPath, attachmentId);
  } catch (cause) {
    return {
      attachmentId,
      enabled: true,
      indexed: false,
      chars: 0,
      status: 'error',
      error: messageOf(cause),
      note: null,
    };
  }

  if (envelope.status === 'error') {
    const disabled = isOcrDisabledError(envelope.error);
    const modelMissing = isOcrModelMissingError(envelope.error);
    const status: OcrStatus = disabled
      ? 'disabled'
      : modelMissing
        ? 'model_missing'
        : 'error';
    return {
      attachmentId,
      enabled: !disabled,
      indexed: false,
      chars: 0,
      status,
      error: envelope.error.message,
      note: null,
    };
  }

  const result: OcrResultDto = envelope.data;
  return {
    attachmentId,
    enabled: true,
    indexed: result.indexed,
    chars: result.chars,
    status: 'ok',
    error: null,
    note: result.note ?? null,
  };
}

/**
 * A short, actionable, user-facing message for an outcome (empty on success).
 *
 * A degraded-but-successful pass surfaces its `note` (e.g. "图片识别失败，已保留
 * 文档内文本"). The two feature states get a fixed localized prompt; a genuine
 * failure falls back to the backend detail so the user sees what went wrong.
 */
export function describeOcrOutcome(outcome: OcrOutcome): string {
  switch (outcome.status) {
    case 'ok':
      return outcome.note ?? '';
    case 'disabled':
      return '该功能未启用';
    case 'model_missing':
      return 'OCR 模型未安装';
    default:
      return outcome.error ?? 'OCR 提取失败';
  }
}
