import { useEffect, useRef, useState } from 'react';
import Dialog from './Dialog';
import ConfirmPopover from './ConfirmPopover';
import { createPromptRequest, type PromptDialogConfig, type PromptDialogRequest } from './promptDialog';
import { buildConfirmConfig, isConfirmed } from '../features/explorer/confirm';

/** Options for the cursor-anchored confirmation popover (delete confirmations). */
export interface ConfirmAtOptions {
  x: number;
  y: number;
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Defaults to true (delete / purge confirmations); pass false for ordinary confirmations. */
  danger?: boolean;
}

interface AnchorConfirmRequest {
  id: number;
  heading: string;
  detail?: string;
  x: number;
  y: number;
  confirmLabel: string;
  cancelLabel: string;
  danger: boolean;
  resolve: (confirmed: boolean) => void;
}

export function usePrompt() {
  const [request, setRequest] = useState<PromptDialogRequest | null>(null);
  const pending = useRef<PromptDialogRequest | null>(null);
  const [anchorRequest, setAnchorRequest] = useState<AnchorConfirmRequest | null>(null);
  const anchorPending = useRef<AnchorConfirmRequest | null>(null);
  const anchorId = useRef(0);

  useEffect(() => () => {
    pending.current?.resolve(null);
    pending.current = null;
    anchorPending.current?.resolve(false);
    anchorPending.current = null;
  }, []);

  function askPrompt(config: PromptDialogConfig) {
    return new Promise<string | null>(resolve => {
      pending.current?.resolve(null);
      pending.current = createPromptRequest(config, resolve);
      setRequest(pending.current);
    });
  }

  /**
   * Cursor-anchored confirmation popover used for delete actions: the context
   * menu closes first, then a small surface opens next to (x, y) instead of a
   * centred modal. Resolves true only when 确认 is pressed.
   */
  function askConfirmAt(heading: string, options: ConfirmAtOptions): Promise<boolean> {
    return new Promise<boolean>(resolve => {
      anchorPending.current?.resolve(false);
      anchorId.current += 1;
      const next: AnchorConfirmRequest = {
        id: anchorId.current,
        heading,
        detail: options.detail,
        x: options.x,
        y: options.y,
        confirmLabel: options.confirmLabel ?? '确认',
        cancelLabel: options.cancelLabel ?? '取消',
        danger: options.danger ?? true,
        resolve,
      };
      anchorPending.current = next;
      setAnchorRequest(next);
    });
  }

  async function askConfirm(message: string, confirmLabel: string) {
    // Every confirmation asked through this helper guards a destructive action
    // (delete / purge), so its confirm button reads as danger.
    return isConfirmed(await askPrompt(buildConfirmConfig(message, confirmLabel, '取消', true)));
  }

  function settlePrompt(value: string | null) {
    pending.current = null;
    setRequest(null);
    request?.resolve(value);
  }

  function settleAnchor(confirmed: boolean) {
    const current = anchorPending.current;
    anchorPending.current = null;
    setAnchorRequest(null);
    current?.resolve(confirmed);
  }

  const dialog = (
    <>
      {request && <Dialog config={request.config} onconfirm={settlePrompt} oncancel={() => settlePrompt(null)} />}
      {anchorRequest && (
        <ConfirmPopover
          key={anchorRequest.id}
          x={anchorRequest.x}
          y={anchorRequest.y}
          heading={anchorRequest.heading}
          detail={anchorRequest.detail}
          confirmLabel={anchorRequest.confirmLabel}
          cancelLabel={anchorRequest.cancelLabel}
          danger={anchorRequest.danger}
          onconfirm={() => settleAnchor(true)}
          oncancel={() => settleAnchor(false)}
        />
      )}
    </>
  );
  return { askPrompt, askConfirm, askConfirmAt, dialog };
}
