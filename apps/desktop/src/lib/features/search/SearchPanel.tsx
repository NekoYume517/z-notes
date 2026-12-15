import { useEffect, useId, useRef, useState, type KeyboardEvent, type SyntheticEvent } from 'react';
import Glyph from '../../design/Glyph';
import type { SearchHitDto, TreeEntryDto } from '../../ipc/bindings';
import NoteHoverPreview from '../links/NoteHoverPreview';
import { createSearchApi } from './searchApi';
import { SearchRunner, SEARCH_DEBOUNCE_MS } from './searchController';
import { directoryPath, EMPTY_RESULT_HINT, highlightSnippetHtml, matchKindLabel, SYNTAX_HELP } from './searchLogic';
import '../palette/CommandPalette.css';
import './SearchPanel.css';

interface Props {
  dbPath: string;
  tree: TreeEntryDto[];
  onopen: (hit: SearchHitDto) => void;
  onclose: () => void;
  /** Rendered inside the persistent Search workspace tab instead of a modal. */
  embedded?: boolean;
  /** Whether the Search tab is currently showing; focuses the input on entry. */
  active?: boolean;
}

export default function SearchPanel({ dbPath, tree, onopen, onclose, embedded = false, active = true }: Props) {
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHitDto[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [preview, setPreview] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const listOpen = !loading && !error && hits.length > 0;
  const optionId = (index: number) => `${listId}-${index}`;

  useEffect(() => {
    if (active) input.current?.focus();
  }, [active, embedded]);

  useEffect(() => {
    setHits([]);
    setActiveIndex(0);
    setPreview(null);
    setError('');
    setLoading(Boolean(query.trim()));
    if (!query.trim()) return;
    const api = createSearchApi();
    const runner = new SearchRunner({
      delay: SEARCH_DEBOUNCE_MS,
      search: value => api.search(dbPath, value, 50, null),
      onLoading: setLoading,
      onResult: page => setHits(page.items),
      onError: reason => setError(reason instanceof Error ? reason.message : String(reason)),
    });
    runner.schedule(query);
    return () => runner.dispose();
  }, [dbPath, query]);

  function choose(index: number) {
    if (listOpen && hits[index]) onopen(hits[index]);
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
        choose(activeIndex);
        return;
      }
      let next: number;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        next = (activeIndex + step + hits.length) % hits.length;
      } else if (event.key === 'Home' || event.key === 'End') {
        next = event.key === 'Home' ? 0 : hits.length - 1;
      } else return;
      event.preventDefault();
      setActiveIndex(next);
      setPreview(null);
      document.getElementById(optionId(next))?.scrollIntoView?.({ block: 'nearest' });
    }
  }

  function handlePreviewOver(event: SyntheticEvent) {
    if (!(event.target instanceof Element)) return;
    const row = event.target.closest<HTMLElement>('[data-preview-index]');
    if (row) setPreview(Number(row.dataset.previewIndex));
  }

  const content = (
    <>
      <header>
        <Glyph name="search" size={21} />
        <input ref={input} autoFocus={!embedded} value={query} onChange={event => setQuery(event.currentTarget.value)}
          role="combobox" aria-expanded={listOpen} aria-controls={listId} aria-autocomplete="list"
          aria-activedescendant={listOpen ? optionId(activeIndex) : undefined}
          aria-label="全文搜索" autoComplete="off" autoCapitalize="off" spellCheck={false}
          placeholder="搜索正文、标题与标签…" />
        {!embedded && <button ref={close} aria-label="关闭" onClick={onclose}><Glyph name="close" /></button>}
      </header>
      <p className="search-syntax">{SYNTAX_HELP}</p>
      {loading ? <p role="status">搜索中…</p> : error ? <p role="alert">{error}</p> :
        !listOpen && query.trim() ? <p role="status">{EMPTY_RESULT_HINT}</p> : null}
      <ul id={listId} hidden={!listOpen} role="listbox" aria-label="搜索结果"
        onMouseOver={handlePreviewOver} onFocus={handlePreviewOver} onMouseLeave={() => setPreview(null)}>
        {hits.map((hit, index) => (
          <li key={hit.node_id} id={optionId(index)} role="option" aria-selected={index === activeIndex}
            data-preview-index={index} onClick={() => choose(index)} onMouseMove={() => setActiveIndex(index)}>
            <div>
              <strong>{hit.title || '未命名'}</strong>
              <small>{directoryPath(tree, hit.node_id)} · {matchKindLabel(hit.matched)}</small>
              {hit.snippet && <div dangerouslySetInnerHTML={{ __html: highlightSnippetHtml(hit.snippet) }} />}
            </div>
          </li>
        ))}
      </ul>
      {preview !== null && hits[preview] && (
        <NoteHoverPreview key={hits[preview].node_id} dbPath={dbPath} title={hits[preview].title} />
      )}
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
    <div className="palette-backdrop" onClick={event => {
      if (event.currentTarget === event.target) onclose();
    }}>
      <section className="palette search-panel" role="dialog" aria-modal="true" aria-label="全文搜索" onKeyDown={handleKey}>
        {content}
      </section>
    </div>
  );
}
