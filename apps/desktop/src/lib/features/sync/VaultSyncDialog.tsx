/**
 * First-login / manual whole-vault sync dialog.
 *
 * Shown over the settings page when the account has not completed a first sync
 * on this machine (or when the user reopens "同步设置…"). It shows the server
 * vault and the client (this computer) vault as two stacked, collapsible
 * directory trees (DialogTree style), offers three explicit actions in one row
 * — merge both sides, overwrite this client with the server, or overwrite the
 * server with the client — and, when "合并两边" is selected, smoothly folds
 * the two source trees into one merged tree titled「服务器 / 客户端」with
 * per-row source badges. Two sub-options narrow the merge to one side only
 * (只保留服务器 / 只保留客户端). Shared by the desktop and browser builds.
 *
 * The dialog renders through a portal into `document.body` so the broad
 * `.settings-page label/input` rules cannot override its option layout.
 */

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  VaultMergePreviewDto,
  VaultSyncChangeDto,
  VaultSyncStateDto,
  VaultTreeDto,
  VaultTreeItemDto,
} from '../../ipc/bindings';
import { vaultSyncApi, describeVaultSyncError, type VaultSyncApi } from './vaultSync';
import {
  filterChangesByRemoved,
  filterTreeByRemoved,
  defaultCollapsedFolders,
  formatSyncedAt,
  formatVaultCounts,
  formatVaultTime,
  removedUidsForStrategy,
  vaultChangeBadge,
  vaultChangeSummary,
  vaultSyncResultToast,
  visibleTreeRows,
  VAULT_MERGE_STRATEGY_LABELS,
  type VaultChangeBadge,
  type VaultMergeStrategy,
} from './vaultSyncModel';
import './VaultSyncDialog.css';

type SyncChoice = 'pull' | 'upload' | 'merge';

interface Props {
  /** Server address of the signed-in account. */
  serverUrl: string;
  /** Status snapshot that opened the dialog (provides the two trees + counts). */
  status: VaultSyncStateDto;
  /** Injectable backend for tests. */
  api?: VaultSyncApi;
  /** Called after a successful action (toast text is provided). */
  ondone?: (toast: string) => void;
  /** Called when the user cancels or closes; `completed` is true after a sync. */
  onclose?: (completed: boolean) => void;
}

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
const MOTION_EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';
const MERGE_ANIM_MS = 220;
const FILTER_ANIM_MS = 180;

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.(REDUCED_MOTION_QUERY).matches;
}

/** Chevron used for folder expanders (DialogTree style). */
function Chevron({ expanded }: { expanded: boolean }) {
  return (
    <svg className={'vsd-chevron' + (expanded ? ' open' : '')} width="14" height="14" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

/** Folder / note glyph matching the explorer's iconography. */
function KindIcon({ kind }: { kind: string }) {
  return kind === 'folder' ? (
    <svg className="vsd-kind vsd-kind-folder" width="15" height="15" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
    </svg>
  ) : (
    <svg className="vsd-kind vsd-kind-note" width="15" height="15" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" />
      <path d="M14 3v5h5" />
    </svg>
  );
}

interface TreeListProps {
  /** Accessible label for the tree list. */
  ariaLabel: string;
  tree: VaultTreeDto;
  emptyText: string;
  /** When true, rows carry source badges from the merge preview. */
  merged?: boolean;
  changesByUid?: Map<string, VaultSyncChangeDto>;
}

/**
 * Collapsible directory tree (DialogTree style): scrollable list with
 * `max-height`, 32px rows, chevron expanders, folder/note icons and per-level
 * indent. Starts with the first two levels expanded.
 */
function TreeList({ ariaLabel, tree, emptyText, merged = false, changesByUid }: TreeListProps) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => defaultCollapsedFolders(tree, 2));
  const rows = visibleTreeRows(tree, collapsed);
  const toggle = (uid: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(uid)) next.delete(uid);
      else next.add(uid);
      return next;
    });
  };
  if (rows.length === 0) return <p className="vsd-empty">{emptyText}</p>;
  return (
    <ul className={merged ? 'vsd-tree vsd-tree-merged' : 'vsd-tree'} role="tree" aria-label={ariaLabel}>
      {rows.map((row) => {
        const change = changesByUid?.get(row.item.uid);
        const badge: VaultChangeBadge | null = merged
          ? vaultChangeBadge(change ?? { kind: 'unchanged', source: 'both' })
          : null;
        return (
          <li
            key={row.item.uid}
            className={'vsd-row vsd-row-' + row.item.kind}
            role="treeitem"
            aria-level={row.depth + 1}
            aria-expanded={row.hasChildren ? row.expanded : undefined}
            data-uid={row.item.uid}
            data-title={row.item.title || '未命名'}
            data-kind={row.item.kind}
            data-depth={row.depth}
            data-badge={badge?.label ?? ''}
            data-tone={badge?.tone ?? ''}
            style={{ paddingLeft: 6 + row.depth * 16 }}
          >
            {row.hasChildren ? (
              <button
                type="button"
                className="vsd-expander"
                aria-label={(row.expanded ? '收起' : '展开') + '「' + (row.item.title || '未命名') + '」'}
                aria-expanded={row.expanded}
                onClick={() => toggle(row.item.uid)}
              >
                <Chevron expanded={row.expanded} />
              </button>
            ) : (
              <span className="vsd-expander-spacer" aria-hidden="true" />
            )}
            <KindIcon kind={row.item.kind} />
            <span className="vsd-row-title">{row.item.title || '未命名'}</span>
            {badge && (
              <span
                className={'vsd-badge vsd-badge-' + badge.tone}
                data-kind={badge.kind}
                data-tone={badge.tone}
              >
                {badge.label}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** One titled tree card (server / client) used while the two trees are split. */
function PaneCard({
  title,
  tree,
  emptyText,
}: {
  title: string;
  tree: VaultTreeDto;
  emptyText: string;
}) {
  return (
    <section className="vsd-pane" aria-label={title}>
      <header className="vsd-pane-head">
        <h3>{title}</h3>
        <span className="vsd-pane-counts" data-testid={`vsd-counts-${title}`}>
          {formatVaultCounts(tree.counts)}
        </span>
      </header>
      <TreeList ariaLabel={title + '目录'} tree={tree} emptyText={emptyText} />
    </section>
  );
}

/** One measured tree row, kept for the merge / filter FLIP animations. */
interface RowSnapshot {
  uid: string;
  title: string;
  kind: string;
  depth: number;
  badge: string;
  tone: string;
  rect: { x: number; y: number; w: number; h: number };
}

function attributeSafe(uid: string): string {
  return uid.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export default function VaultSyncDialog({ serverUrl, status, api = vaultSyncApi, ondone, onclose }: Props) {
  const titleId = useId();
  const descId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [choice, setChoice] = useState<SyncChoice>('merge');
  const [strategy, setStrategy] = useState<VaultMergeStrategy>('all');
  const [preview, setPreview] = useState<VaultMergePreviewDto | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [previewLoading, setPreviewLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [ghosts, setGhosts] = useState<RowSnapshot[]>([]);
  const previewRequest = useRef(0);
  const settled = useRef(false);

  const localTree = status.local_tree ?? { items: [], counts: status.local_counts, latest_updated_at: null };
  const cloudTree = status.cloud_tree ?? { items: [], counts: status.cloud_counts, latest_updated_at: null };
  const cloudExists = status.cloud_exists && (status.cloud_counts.folders + status.cloud_counts.notes) > 0;

  const loadPreview = useCallback(async () => {
    const request = ++previewRequest.current;
    setPreviewLoading(true);
    setPreviewError('');
    try {
      const result = await api.mergePreview(serverUrl);
      if (request !== previewRequest.current) return;
      setPreview(result);
    } catch (reason) {
      if (request !== previewRequest.current) return;
      setPreview(null);
      setPreviewError(describeVaultSyncError(reason));
    } finally {
      if (request === previewRequest.current) setPreviewLoading(false);
    }
  }, [api, serverUrl]);

  useEffect(() => {
    void loadPreview();
    return () => { previewRequest.current++; };
  }, [loadPreview]);

  // Initial focus lands on the safe "取消" button; Esc cancels unless busy.
  // The busy flag is read through a ref so the listener and the focus handover
  // stay stable across state changes (they only run on mount / unmount).
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const finishRef = useRef(finish);
  finishRef.current = finish;
  useEffect(() => {
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || busyRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      finishRef.current(false);
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      const previous = previousFocus.current;
      if (previous && previous.isConnected) previous.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function finish(completed: boolean) {
    if (settled.current) return;
    settled.current = true;
    onclose?.(completed);
  }

  /** The merged tree is shown only when "合并两边" is active and the preview loaded. */
  const mergedView = choice === 'merge' && !!preview && !previewLoading && !previewError;
  const treeMode: 'split' | 'merged' = mergedView ? 'merged' : 'split';

  const removed = useMemo(
    () => (preview ? removedUidsForStrategy(preview.merged, preview.changes, strategy) : new Set<string>()),
    [preview, strategy],
  );
  const mergedTree = useMemo(
    () => (preview ? filterTreeByRemoved(preview.merged, removed) : null),
    [preview, removed],
  );
  const mergedChanges = useMemo(
    () => (preview ? filterChangesByRemoved(preview.changes, removed) : []),
    [preview, removed],
  );
  const mergedChangesByUid = useMemo(() => {
    const map = new Map<string, VaultSyncChangeDto>();
    for (const change of mergedChanges) map.set(change.uid, change);
    return map;
  }, [mergedChanges]);
  const summary = useMemo(() => vaultChangeSummary(mergedChanges), [mergedChanges]);

  /* ---------------------------------------------------------------------- */
  /* Smooth cross-merge / filter animation (FLIP via Web Animations API)    */
  /* ---------------------------------------------------------------------- */

  const treeAreaRef = useRef<HTMLDivElement | null>(null);
  const lastRowsRef = useRef<Map<string, RowSnapshot>>(new Map());
  const lastModeRef = useRef<'split' | 'merged' | null>(null);
  const ghostTimers = useRef<number[]>([]);

  useEffect(() => () => {
    for (const timer of ghostTimers.current) window.clearTimeout(timer);
    ghostTimers.current = [];
  }, []);

  useLayoutEffect(() => {
    const area = treeAreaRef.current;
    const mode = mergedView ? 'merged' : 'split';
    const rows = new Map<string, RowSnapshot>();
    if (area) {
      for (const el of Array.from(area.querySelectorAll<HTMLElement>('.vsd-row[data-uid]'))) {
        const uid = el.dataset.uid ?? '';
        if (!uid || rows.has(uid)) continue;
        const rect = el.getBoundingClientRect();
        rows.set(uid, {
          uid,
          title: el.dataset.title ?? '',
          kind: el.dataset.kind ?? 'note',
          depth: Number(el.dataset.depth ?? 0),
          badge: el.dataset.badge ?? '',
          tone: el.dataset.tone ?? '',
          rect: { x: rect.left, y: rect.top, w: rect.width, h: rect.height },
        });
      }
    }
    const prevRows = lastRowsRef.current;
    const prevMode = lastModeRef.current;
    const canAnimate =
      !!area &&
      !prefersReducedMotion() &&
      typeof HTMLElement !== 'undefined' &&
      typeof HTMLElement.prototype.animate === 'function';
    if (canAnimate && prevMode !== null && area) {
      const modeChanged = prevMode !== mode;
      const listChanged =
        rows.size !== prevRows.size || Array.from(rows.keys()).some((uid) => !prevRows.has(uid));
      if (modeChanged || listChanged) {
        for (const [uid, meta] of rows) {
          if (meta.rect.w <= 0) continue;
          const el = area.querySelector<HTMLElement>('.vsd-row[data-uid="' + attributeSafe(uid) + '"]');
          if (!el) continue;
          const prev = prevRows.get(uid);
          if (prev && prev.rect.w > 0) {
            const dx = prev.rect.x - meta.rect.x;
            const dy = prev.rect.y - meta.rect.y;
            if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
              // A row that moved between the split trees and the merged tree
              // slides from its old position into the merged list.
              el.animate(
                [
                  { transform: `translate(${dx}px, ${dy}px)`, opacity: 0.3 },
                  { transform: 'translate(0px, 0px)', opacity: 1 },
                ],
                { duration: MERGE_ANIM_MS, easing: MOTION_EASE },
              );
            } else if (modeChanged || listChanged) {
              el.animate([{ opacity: 0.25 }, { opacity: 1 }], { duration: FILTER_ANIM_MS, easing: MOTION_EASE });
            }
          } else {
            // New row (merged-only item, or restored by a strategy change).
            el.animate(
              [
                { opacity: 0, transform: 'translateY(6px)' },
                { opacity: 1, transform: 'translateY(0px)' },
              ],
              { duration: FILTER_ANIM_MS, easing: MOTION_EASE },
            );
          }
        }
        if (mode === 'merged' && prevMode === 'merged' && listChanged) {
          // Rows removed by a "只保留服务器 / 只保留客户端" filter fade out in
          // place as short-lived ghosts (skipped without layout / reduced motion).
          const gone = Array.from(prevRows.values()).filter((row) => !rows.has(row.uid) && row.rect.w > 0);
          if (gone.length > 0) {
            setGhosts(gone);
            const timer = window.setTimeout(() => setGhosts([]), FILTER_ANIM_MS + 40);
            ghostTimers.current.push(timer);
          }
        }
      }
    }
    lastRowsRef.current = rows;
    lastModeRef.current = mode;
  });

  async function runSync() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (choice === 'pull') {
        const result = await api.pull(serverUrl);
        settleDone(vaultSyncResultToast(result));
        return;
      }
      if (choice === 'upload') {
        const result = await api.upload(serverUrl);
        settleDone(vaultSyncResultToast(result));
        return;
      }
      // Merge both sides. When the user kept one side's exclusive items, the
      // whole narrowed merge (merge preview → filter → replace cloud → apply
      // locally) runs atomically in the backend with the live channel paused,
      // so no realtime `save`/remote-update can put the dropped items back.
      const result = strategy !== 'all'
        ? await api.mergeKeep(serverUrl, strategy)
        : await api.mergeApply(serverUrl);
      settleDone(vaultSyncResultToast(result, strategy));
    } catch (reason) {
      setError(describeVaultSyncError(reason));
      setBusy(false);
    }
  }

  function settleDone(toast: string) {
    settled.current = true;
    ondone?.(toast);
    onclose?.(true);
  }

  const options: Array<{
    value: SyncChoice;
    title: string;
    detail: string;
    tone: string;
  }> = [
    {
      value: 'merge',
      title: '合并两边',
      detail: '保留两边的内容，同一篇笔记取较新的一版。',
      tone: 'recommended',
    },
    {
      value: 'pull',
      title: '用服务器覆盖客户端',
      detail: '客户端会被服务器上的内容替换，客户端独有的修改会丢失。',
      tone: 'danger',
    },
    {
      value: 'upload',
      title: '用客户端覆盖服务器',
      detail: '服务器上现有的内容会被客户端替换。',
      tone: 'danger',
    },
  ];

  const strategyOptions: VaultMergeStrategy[] = ['all', 'server', 'client'];

  const content = (
    <div className="vsd-backdrop" role="presentation">
      <div
        className="vsd-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        ref={dialogRef}
        data-tree-mode={treeMode}
        data-strategy={strategy}
      >
        <header className="vsd-head">
          <h2 id={titleId}>这台电脑和服务器上都有笔记</h2>
          <button
            type="button"
            className="vsd-close"
            aria-label="关闭"
            disabled={busy}
            onClick={() => finish(false)}
          >
            ×
          </button>
        </header>
        <div className="vsd-body">
          <p className="vsd-desc" id={descId}>
            选择要怎样把「{status.email || '你的账号'}」的笔记在服务器和客户端之间同步。
            {status.last_synced_at && (
              <>上次同步：{formatSyncedAt(status.last_synced_at) ?? '未知时间'}。</>
            )}
          </p>

          <div className="vsd-options" role="radiogroup" aria-label="选择同步方式">
            <span className="vsd-options-title">选择同步方式</span>
            {options.map((option) => (
              <label
                key={option.value}
                className={
                  'vsd-option vsd-option-' + option.tone +
                  (choice === option.value ? ' selected' : '')
                }
                data-choice={option.value}
              >
                <input
                  type="radio"
                  name="vault-sync-choice"
                  value={option.value}
                  checked={choice === option.value}
                  onChange={() => setChoice(option.value)}
                />
                <span className="vsd-option-body">
                  <span className="vsd-option-title">
                    {option.title}
                    {option.value === 'merge' && <span className="vsd-recommended">推荐</span>}
                  </span>
                  <span className="vsd-option-detail">{option.detail}</span>
                </span>
              </label>
            ))}
          </div>

          {choice === 'merge' && mergedView && (
            <div className="vsd-strategy" role="group" aria-label="合并方式">
              {strategyOptions.map((option) => (
                <button
                  key={option}
                  type="button"
                  className={'vsd-strategy-option' + (strategy === option ? ' active' : '')}
                  data-strategy={option}
                  aria-pressed={strategy === option}
                  disabled={busy}
                  onClick={() => setStrategy(option)}
                >
                  {option === 'all' ? '全部保留' : VAULT_MERGE_STRATEGY_LABELS[option]}
                </button>
              ))}
            </div>
          )}

          <div className="vsd-tree-area" ref={treeAreaRef} data-tree-mode={treeMode}>
            {mergedView && preview && mergedTree ? (
              <div className="vsd-preview" data-testid="vsd-preview">
                <section className="vsd-merged" aria-label="合并后的结果">
                  <header className="vsd-merged-head">
                    <h3>服务器 / 客户端</h3>
                    {strategy !== 'all' && (
                      <span className="vsd-strategy-badge" data-testid="vsd-strategy-badge">
                        {VAULT_MERGE_STRATEGY_LABELS[strategy]}
                      </span>
                    )}
                    <span className="vsd-merged-counts" data-testid="vsd-merged-counts">
                      合并后：{formatVaultCounts(mergedTree.counts)}
                    </span>
                  </header>
                  <p className="vsd-merged-summary" data-testid="vsd-merged-summary">
                    新增或仅一侧有 {summary.added} 项 · 更新 {summary.updated} 项 · 未变 {summary.unchanged} 项
                  </p>
                  <TreeList
                    ariaLabel="合并后的目录"
                    tree={mergedTree}
                    emptyText="两边都没有可显示的笔记。"
                    merged
                    changesByUid={mergedChangesByUid}
                  />
                </section>
              </div>
            ) : (
              <>
                <div className="vsd-columns">
                  <PaneCard
                    title="服务器"
                    tree={cloudTree}
                    emptyText={cloudExists ? '服务器上没有笔记。' : '服务器上还没有这个账号的笔记。'}
                  />
                  <PaneCard title="客户端" tree={localTree} emptyText="客户端上还没有笔记。" />
                </div>
                {cloudTree.latest_updated_at && (
                  <p className="vsd-cloud-time">
                    服务器最近更新：{formatVaultTime(cloudTree.latest_updated_at) ?? '未知时间'}
                  </p>
                )}
                {choice === 'merge' && (
                  <div className="vsd-preview" data-testid="vsd-preview">
                    {previewLoading && <p className="vsd-preview-status">正在生成合并预览…</p>}
                    {previewError && (
                      <div className="vsd-preview-error" role="alert">
                        <span>无法生成合并预览：{previewError}</span>
                        <button
                          type="button"
                          disabled={previewLoading || busy}
                          onClick={() => void loadPreview()}
                        >
                          重试
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>

          {error && (
            <p className="vsd-error" role="alert">
              同步没有完成：{error}。你可以检查网络后重试，或先取消稍后在设置里再试。
            </p>
          )}
        </div>

        <footer className="vsd-foot">
          <div className="vsd-actions">
            <button type="button" className="vsd-cancel" ref={cancelRef} disabled={busy} onClick={() => finish(false)}>
              取消
            </button>
            <button
              type="button"
              className="vsd-go"
              data-testid="vsd-start"
              disabled={busy || (choice === 'merge' && (previewLoading || !!previewError || !preview))}
              onClick={() => void runSync()}
            >
              {busy ? '正在同步…' : '开始同步'}
            </button>
          </div>
          <p className="vsd-note">取消不会改动任何一边的笔记，登录状态保持不变；之后可以在「设置 → 账号与同步」里重新同步。</p>
        </footer>
      </div>
    </div>
  );

  // Render into `document.body` so the dialog escapes the `.settings-page`
  // scope: its broad `label`/`input` rules (`label { display: grid }`,
  // `input { width: 100% }`) otherwise overrode the option radio layout.
  // Falls back to inline rendering when no DOM body exists (SSR/tests).
  const portalTarget = typeof document !== 'undefined' ? document.body : null;
  const ghostLayer =
    portalTarget && ghosts.length > 0
      ? createPortal(
          <div className="vsd-ghost-layer" aria-hidden="true">
            {ghosts.map((ghost) => (
              <div
                key={ghost.uid}
                className="vsd-ghost-row"
                style={{
                  left: ghost.rect.x,
                  top: ghost.rect.y,
                  width: ghost.rect.w,
                  height: ghost.rect.h,
                }}
              >
                <KindIcon kind={ghost.kind} />
                <span className="vsd-row-title">{ghost.title || '未命名'}</span>
                {ghost.badge && (
                  <span className={'vsd-badge vsd-badge-' + ghost.tone}>{ghost.badge}</span>
                )}
              </div>
            ))}
          </div>,
          portalTarget,
        )
      : null;

  return portalTarget ? (
    <>
      {createPortal(content, portalTarget)}
      {ghostLayer}
    </>
  ) : (
    <>
      {content}
      {ghostLayer}
    </>
  );
}

// Kept for type-only consumers of the row model (preview building).
export type { VaultTreeItemDto };
