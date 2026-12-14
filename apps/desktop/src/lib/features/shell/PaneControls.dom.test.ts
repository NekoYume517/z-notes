import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { MenuButton, Splitter } from './PaneControls';

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach(clean => clean()));

function mount() {
  const target = document.createElement('div');
  document.body.append(target);
  const root = createRoot(target);
  cleanups.push(() => { root.unmount(); target.remove(); });
  return { target, root };
}

it('keeps the navigation toggle focused across changes', () => {
  const { target, root } = mount();
  const toggle = vi.fn();
  const render = (expanded: boolean) => flushSync(() => root.render(createElement(MenuButton, {
    expanded, controls: 'nav', toggle,
  })));
  render(true);
  const button = target.querySelector('button')!;
  button.focus();
  button.click();
  expect(toggle).toHaveBeenCalledOnce();
  render(false);
  expect(document.activeElement).toBe(button);
  expect(button.getAttribute('aria-expanded')).toBe('false');
  expect(button.getAttribute('aria-label')).toBe('展开导航');
});

it('supports keyboard resizing and commits exactly once when capture ends', () => {
  const { target, root } = mount();
  const resize = vi.fn();
  const onDragChange = vi.fn();
  flushSync(() => root.render(createElement(Splitter, {
    min: 120, max: 400, value: 240, resize, onDragChange, label: '侧边栏',
  })));
  const divider = target.querySelector<HTMLElement>('[role=separator]')!;
  divider.setPointerCapture = vi.fn();
  for (const key of ['Home', 'End', 'ArrowLeft', 'ArrowRight']) {
    divider.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  }
  expect(resize.mock.calls).toEqual([[120,true],[400,true],[224,true],[256,true]]);
  resize.mockClear();
  function pointer(type: string, clientX: number) {
    const event = new MouseEvent(type, { clientX, bubbles: true });
    Object.defineProperty(event, 'pointerId', { value: 1 });
    divider.dispatchEvent(event);
  }
  pointer('pointerdown', 240);
  pointer('pointermove', 520);
  pointer('pointerup', 520);
  pointer('lostpointercapture', 520);
  expect(resize.mock.calls).toEqual([[400,false],[400,true]]);
  expect(onDragChange.mock.calls).toEqual([[true],[false]]);
});
