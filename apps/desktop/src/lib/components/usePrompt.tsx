import { useEffect, useRef, useState } from 'react';
import Dialog from './Dialog';
import { createPromptRequest, type PromptDialogConfig, type PromptDialogRequest } from './promptDialog';
import { buildConfirmConfig, isConfirmed } from '../features/explorer/confirm';

export function usePrompt() {
  const [request, setRequest] = useState<PromptDialogRequest | null>(null);
  const pending = useRef<PromptDialogRequest | null>(null);

  useEffect(() => () => {
    pending.current?.resolve(null);
    pending.current = null;
  }, []);

  function askPrompt(config: PromptDialogConfig) {
    return new Promise<string | null>(resolve => {
      pending.current?.resolve(null);
      pending.current = createPromptRequest(config, resolve);
      setRequest(pending.current);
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

  const dialog = request && <Dialog config={request.config} onconfirm={settlePrompt} oncancel={() => settlePrompt(null)} />;
  return { askPrompt, askConfirm, dialog };
}
