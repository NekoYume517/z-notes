import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import Glyph from '../../design/Glyph';
import type { SearchHitDto, SearchTargetDto, TreeEntryDto } from '../../ipc/bindings';
import { createSearchApi, type SearchApi } from './searchApi';
import { SearchRunner, SEARCH_DEBOUNCE_MS } from './searchController';
import {
  ALL_SEARCH_FIELDS,
  DEFAULT_SEARCH_SORT,
  directoryPath,
  EMPTY_RESULT_HINT,
  displaySnippetHtml,
  hitTargets,
  matchKindLabel,
  SEARCH_FIELD_OPTIONS,
  SEARCH_SORT_OPTIONS,
  SYNTAX_HELP,
  type SearchFieldOptionValue,
  type SearchSortOptionValue,
} from './searchLogic';
import '../palette/CommandPalette.css';
import './SearchPanel.css';

interface Props {
  dbPath: string;
  tree: TreeEntryDto[];
  /**
   * Open a result. `target` is the specific matched target inside the note
   * (a body hit can carry several); `targetIndex` is its position within
   * `hit.targets` so sibling targets can resolve to distinct scroll spots.
   */
  onopen: (hit: SearchHitDto, target?: SearchTargetDto, targetIndex?: number) => void;
  onclose: () => void;
  /** Rendered inside the persistent Search workspace tab instead of a modal. */
  embedded?: boolean;
  /** Whether the Search tab is currently showing; focuses the input on entry. */
  active?: boolean;
  /** Injectable search API (tests); defaults to the Tauri-backed one. */
  api?: SearchApi;
  /** Debounce override (tests); defaults to {@link SEARCH_DEBOUNCE_MS}. */
  debounceMs?: number;
}

/**
 * One keyboard-selectable row of the result list: the note header or one of
 * its matched targets. `targetIndex` is null only for a single-target note
 * header (which shows its snippet inline); multi-target note headers open the
 * first target.
 */
interface FlatOption {
  key: string;
  hitIndex: number;
  targetIndex: number | null;
}

export default function SearchPanel({
  dbPath,
  tree,
  onopen,
  onclose,
  embedded = false,
  active = true,
  api,
  debounceMs,
}: Props) {
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHitDto[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  /** Hit indexes whose multi-target tree is collapsed (expanded by default). */
  const [collapsed, setCollapsed] = useState<Set<number>>(() => new Set());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  /** Result ordering (`relevance` by default). */
  const [sort, setSort] = useState<SearchSortOptionValue>(DEFAULT_SEARCH_SORT);
  /** Match-mode chips (multi-select); every field is selected by default. */
  const [fields, setFields] = useState<SearchFieldOptionValue[]>(() => [...ALL_SEARCH_FIELDS]);
  // Stable key of the selected fields so the search effect re-runs exactly when
  // the selection changes (a new array identity alone would be enough, but the
  // string keeps the dependency list explicit and order-insensitive).
  const fieldsKey = ALL_SEARCH_FIELDS.filter((field) => fields.includes(field)).join(',');
  const listOpen = !loading && !error && hits.length > 0;

  const targetsByHit = hits.map((hit) => hitTargets(hit));
  // Flat option order mirrors the visible rows: each note header, followed by
  // its expanded targets (only notes with more than one target have a tree).
  const flatOptions: FlatOption[] = [];
  hits.forEach((_hit, hitIndex) => {
    flatOptions.push({ key: `note-${hitIndex}`, hitIndex, targetIndex: null });
    const targets = targetsByHit[hitIndex];
    if (targets.length > 1 && !collapsed.has(hitIndex)) {
      targets.forEach((_target, targetIndex) => {
        flatOptions.push({ key: `target-${hitIndex}-${targetIndex}`, hitIndex, targetIndex });
      });
    }
  });
  const effectiveIndex =
    flatOptions.length > 0 ? Math.min(Math.max(activeIndex, 0), flatOptions.length - 1) : 0;
  const optionId = (key: string) => `${listId}-${key}`;

  useEffect(() => {
    if (active) input.current?.focus();
  }, [active, embedded]);

  useEffect(() => {
    setHits([]);
    setActiveIndex(0);
    setCollapsed(new Set());
    setError('');
    setLoading(Boolean(query.trim()));
    if (!query.trim()) return;
    const searchApi = api ?? createSearchApi();
    const runner = new SearchRunner({
      delay: debounceMs ?? SEARCH_DEBOUNCE_MS,
      search: (value) =>
        searchApi.search(dbPath, value, 50, null, { sort, fields: [...fields] }),
      onLoading: setLoading,
      onResult: (page) => {
        setHits(page.items);
        setActiveIndex(0);
        setCollapsed(new Set());
      },
      onError: (reason) => setError(reason instanceof Error ? reason.message : String(reason)),
    });
    runner.schedule(query);
    return () => runner.dispose();
    // `fieldsKey` stands in for the `fields` array (same selection, same key).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dbPath, query, api, debounceMs, sort, fieldsKey]);

  /** Toggle one match-mode chip; the last selected chip stays on. */
  function toggleField(field: SearchFieldOptionValue): void {
    setFields((previous) => {
      if (previous.includes(field)) {
        // Never allow an empty selection: the last chip cannot be turned off.
        if (previous.length <= 1) return previous;
        return ALL_SEARCH_FIELDS.filter((item) => item !== field && previous.includes(item));
      }
      return ALL_SEARCH_FIELDS.filter((item) => item === field || previous.includes(item));
    });
  }

  function openOption(option: FlatOption): void {
    const hit = hits[option.hitIndex];
    if (!hit) return;
    const targets = targetsByHit[option.hitIndex];
    const targetIndex = option.targetIndex ?? 0;
    if (targets.length === 0) {
      onopen(hit);
      return;
    }
    onopen(hit, targets[targetIndex], targetIndex);
  }

  function choose(index: number) {
    if (listOpen && flatOptions[index]) openOption(flatOptions[index]);
  }

  function toggleCollapsed(hitIndex: number): void {
    const willCollapse = !collapsed.has(hitIndex);
    if (willCollapse && flatOptions[effectiveIndex]?.hitIndex === hitIndex) {
      // The active row is about to disappear inside the collapsed tree: move
      // the highlight to the note header so keyboard selection stays valid.
      const noteIndex = flatOptions.findIndex(
        (option) => option.hitIndex === hitIndex && option.targetIndex === null,
      );
      if (noteIndex >= 0) setActiveIndex(noteIndex);
    }
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(hitIndex)) next.delete(hitIndex);
      else next.add(hitIndex);
      return next;
    });
  }

  function handleKey(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (embedded) {
        if (query) setQuery('');
        else (document.activeElement as HTMLElement | null)?.blur();
      } else {
        onclose();
      }
    } else if (event.key === 'Tab' && !embedded) {
      event.preventDefault();
      const next = event.target === input.current ? close : input;
      next.current?.focus();
    } else if (event.target === input.current && listOpen) {
      if (event.key === 'Enter') {
        event.preventDefault();
        choose(effectiveIndex);
        return;
      }
      if (flatOptions.length === 0) return;
      let next: number;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        next = (effectiveIndex + step + flatOptions.length) % flatOptions.length;
      } else if (event.key === 'Home' || event.key === 'End') {
        next = event.key === 'Home' ? 0 : flatOptions.length - 1;
      } else return;
      event.preventDefault();
      setActiveIndex(next);
      document
        .getElementById(optionId(flatOptions[next].key))
        ?.scrollIntoView?.({ block: 'nearest' });
    }
  }

  const content = (
    <>
      <header>
        <Glyph name="search" size={21} />
        <input
          ref={input}
          autoFocus={!embedded}
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
          role="combobox"
          aria-expanded={listOpen}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={
            listOpen && flatOptions.length > 0
              ? optionId(flatOptions[effectiveIndex].key)
              : undefined
          }
          aria-label="全文搜索"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder="搜索正文、标题与标签…"
        />
        {!embedded && (
          <button ref={close} aria-label="关闭" onClick={onclose}>
            <Glyph name="close" />
          </button>
        )}
      </header>
      <div className="search-controls" role="group" aria-label="搜索选项">
        <label className="search-sort">
          <span className="search-control-label">排序</span>
          <select
            className="search-sort-select"
            aria-label="排序方式"
            value={sort}
            onChange={(event) => setSort(event.currentTarget.value as SearchSortOptionValue)}
          >
            {SEARCH_SORT_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <div className="search-fields" role="group" aria-label="匹配模式">
          <span className="search-control-label">匹配</span>
          {SEARCH_FIELD_OPTIONS.map((option) => {
            const on = fields.includes(option.value);
            return (
              <button
                key={option.value}
                type="button"
                className={'search-field-chip' + (on ? ' active' : '')}
                aria-pressed={on}
                data-field={option.value}
                title={`匹配模式：${option.label}（${on ? '已开启，点击关闭' : '已关闭，点击开启'}）`}
                onClick={() => toggleField(option.value)}
              >
                {option.label}
              </button>
            );
          })}
        </div>
        <p className="search-syntax" title="也可以在输入框里直接写这些语法">
          {SYNTAX_HELP}
        </p>
      </div>
      {loading ? (
        <p role="status">搜索中…</p>
      ) : error ? (
        <p role="alert">{error}</p>
      ) : !listOpen && query.trim() ? (
        <p role="status">{EMPTY_RESULT_HINT}</p>
      ) : null}
      <ul id={listId} hidden={!listOpen} role="listbox" aria-label="搜索结果">
        {hits.map((hit, hitIndex) => {
          const targets = targetsByHit[hitIndex];
          const multi = targets.length > 1;
          const isCollapsed = collapsed.has(hitIndex);
          const noteKey = `note-${hitIndex}`;
          const noteOption: FlatOption = { key: noteKey, hitIndex, targetIndex: null };
          const noteFlatIndex = flatOptions.findIndex((option) => option.key === noteKey);
          const noteActive = noteFlatIndex === effectiveIndex;
          return (
            <li
              key={hit.node_id}
              role="none"
              className={'search-result' + (multi ? ' has-targets' : '')}
            >
              <div
                id={optionId(noteKey)}
                role="option"
                aria-selected={noteActive}
                data-search-option="note"
                data-option-index={noteFlatIndex}
                className={'search-note-row' + (noteActive ? ' active' : '')}
                onClick={() => openOption(noteOption)}
                onMouseMove={() => setActiveIndex(noteFlatIndex)}
              >
                {multi && (
                  <button
                    type="button"
                    className={'search-target-toggle' + (isCollapsed ? ' collapsed' : '')}
                    aria-expanded={!isCollapsed}
                    aria-label={isCollapsed ? '展开匹配' : '折叠匹配'}
                    title={isCollapsed ? '展开匹配' : '折叠匹配'}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={(event) => {
                      event.stopPropagation();
                      toggleCollapsed(hitIndex);
                    }}
                  >
                    <Glyph name="chevron-down" size={14} />
                  </button>
                )}
                <div className="search-note-main">
                  <div className="search-note-title">
                    <strong>{hit.title || '未命名'}</strong>
                    {multi && <span className="search-target-count">{targets.length} 个匹配</span>}
                  </div>
                  <small>
                    {directoryPath(tree, hit.node_id)} · {matchKindLabel(hit.matched)}
                  </small>
                  {!multi && targets[0] && (
                    <div
                      className="search-snippet"
                      dangerouslySetInnerHTML={{ __html: displaySnippetHtml(targets[0].snippet) }}
                    />
                  )}
                </div>
              </div>
              {multi && (
                <div className="search-target-fold" inert={isCollapsed} aria-hidden={isCollapsed}>
                  <div>
                    <ul
                      className="search-targets"
                      role="group"
                      aria-label={`${hit.title || '未命名'} 的匹配位置`}
                    >
                      {targets.map((target, targetIndex) => {
                        const key = `target-${hitIndex}-${targetIndex}`;
                        const option: FlatOption = { key, hitIndex, targetIndex };
                        const flatIndex = isCollapsed ? -1 : noteFlatIndex + targetIndex + 1;
                        const targetActive = flatIndex === effectiveIndex;
                        return (
                          <li
                            key={key}
                            id={optionId(key)}
                            role="option"
                            aria-selected={targetActive}
                            data-search-option={isCollapsed ? undefined : 'target'}
                            data-option-index={isCollapsed ? undefined : flatIndex}
                            className={'search-target-row' + (targetActive ? ' active' : '')}
                            onClick={() => openOption(option)}
                            onMouseMove={() => setActiveIndex(flatIndex)}
                          >
                            <span className="search-target-bullet" aria-hidden="true" />
                            <div
                              className="search-snippet"
                              dangerouslySetInnerHTML={{ __html: displaySnippetHtml(target.snippet) }}
                            />
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <footer aria-hidden="true">↑↓ 选择　 Enter 打开　 Esc {embedded ? '清空' : '关闭'}</footer>
    </>
  );
  if (embedded) {
    return (
      <section className="palette search-panel workspace-search-panel" aria-label="全文搜索" onKeyDown={handleKey}>
        {content}
      </section>
    );
  }
  return (
    <div
      className="palette-backdrop"
      onClick={(event) => {
        if (event.currentTarget === event.target) onclose();
      }}
    >
      <section
        className="palette search-panel"
        role="dialog"
        aria-modal="true"
        aria-label="全文搜索"
        onKeyDown={handleKey}
      >
        {content}
      </section>
    </div>
  );
}
