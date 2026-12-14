import { useLayoutEffect, useRef, useState } from 'react';
import { clampMenuPosition, menuKeyAction, nextEnabledIndex, type ContextActionId, type ContextMenuItem } from '../features/explorer/contextMenu';
import './ContextMenu.css';

interface Props {
  x: number;
  y: number;
  items: ContextMenuItem[];
  onaction: (action: ContextActionId) => void;
  onclose: () => void;
}

export default function ContextMenu({ x, y, items, onaction, onclose }: Props) {
  const menu = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(() => nextEnabledIndex(items, -1, 1));
  const [position, setPosition] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const element = menu.current!;
    const previous = document.activeElement;
    element.focus();
    function measure() {
      setPosition(clampMenuPosition(x, y, element.offsetWidth || 180, element.offsetHeight || 200,
        window.innerWidth, window.innerHeight));
    }
    measure();
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('resize', measure);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [x, y]);

  useLayoutEffect(() => {
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) onclose();
    }
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [onclose]);

  return (
    <div className="context-menu" ref={menu} style={position} role="menu" aria-label="操作菜单" tabIndex={-1}
      onContextMenu={event => event.preventDefault()} onKeyDown={event => {
        const action = menuKeyAction(event.key);
        if (action === 'next' || action === 'prev') {
          setActive(nextEnabledIndex(items, active, action === 'next' ? 1 : -1));
        } else if (action === 'activate') {
          const item = items[active];
          if (item && !item.disabled) onaction(item.id);
        } else if (action === 'close' || event.key === 'Tab') onclose();
        else return;
        event.preventDefault();
      }}>
      {items.map((item, index) => (
        <button key={item.id} role="menuitem" type="button" tabIndex={-1}
          className={`menu-item${index === active ? ' active' : ''}${item.danger ? ' danger' : ''}`}
          disabled={item.disabled} onMouseEnter={() => setActive(index)} onClick={() => onaction(item.id)}>
          {item.label}{item.shortcut && <kbd aria-hidden="true">{item.shortcut}</kbd>}
        </button>
      ))}
    </div>
  );
}
