import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import Glyph from '../../design/Glyph';
import { SEARCH_TRUNCATION_HINT } from '../editor/large-doc';
import type { PaletteOverlayProps } from './overlay';
import { commandItems, highlightSegments, noteItems, stepIndex } from './paletteLogic';
import type { PaletteNote } from './noteSource';
import { paletteShortcutLabel } from './shortcuts';
import './CommandPalette.css';

export default function CommandPalette({ mode, registry, recentNotes, loadNotes, onselect, onclose }: PaletteOverlayProps) {
  const listId = useId();
  const title = mode === 'commands' ? '命令面板' : '快速切换';
  const input = useRef<HTMLInputElement>(null);
  const dismiss = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [notes, setNotes] = useState<PaletteNote[] | null>(null);
  const [error, setError] = useState('');
  const items = useMemo(() => mode === 'commands'
    ? commandItems(registry, query)
    : noteItems(notes ?? [], query, recentNotes.ids()), [mode, registry, query, notes, recentNotes]);
  const selected = Math.min(active, items.length - 1);
  const optionId = (index: number) => `${listId}-${index}`;

  useEffect(() => {
    if (mode !== 'notes') return;
    let cancelled = false;
    void loadNotes().then(result => {
      if (!cancelled) setNotes(result);
    }).catch(reason => {
      if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason));
    });
    return () => { cancelled = true; };
  }, [loadNotes, mode]);

  function handleKey(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      onclose();
    } else if (event.key === 'Tab') {
      event.preventDefault();
      const next = event.target === input.current ? dismiss : input;
      next.current?.focus();
    } else if (event.target === input.current && items.length) {
      if (event.key === 'Enter') {
        event.preventDefault();
        onselect(items[selected]);
        return;
      }
      let next: number;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        next = stepIndex(selected, event.key === 'ArrowDown' ? 1 : -1, items.length);
      } else if (event.key === 'Home' || event.key === 'End') {
        next = event.key === 'Home' ? 0 : items.length - 1;
      } else return;
      event.preventDefault();
      setActive(next);
      document.getElementById(optionId(next))?.scrollIntoView?.({ block: 'nearest' });
    }
  }

  const loading = mode === 'notes' && notes === null && !error;
  const empty = query.trim() ? '没有匹配结果' : mode === 'notes' ? '还没有笔记' : '没有可用命令';
  return (
    <div className="palette-backdrop" onClick={event => {
      if (event.target === event.currentTarget) onclose();
    }}>
      <section className="palette" role="dialog" aria-modal="true" aria-label={title}
        data-mode={mode} onKeyDown={handleKey}>
        <header>
          <Glyph name={mode === 'commands' ? 'command' : 'search'} size={21} />
          <input ref={input} value={query} autoFocus autoComplete="off" autoCapitalize="off"
            spellCheck={false} role="combobox" aria-expanded="true" aria-controls={listId}
            aria-autocomplete="list" aria-label={title}
            aria-activedescendant={selected < 0 ? undefined : optionId(selected)}
            placeholder={mode === 'commands' ? '输入命令名称…' : '搜索笔记标题…'}
            onChange={event => {
              setQuery(event.currentTarget.value);
              setActive(0);
            }} />
          <kbd>{paletteShortcutLabel(mode)}</kbd>
          <button ref={dismiss} aria-label="关闭" onClick={onclose}><Glyph name="close" /></button>
        </header>
        <ul id={listId} role="listbox" aria-label={title}>
          {items.map((item, index) => (
            <li key={item.id} id={optionId(index)} role="option" aria-selected={index === selected}
              onClick={() => onselect(item)} onMouseMove={() => setActive(index)}>
              <Glyph name={item.icon ?? 'file'} />
              <div>
                {highlightSegments(item.title, item.positions).map((segment, position) =>
                  segment.match ? <mark key={position}>{segment.text}</mark> : segment.text)}
                {item.subtitle && <small>{item.subtitle}</small>}
              </div>
              {item.shortcut && <kbd>{item.shortcut}</kbd>}
            </li>
          ))}
        </ul>
        {!items.length && (
          <p role={error ? 'alert' : 'status'}>
            {error || (loading ? '正在载入笔记…' : empty)}
            {!loading && !error && mode === 'notes' && <small>{SEARCH_TRUNCATION_HINT}</small>}
          </p>
        )}
        <footer aria-hidden="true">↑↓ 选择　 Enter 执行　 Esc 关闭</footer>
      </section>
    </div>
  );
}
