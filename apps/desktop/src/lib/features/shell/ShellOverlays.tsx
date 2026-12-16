import CreateNote from '../notetypes/CreateNote';
import TransferDialog from '../export/TransferDialog';
import type { TransferKind } from '../export/transfer';
import type { CloseChoice } from './sessionGuards';
import {
  ABANDON_SAVE_ACTIONS,
  ABANDON_SAVE_CONFIRM_PROMPT,
  CLOSE_PAUSED_ACTIONS,
  CLOSE_PAUSED_PROMPT,
  PERMANENT_CLOSE_PROMPT,
} from './sessionGuards';

export interface ShellOverlaysProps {
  notice: string | null;
  onDismissNotice: () => void;
  pendingCreate: { parent: number | null; folder: string } | null;
  createSelectedNote: (title: string) => Promise<void>;
  onCloseCreate: () => void;
  transferDialog: { kind: TransferKind; defaultPath: string } | null;
  dbPath: string | null;
  handleImported: () => Promise<void>;
  closeTransferDialog: () => void;
  closeDialog: { reason: 'conflict' | 'error'; resolve: (choice: CloseChoice) => void } | null;
  abandonDialog: boolean;
  permanentSaveFailure: boolean;
  dialogId: string;
  closeActionLabel: (choice: CloseChoice) => string;
  settleCloseChoice: (choice: CloseChoice) => void;
  cancelDialog: () => void;
  handleAbandonSave: () => void;
}

export default function ShellOverlays({
  notice,
  onDismissNotice,
  pendingCreate,
  createSelectedNote,
  onCloseCreate,
  transferDialog,
  dbPath,
  handleImported,
  closeTransferDialog,
  closeDialog,
  abandonDialog,
  permanentSaveFailure,
  dialogId,
  closeActionLabel,
  settleCloseChoice,
  cancelDialog,
  handleAbandonSave,
}: ShellOverlaysProps) {
  function focusGuard(node: HTMLDivElement | null) {
    node?.focus();
  }

  return (
    <>
      {notice && (
        <div className="shell-notice" role="status" aria-live="polite">
          <span className="shell-notice-text">{notice}</span>
          <button className="shell-notice-dismiss" aria-label="关闭提示" onClick={() => onDismissNotice()}>
            ×
          </button>
        </div>
      )}
      {pendingCreate && (
        <CreateNote
          folder={pendingCreate.folder}
          oncreate={createSelectedNote}
          onclose={() => onCloseCreate()}
        />
      )}
      {transferDialog && (
        <TransferDialog
          {...transferDialog}
          dbPath={dbPath ?? ''}
          onimported={handleImported}
          onclose={closeTransferDialog}
        />
      )}
      {(closeDialog || abandonDialog) && (
        <div className="close-dialog-layer" role="presentation">
          <div className="close-dialog-scrim" aria-hidden="true" />
          <div
            className="close-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby={dialogId}
            tabIndex={-1}
            ref={focusGuard}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                cancelDialog();
              }
            }}
          >
            <h2 className="close-dialog-title" id={dialogId}>
              {closeDialog
                ? closeDialog.reason === 'conflict'
                  ? '笔记内容冲突'
                  : '笔记保存失败'
                : '放弃未保存的更改'}
            </h2>
            <p className="close-dialog-prompt">
              {closeDialog
                ? closeDialog.reason === 'error' && permanentSaveFailure
                  ? PERMANENT_CLOSE_PROMPT
                  : CLOSE_PAUSED_PROMPT
                : ABANDON_SAVE_CONFIRM_PROMPT}
            </p>
            <div className="close-dialog-actions">
              {closeDialog ? (
                CLOSE_PAUSED_ACTIONS.map((action) => (
                  <button
                    key={action.choice}
                    className="close-dialog-button"
                    data-choice={action.choice}
                    onClick={() => settleCloseChoice(action.choice)}
                  >
                    {closeActionLabel(action.choice)}
                  </button>
                ))
              ) : (
                <>
                  <button className="close-dialog-button" data-choice="abandon" onClick={handleAbandonSave}>
                    {ABANDON_SAVE_ACTIONS.abandon}
                  </button>
                  <button className="close-dialog-button" data-choice="cancel" onClick={cancelDialog}>
                    {ABANDON_SAVE_ACTIONS.cancel}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
