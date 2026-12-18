import TransferDialog from '../export/TransferDialog';
import ImportPickerDialog, { type ImportPickKind } from '../export/ImportPickerDialog';
import type { TransferKind } from '../export/transfer';
import type { DraftSummaryDto } from '../../ipc/bindings';
import {
  draftDisplayTitle,
  draftNoteAvailable,
  draftSavedAtLabel,
} from '../editor/autosave';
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
  /** Short busy label while a menu/palette import or export runs. */
  transferBusy?: string;
  /** Pending in-app folder/files chooser for import. */
  importPicker?: { parentId: number | null; destination: string; resolve: (kind: ImportPickKind | null) => void } | null;
  onImportPick?: (kind: ImportPickKind) => void;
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
  /** Crash snapshots newer than their notes, offered once at startup. */
  recoveryDrafts: DraftSummaryDto[];
  recoveryOpen: boolean;
  recoveryBusyId: number | null;
  recoveryDialogId: string;
  onRestoreRecoveryDraft: (draft: DraftSummaryDto) => void;
  onDiscardRecoveryDraft: (draft: DraftSummaryDto) => void;
  onDismissRecovery: () => void;
}

export default function ShellOverlays({
  notice,
  onDismissNotice,
  transferBusy = '',
  importPicker = null,
  onImportPick,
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
  recoveryDrafts,
  recoveryOpen,
  recoveryBusyId,
  recoveryDialogId,
  onRestoreRecoveryDraft,
  onDiscardRecoveryDraft,
  onDismissRecovery,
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
      {transferBusy && (
        <div className="shell-notice shell-notice-busy" role="status" aria-live="polite">
          <span className="shell-notice-text">{transferBusy}</span>
        </div>
      )}
      {importPicker && (
        <ImportPickerDialog
          destination={importPicker.destination}
          onpick={(kind) => (onImportPick ?? importPicker.resolve)(kind)}
          oncancel={() => importPicker.resolve(null)}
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
      {recoveryOpen && recoveryDrafts.length > 0 && (
        <div className="close-dialog-layer draft-recovery-layer" role="presentation">
          <div className="close-dialog-scrim" aria-hidden="true" />
          <div
            className="close-dialog draft-recovery-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby={recoveryDialogId}
            tabIndex={-1}
            ref={focusGuard}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                onDismissRecovery();
              }
            }}
          >
            <h2 className="close-dialog-title" id={recoveryDialogId}>
              发现未保存的草稿
            </h2>
            <p className="close-dialog-prompt">
              上次退出前有笔记尚未保存。恢复会把草稿载入笔记并自动保存；丢弃会永久删除草稿。
            </p>
            <ul className="draft-recovery-list">
              {recoveryDrafts.map((draft) => {
                const title = draftDisplayTitle(draft);
                const available = draftNoteAvailable(draft);
                const busy = recoveryBusyId === draft.note_id;
                return (
                  <li key={draft.note_id} className="draft-recovery-item">
                    <div className="draft-recovery-info">
                      <strong className="draft-recovery-title" title={title}>
                        {title}
                      </strong>
                      <span className="draft-recovery-time">
                        {available
                          ? `草稿时间：${draftSavedAtLabel(draft.saved_at)}`
                          : '原笔记已不存在，只能丢弃草稿'}
                      </span>
                    </div>
                    <div className="draft-recovery-actions">
                      <button
                        type="button"
                        className="close-dialog-button"
                        data-choice="restore"
                        disabled={busy || !available || recoveryBusyId !== null}
                        title={available ? undefined : '原笔记已不存在，无法恢复'}
                        onClick={() => onRestoreRecoveryDraft(draft)}
                      >
                        {busy ? '正在恢复…' : '恢复草稿'}
                      </button>
                      <button
                        type="button"
                        className="close-dialog-button"
                        data-choice="discard"
                        disabled={busy || recoveryBusyId !== null}
                        onClick={() => onDiscardRecoveryDraft(draft)}
                      >
                        {busy ? '正在处理…' : '丢弃草稿'}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
            <div className="close-dialog-actions draft-recovery-footer">
              <button
                type="button"
                className="close-dialog-button"
                data-choice="later"
                onClick={onDismissRecovery}
              >
                稍后处理
              </button>
            </div>
          </div>
        </div>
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
