// In-app confirmation prompts (N22).
//
// Batch delete / move must not use the native `window.confirm` (N62 removed the
// native dialogs). `Dialog.svelte` only knows text / select / swatch prompts,
// with no bare yes/no control, so a confirmation is expressed as a one-option
// select: pressing the primary button submits the confirm value, pressing the
// cancel button (or Escape / backdrop) yields `null`. This module builds that
// config and reads the answer, keeping the component code free of magic strings.

import type { PromptDialogConfig } from '../../components/promptDialog';

/** The single selectable value that means "confirmed". */
export const CONFIRM_VALUE = 'confirm';

/**
 * A confirmation prompt config. The title is the question itself (the dialog
 * uses it as its accessible name); the confirm button carries the action verb.
 */
export function buildConfirmConfig(
  title: string,
  confirmLabel: string,
  cancelLabel = '取消',
  danger = false,
): PromptDialogConfig {
  return {
    title,
    confirmLabel,
    cancelLabel,
    danger,
    options: [{ value: CONFIRM_VALUE, label: confirmLabel }],
  };
}

/** Whether the value settled by a confirmation dialog means "confirmed". */
export function isConfirmed(value: string | null): boolean {
  return value === CONFIRM_VALUE;
}
