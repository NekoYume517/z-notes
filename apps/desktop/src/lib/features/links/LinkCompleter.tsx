import { useEffect, useId, useRef, useState } from 'react';
import type { LinkCompletionDto } from '../../ipc/bindings';
import { applyCompletion, findLinkTrigger, type LinkTrigger } from './linkLogic';
import { linksApi, type LinksApi } from './linksApi';
import './links.css';

interface Props {
  dbPath: string;
  api?: LinksApi;
  placeholder?: string;
  onselect?: (item: LinkCompletionDto) => void;
}

export default function LinkCompleter({ dbPath, api = linksApi, placeholder = '输入 [[ 触发标题补全…', onselect }: Props) {
  const input = useRef<HTMLTextAreaElement>(null);
  const listId = useId();
  const [trigger, setTrigger] = useState<LinkTrigger | null>(null);
  const [items, setItems] = useState<LinkCompletionDto[]>([]);
  const [active, setActive] = useState(0);

  useEffect(() => {
    setItems([]);
    setActive(0);
    if (!trigger || (trigger.query && !trigger.query.trim())) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void api.completeLinks(dbPath, trigger.query, 8).then(result => {
        if (!cancelled) setItems(result);
      }).catch(() => {
        if (!cancelled) setItems([]);
      });
    }, 110);
    return () => {
      clearTimeout(timer);
      cancelled = true;
    };
  }, [api, dbPath, trigger]);

  function choose(item: LinkCompletionDto) {
    const field = input.current;
    if (!trigger || !field) return;
    const result = applyCompletion(field.value, field.selectionStart, trigger, item.title);
    field.value = result.text;
    field.focus();
    field.setSelectionRange(result.caret, result.caret);
    setTrigger(null);
    onselect?.(item);
  }

  return (
    <div className="link-completer">
      <textarea ref={input} rows={4} placeholder={placeholder} aria-label="笔记编辑器（支持 [[ 补全）"
        aria-autocomplete="list" aria-controls={items.length ? listId : undefined}
        onChange={({ currentTarget }) => setTrigger(findLinkTrigger(currentTarget.value, currentTarget.selectionStart))}
        onKeyDown={event => {
          if (!items.length || event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') setTrigger(null);
          else if (event.key === 'Enter' || event.key === 'Tab') choose(items[active]);
          else if (event.key === 'ArrowDown') setActive((active + 1) % items.length);
          else if (event.key === 'ArrowUp') setActive((active + items.length - 1) % items.length);
          else return;
          event.preventDefault();
        }} />
      {items.length > 0 && (
        <ul id={listId} role="listbox">
          {items.map((item, index) => (
            <li key={item.note_id} role="option" aria-selected={active === index}>
              <button onClick={() => choose(item)}>{item.title}</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
