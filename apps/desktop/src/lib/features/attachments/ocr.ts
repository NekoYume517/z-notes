// Frontend wrapper for optional attachment OCR.
//
// OCR is a feature-gated backend capability: in a build without the `ocr`
// feature the `ocr_attachment` command resolves to a stable "not enabled"
// error. This module hides that wire detail behind a single, never-throwing
// call that degrades to `enabled: false` (or `indexed: false` on a genuine
// extraction failure), so UI code can always call it and render accordingly.

import { commands } from '../../ipc/bindings';
import type { AppError, OcrResultDto } from '../../ipc/bindings';

/** Result of attempting to OCR one attachment. */
export interface OcrOutcome {
  /** The attachment that was processed. */
  attachmentId: number;
  /** Whether this build includes the OCR feature at all. */
  enabled: boolean;
  /** Whether non-empty text was written to the full-text index. */
  indexed: boolean;
  /** Number of characters extracted (0 when degraded). */
  chars: number;
  /** Human-readable failure reason, or `null` on success. */
  error: string | null;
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

function messageOf(cause: unknown): string {
  if (cause instanceof Error) {
    return cause.message;
  }
  return String(cause);
}

/**
 * Extract text from an attachment and index it for full-text search.
 *
 * Never throws: a "not enabled" response degrades to `{ enabled: false }` and
 * any other failure degrades to `{ enabled: true, indexed: false, error }` so
 * the caller can continue without special-casing the transport.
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
      enabled: false,
      indexed: false,
      chars: 0,
      error: messageOf(cause),
    };
  }

  if (envelope.status === 'error') {
    const disabled = isOcrDisabledError(envelope.error);
    return {
      attachmentId,
      enabled: !disabled,
      indexed: false,
      chars: 0,
      error: envelope.error.message,
    };
  }

  const result: OcrResultDto = envelope.data;
  return {
    attachmentId,
    enabled: true,
    indexed: result.indexed,
    chars: result.chars,
    error: null,
  };
}
