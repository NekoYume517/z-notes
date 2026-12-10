/**
 * Pure state + key handling for the quick-capture window (N26).
 *
 * Kept free of Svelte and Tauri so the input rules — when a capture can be
 * submitted, which key does what, how the status moves — are unit-tested in
 * Node without a WebView. `CaptureApp.svelte` is a thin binding over this.
 */

/** Lifecycle of one capture attempt. */
export type CaptureStatus = 'idle' | 'saving' | 'saved' | 'error';

/** The capture box's whole input state. */
export interface CaptureState {
  /** Raw text as typed (never trimmed here; `canSubmit` trims). */
  text: string;
  status: CaptureStatus;
  /** Message of the last failed save, or `null`. */
  error: string | null;
}

/** A fresh, empty capture box. */
export function initialCaptureState(): CaptureState {
  return { text: '', status: 'idle', error: null };
}

/**
 * Update the text while typing.
 *
 * Editing clears any previous error and leaves a `saving` status alone (the
 * in-flight save still owns the box); every other status returns to `idle`.
 */
export function setText(state: CaptureState, text: string): CaptureState {
  return {
    text,
    status: state.status === 'saving' ? 'saving' : 'idle',
    error: null,
  };
}

/** Whether the current text can be submitted (non-blank, no save in flight). */
export function canSubmit(state: CaptureState): boolean {
  return state.status !== 'saving' && state.text.trim().length > 0;
}

/** Move to `saving` when a submit is allowed; otherwise a no-op. */
export function beginSave(state: CaptureState): CaptureState {
  if (!canSubmit(state)) return state;
  return { ...state, status: 'saving', error: null };
}

/** The save landed. */
export function saveSucceeded(state: CaptureState): CaptureState {
  return { ...state, status: 'saved', error: null };
}

/** The save failed; keep the text so the user can retry. */
export function saveFailed(state: CaptureState, message: string): CaptureState {
  return { ...state, status: 'error', error: message };
}

/** What a key press means inside the capture box. */
export type CaptureKeyIntent = 'save' | 'cancel' | 'newline' | 'none';

/**
 * Classify a keydown in the capture box.
 *
 * * `Enter` (without Shift) submits and closes;
 * * `Shift+Enter` inserts a newline (multi-line capture);
 * * `Escape` cancels (hides the window);
 * * an IME composition in progress swallows the key so a candidate selected
 *   with Enter is never mistaken for "save".
 */
export function classifyKey(input: {
  key: string;
  shiftKey?: boolean;
  isComposing?: boolean;
}): CaptureKeyIntent {
  if (input.isComposing) return 'none';
  if (input.key === 'Escape') return 'cancel';
  if (input.key === 'Enter') return input.shiftKey ? 'newline' : 'save';
  return 'none';
}