import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DraftSummaryDto } from '../../ipc/bindings';
import ShellOverlays, { type ShellOverlaysProps } from './ShellOverlays';

const cleanupFns: Array<() => void> = [];
afterEach(() => {
  while (cleanupFns.length) cleanupFns.pop()?.();
  document.body.innerHTML = '';
});

const drafts: DraftSummaryDto[] = [
  {
    note_id: 3,
    title: '会议记录',
    saved_at: '2026-12-10T10:00:00.000Z',
    base_mtime: 'v1',
    note_mtime: 'v1',
    newer_than_note: true,
  },
  {
    note_id: 9,
    title: '',
    saved_at: '2026-12-09T10:00:00.000Z',
    base_mtime: null,
    note_mtime: null,
    newer_than_note: true,
  },
];

function baseProps(overrides: Partial<ShellOverlaysProps> = {}): ShellOverlaysProps {
  return {
    notice: null,
    onDismissNotice: vi.fn(),
    transferDialog: null,
    dbPath: '/vault/.znotes/index.db',
    handleImported: vi.fn(async () => {}),
    closeTransferDialog: vi.fn(),
    closeDialog: null,
    abandonDialog: false,
    permanentSaveFailure: false,
    dialogId: 'dialog-title',
    closeActionLabel: vi.fn(() => '按钮'),
    settleCloseChoice: vi.fn(),
    cancelDialog: vi.fn(),
    handleAbandonSave: vi.fn(),
    recoveryDrafts: drafts,
    recoveryOpen: true,
    recoveryBusyId: null,
    recoveryDialogId: 'recovery-title',
    onRestoreRecoveryDraft: vi.fn(),
    onDiscardRecoveryDraft: vi.fn(),
    onDismissRecovery: vi.fn(),
    ...overrides,
  };
}

function mount(overrides: Partial<ShellOverlaysProps> = {}) {
  const props = baseProps(overrides);
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() => root.render(createElement(ShellOverlays, props)));
  cleanupFns.push(() => {
    root.unmount();
    target.remove();
  });
  return { target, props };
}

describe('ShellOverlays crash-draft recovery dialog', () => {
  it('lists pending drafts with their times and a fallback title', () => {
    const { target } = mount();
    const dialog = target.querySelector('[role="alertdialog"]');
    expect(dialog?.getAttribute('aria-labelledby')).toBe('recovery-title');
    expect(target.textContent).toContain('发现未保存的草稿');
    const items = target.querySelectorAll('.draft-recovery-item');
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toContain('会议记录');
    expect(items[0].textContent).toContain('草稿时间：');
    expect(items[1].textContent).toContain('笔记 #9');
    expect(items[1].textContent).toContain('原笔记已不存在，只能丢弃草稿');
  });

  it('restores, discards and dismisses through the supplied callbacks', () => {
    const onRestoreRecoveryDraft = vi.fn();
    const onDiscardRecoveryDraft = vi.fn();
    const onDismissRecovery = vi.fn();
    const { target } = mount({
      onRestoreRecoveryDraft,
      onDiscardRecoveryDraft,
      onDismissRecovery,
    });
    const items = target.querySelectorAll('.draft-recovery-item');
    const restore = items[0].querySelector<HTMLButtonElement>('[data-choice="restore"]')!;
    const discard = items[0].querySelector<HTMLButtonElement>('[data-choice="discard"]')!;
    flushSync(() => restore.click());
    expect(onRestoreRecoveryDraft).toHaveBeenCalledWith(drafts[0]);
    flushSync(() => discard.click());
    expect(onDiscardRecoveryDraft).toHaveBeenCalledWith(drafts[0]);
    const later = target.querySelector<HTMLButtonElement>('[data-choice="later"]')!;
    flushSync(() => later.click());
    expect(onDismissRecovery).toHaveBeenCalledTimes(1);
  });

  it('disables restoring an orphan draft and keeps discard available', () => {
    const onRestoreRecoveryDraft = vi.fn();
    const onDiscardRecoveryDraft = vi.fn();
    const { target } = mount({ onRestoreRecoveryDraft, onDiscardRecoveryDraft });
    const orphan = target.querySelectorAll('.draft-recovery-item')[1];
    const restore = orphan.querySelector<HTMLButtonElement>('[data-choice="restore"]')!;
    const discard = orphan.querySelector<HTMLButtonElement>('[data-choice="discard"]')!;
    expect(restore.disabled).toBe(true);
    expect(discard.disabled).toBe(false);
    flushSync(() => restore.click());
    expect(onRestoreRecoveryDraft).not.toHaveBeenCalled();
    flushSync(() => discard.click());
    expect(onDiscardRecoveryDraft).toHaveBeenCalledWith(drafts[1]);
  });

  it('shows progress and disables actions while a draft is busy', () => {
    const { target } = mount({ recoveryBusyId: 3 });
    const first = target.querySelectorAll('.draft-recovery-item')[0];
    expect(first.textContent).toContain('正在恢复…');
    expect(first.querySelector<HTMLButtonElement>('[data-choice="restore"]')?.disabled).toBe(true);
    expect(first.querySelector<HTMLButtonElement>('[data-choice="discard"]')?.disabled).toBe(true);
    const second = target.querySelectorAll('.draft-recovery-item')[1];
    expect(second.querySelector<HTMLButtonElement>('[data-choice="discard"]')?.disabled).toBe(true);
  });

  it('closes on Escape and stays hidden when closed or empty', () => {
    const onDismissRecovery = vi.fn();
    const { target } = mount({ onDismissRecovery });
    const dialog = target.querySelector<HTMLElement>('.draft-recovery-dialog')!;
    flushSync(() => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onDismissRecovery).toHaveBeenCalledTimes(1);

    const closed = mount({ recoveryOpen: false });
    expect(closed.target.querySelector('.draft-recovery-dialog')).toBeNull();
    const empty = mount({ recoveryDrafts: [] });
    expect(empty.target.querySelector('.draft-recovery-dialog')).toBeNull();
  });

  it('still renders the regular close dialog above the recovery prompt', () => {
    const { target } = mount({
      closeDialog: { reason: 'conflict', resolve: vi.fn() },
    });
    const dialogs = target.querySelectorAll('.close-dialog');
    expect(dialogs).toHaveLength(2);
    expect(dialogs[0].classList.contains('draft-recovery-dialog')).toBe(true);
    expect(dialogs[1].classList.contains('draft-recovery-dialog')).toBe(false);
  });
});
