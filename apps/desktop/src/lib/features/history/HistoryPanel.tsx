import { useCallback, useEffect, useRef, useState } from 'react';
import Glyph from '../../design/Glyph';
import { showToast } from '../../components/toast';
import {
  historyApi as defaultHistoryApi,
  type BlockAttributionDto,
  type HistoryApi,
  type NoteVersionDetailDto,
  type NoteVersionSummaryDto,
} from './historyApi';
import './HistoryPanel.css';

export interface HistoryPanelProps {
  noteUid: string;
  onRolledBack?: () => void;
  api?: HistoryApi;
}

const ROLLBACK_CONFIRM_TEXT =
  '回滚到这一版本？当前内容会自动保留为新版本，之后可以再回滚回来。';

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** Format an ISO timestamp as local `YYYY-MM-DD HH:mm` (no new dependency). */
export function formatHistoryTime(value: string): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Note history panel: version list, read-only preview, rollback and per-block attribution. */
export default function HistoryPanel({
  noteUid,
  onRolledBack,
  api = defaultHistoryApi,
}: HistoryPanelProps) {
  const [versions, setVersions] = useState<NoteVersionSummaryDto[]>([]);
  const [attribution, setAttribution] = useState<BlockAttributionDto[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState('');

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<NoteVersionDetailDto | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [detailNonce, setDetailNonce] = useState(0);

  const [confirming, setConfirming] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [rollbackError, setRollbackError] = useState('');

  const listSeq = useRef(0);
  const detailSeq = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      listSeq.current += 1;
      detailSeq.current += 1;
    };
  }, []);

  const loadList = useCallback(
    async (options: { preferFirst?: boolean } = {}): Promise<void> => {
      const seq = ++listSeq.current;
      setListLoading(true);
      setListError('');
      try {
        const data = await api.listHistory(noteUid);
        if (seq !== listSeq.current) return;
        const nextVersions = data.versions ?? [];
        setVersions(nextVersions);
        setAttribution(data.attribution ?? []);
        setSelectedId((previous) => {
          if (options.preferFirst) return nextVersions[0]?.id ?? null;
          if (previous && nextVersions.some((version) => version.id === previous)) {
            return previous;
          }
          return nextVersions[0]?.id ?? null;
        });
        setDetailNonce((value) => value + 1);
        setConfirming(false);
      } catch (error) {
        if (seq !== listSeq.current) return;
        setListError(errorMessage(error));
      } finally {
        if (seq === listSeq.current) setListLoading(false);
      }
    },
    [api, noteUid],
  );

  // Load the version list + attribution on mount and whenever the note changes.
  useEffect(() => {
    setVersions([]);
    setAttribution([]);
    setSelectedId(null);
    setDetail(null);
    setDetailError('');
    setConfirming(false);
    setRollbackError('');
    void loadList();
  }, [loadList]);

  // Read the selected version's body; stale responses are discarded.
  useEffect(() => {
    if (!selectedId) {
      detailSeq.current += 1;
      setDetail(null);
      setDetailLoading(false);
      setDetailError('');
      return;
    }
    const seq = ++detailSeq.current;
    setDetail(null);
    setDetailLoading(true);
    setDetailError('');
    setConfirming(false);
    void api
      .readVersion(noteUid, selectedId)
      .then((version) => {
        if (seq === detailSeq.current) setDetail(version);
      })
      .catch((error: unknown) => {
        if (seq === detailSeq.current) setDetailError(errorMessage(error));
      })
      .finally(() => {
        if (seq === detailSeq.current) setDetailLoading(false);
      });
  }, [api, noteUid, selectedId, detailNonce]);

  const selectedVersion = versions.find((version) => version.id === selectedId) ?? null;
  const selectedIsCurrent = selectedVersion?.current === true;

  function selectVersion(versionId: string): void {
    if (versionId === selectedId) return;
    setRollbackError('');
    setConfirming(false);
    setSelectedId(versionId);
  }

  async function confirmRollback(): Promise<void> {
    if (!selectedId || rollingBack) return;
    const versionId = selectedId;
    setRollingBack(true);
    setRollbackError('');
    setConfirming(false);
    try {
      await api.rollbackToVersion(noteUid, versionId);
      if (!mounted.current) return;
      showToast('已回滚到所选版本', 'success');
      await loadList({ preferFirst: true });
      if (!mounted.current) return;
      onRolledBack?.();
    } catch (error) {
      if (mounted.current) setRollbackError(`回滚失败：${errorMessage(error)}`);
    } finally {
      if (mounted.current) setRollingBack(false);
    }
  }

  const initialLoading = listLoading && versions.length === 0 && !listError;
  const showEmpty = !listLoading && !listError && versions.length === 0;

  return (
    <section className="history-panel" aria-label="笔记历史">
      <header className="history-header">
        <h3 className="history-title">历史版本</h3>
        <button
          type="button"
          className="history-refresh"
          aria-label="刷新历史版本"
          title="刷新历史版本"
          disabled={listLoading}
          onClick={() => void loadList()}
        >
          <Glyph name="replace" size={14} />
        </button>
      </header>

      {listError && (
        <div className="history-error-block" role="alert">
          <p className="history-error">{listError}</p>
          <button type="button" className="history-button" onClick={() => void loadList()}>
            重试
          </button>
        </div>
      )}

      {initialLoading && (
        <p className="history-muted" role="status">
          正在读取历史版本…
        </p>
      )}

      {showEmpty && <p className="history-empty">这篇笔记还没有历史版本</p>}

      {versions.length > 0 && (
        <section className="history-section" aria-label="版本记录">
          <h3 className="history-section-title">版本记录</h3>
          <ul className="history-version-list" role="listbox" aria-label="历史版本列表">
            {versions.map((version) => {
              const selected = version.id === selectedId;
              return (
                <li key={version.id} role="none">
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className={'history-version-item' + (selected ? ' selected' : '')}
                    data-version-id={version.id}
                    onClick={() => selectVersion(version.id)}
                  >
                    <span className="history-version-top">
                      <time className="history-version-time" dateTime={version.created_at}>
                        {formatHistoryTime(version.created_at)}
                      </time>
                      {version.current && <span className="history-current-badge">当前</span>}
                    </span>
                    <span className="history-version-byline">
                      <span className="history-version-author">{version.author || '未知'}</span>
                      {version.device && (
                        <span className="history-version-device" title={version.device}>
                          {version.device}
                        </span>
                      )}
                    </span>
                    <span className="history-version-preview">{version.preview || '（空）'}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {selectedVersion && (
        <section className="history-section history-preview" aria-label="版本预览">
          <h3 className="history-section-title">版本预览</h3>
          <div className="history-preview-meta">
            <span className="history-preview-author">{selectedVersion.author || '未知'}</span>
            {selectedVersion.device && (
              <span className="history-preview-device" title={selectedVersion.device}>
                {selectedVersion.device}
              </span>
            )}
            <time
              className="history-preview-time"
              dateTime={selectedVersion.created_at}
            >
              {formatHistoryTime(selectedVersion.created_at)}
            </time>
          </div>
          {detailLoading ? (
            <p className="history-muted" role="status">
              正在读取版本内容…
            </p>
          ) : detailError ? (
            <p className="history-error" role="alert">
              {detailError}
            </p>
          ) : (
            <pre className="history-preview-body" aria-label="版本正文">
              {detail?.markdown ?? ''}
            </pre>
          )}
          <div className="history-rollback">
            <button
              type="button"
              className="history-rollback-button"
              disabled={selectedIsCurrent || rollingBack}
              title={selectedIsCurrent ? '这是当前版本' : undefined}
              onClick={() => {
                setRollbackError('');
                setConfirming(true);
              }}
            >
              回滚到此版本
            </button>
            {rollingBack && (
              <span className="history-status" role="status">
                正在回滚…
              </span>
            )}
          </div>
          {confirming && !rollingBack && (
            <div className="history-confirm" role="alertdialog" aria-label="确认回滚">
              <p>{ROLLBACK_CONFIRM_TEXT}</p>
              <div className="history-confirm-actions">
                <button
                  type="button"
                  className="history-button"
                  onClick={() => setConfirming(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="history-button danger"
                  onClick={() => void confirmRollback()}
                >
                  确认回滚
                </button>
              </div>
            </div>
          )}
          {rollbackError && (
            <p className="history-error history-rollback-error" role="alert">
              {rollbackError}
            </p>
          )}
        </section>
      )}

      <section className="history-section history-attribution" aria-label="各段修改者">
        <h3 className="history-section-title">各段修改者</h3>
        {attribution.length === 0 ? (
          <p className="history-empty">暂无修改记录</p>
        ) : (
          <ul className="history-attribution-list">
            {attribution.map((item, index) => (
              <li
                key={item.hash || `${index}-${item.updated_at}`}
                className="history-attribution-row"
                data-hash={item.hash}
              >
                <span className="history-attr-preview" title={item.preview}>
                  {item.preview || '（空段落）'}
                </span>
                <span className="history-attr-meta">
                  <span className="history-attr-author">{item.author || '未知'}</span>
                  {item.device && (
                    <span className="history-attr-device" title={item.device}>
                      {item.device}
                    </span>
                  )}
                  <time className="history-attr-time" dateTime={item.updated_at}>
                    {formatHistoryTime(item.updated_at)}
                  </time>
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </section>
  );
}
