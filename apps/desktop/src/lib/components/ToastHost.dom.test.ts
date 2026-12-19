import { createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { showToast, ToastHost, ToastMessage } from './toast';

let root: Root;
function render(message?: string | null, busy = false) {
  flushSync(() => root.render(createElement(Fragment, null,
    createElement(ToastHost), createElement(ToastMessage, { message, busy }))));
}
const cards = () => Array.from(document.querySelectorAll('.zn-toast'), item => item.textContent);
const advance = (ms: number) => flushSync(() => vi.advanceTimersByTime(ms));
const expire = () => { advance(9000); advance(210); };
beforeEach(() => {
  vi.useFakeTimers();
  root = createRoot(document.body.appendChild(document.createElement('div')));
  render();
});
afterEach(() => {
  render();
  expire();
  root.unmount();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('ToastHost', () => {
  it('renders a bounded body portal without moving focus, ignoring blanks', () => {
    const input = document.body.appendChild(document.createElement('input'));
    input.focus();
    flushSync(() => {
      showToast(' ');
      showToast('first');
      showToast('second', 'warning');
      showToast('third', 'success');
      showToast('fourth', 'error');
    });
    expect(cards()).toEqual(['second', 'third', 'fourth']);
    expect(document.querySelector('body > .zn-toast-host [role=alert]')?.textContent).toBe('fourth');
    expect(document.activeElement).toBe(input);
    advance(4100);
    advance(210);
    expect(cards()).toEqual(['fourth']);
    advance(4000);
    advance(210);
    expect(cards()).toEqual([]);
  });

  it('renews a duplicate before expiration and even during exit', () => {
    const repeat = () => flushSync(() => showToast('copied'));
    repeat();
    advance(3500);
    repeat();
    advance(3500);
    expect(cards()).toEqual(['copied']);
    advance(500);
    expect(document.querySelector('.zn-toast')?.getAttribute('data-leaving')).toBe('true');
    repeat();
    advance(500);
    expect(cards()).toEqual(['copied']);
    expect(document.querySelector('.zn-toast')?.getAttribute('data-leaving')).toBe('false');
  });

  it('pauses while hovered and resumes only the remaining time', () => {
    render('hello');
    const card = document.querySelector('.zn-toast')!;
    advance(3000);
    card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    expire();
    expect(cards()).toEqual(['hello']);
    card.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    advance(1000);
    advance(210);
    expect(cards()).toEqual([]);
  });

  it('keeps busy notifications until completed or canceled and allows the same next task', () => {
    render('importing', true);
    expire();
    expect(cards()).toEqual(['importing']);
    render(null, true);
    expect(cards()).toEqual([]);
    render('importing', true);
    render('done');
    expect(cards()).toEqual(['done']);
  });

  it('closes immediately with reduced motion, and retriggers after resetting the message', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    render('same');
    const button = document.querySelector<HTMLButtonElement>('button[aria-label="关闭提示"]')!;
    expect(button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))).toBe(false);
    flushSync(() => button.click());
    expect(cards()).toEqual([]);
    render(null);
    render('same');
    expect(cards()).toEqual(['same']);
  });
});
