import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ImportPickerDialog from './ImportPickerDialog';

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
  document.body.innerHTML = '';
});

function mount() {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const onpick = vi.fn();
  const oncancel = vi.fn();
  const root = createRoot(target);
  // jsdom's <dialog> has no showModal; provide a no-op when missing.
  const proto = HTMLDialogElement.prototype as unknown as {
    showModal?: (this: HTMLDialogElement) => void;
    close?: (this: HTMLDialogElement) => void;
  };
  const hadShow = typeof proto.showModal === 'function';
  if (!hadShow) {
    proto.showModal = function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
    proto.close = function (this: HTMLDialogElement) { this.removeAttribute('open'); };
  }
  flushSync(() => {
    root.render(createElement(ImportPickerDialog, { destination: '默认', onpick, oncancel }));
  });
  cleanup = () => {
    root.unmount();
    target.remove();
    if (!hadShow) {
      delete proto.showModal;
      delete proto.close;
    }
  };
  return { target, onpick, oncancel };
}

describe('ImportPickerDialog', () => {
  it('names the destination and offers the folder and file pickers', () => {
    const h = mount();
    expect(h.target.querySelector('h2')?.textContent).toBe('导入到「默认」');
    const options = Array.from(h.target.querySelectorAll<HTMLButtonElement>('.import-picker-option'));
    expect(options.map((b) => b.dataset.kind)).toEqual(['folder', 'files']);
    expect(options[0].textContent).toContain('选择文件夹…');
    expect(options[1].textContent).toContain('选择文件…');
    expect(options[0].textContent).toContain('Docmost');
    expect(options[1].textContent).toContain('.md');
  });

  it('reports the chosen kind and supports cancel via the button', () => {
    const h = mount();
    const options = Array.from(h.target.querySelectorAll<HTMLButtonElement>('.import-picker-option'));
    flushSync(() => options[0].click());
    expect(h.onpick).toHaveBeenCalledWith('folder');
    flushSync(() => options[1].click());
    expect(h.onpick).toHaveBeenCalledWith('files');
    flushSync(() => h.target.querySelector<HTMLButtonElement>('footer button')!.click());
    expect(h.oncancel).toHaveBeenCalledTimes(1);
  });
});
