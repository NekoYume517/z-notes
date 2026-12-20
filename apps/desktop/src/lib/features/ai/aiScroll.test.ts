import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AI_SCROLL_BOTTOM_THRESHOLD,
  isNearBottom,
  prefersReducedMotion,
  scrollMessagesToBottom,
} from './aiScroll';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ai scroll helpers', () => {
  it('detects the bottom within the follow threshold', () => {
    expect(isNearBottom({ scrollHeight: 1000, scrollTop: 600, clientHeight: 400 })).toBe(true);
    expect(
      isNearBottom({
        scrollHeight: 1000,
        scrollTop: 600 - AI_SCROLL_BOTTOM_THRESHOLD,
        clientHeight: 400,
      }),
    ).toBe(true);
    expect(
      isNearBottom({
        scrollHeight: 1000,
        scrollTop: 600 - AI_SCROLL_BOTTOM_THRESHOLD - 1,
        clientHeight: 400,
      }),
    ).toBe(false);
    expect(isNearBottom({ scrollHeight: 1000, scrollTop: 100, clientHeight: 400 })).toBe(false);
    expect(isNearBottom({ scrollHeight: 0, scrollTop: 0, clientHeight: 0 })).toBe(true);
  });

  it('prefers smooth scrolling when available and falls back to scrollTop', () => {
    const scrollTo = vi.fn();
    const smooth = { scrollHeight: 1200, scrollTop: 0, scrollTo };
    scrollMessagesToBottom(smooth, 'smooth');
    expect(scrollTo).toHaveBeenCalledWith({ top: 1200, behavior: 'smooth' });
    expect(smooth.scrollTop).toBe(0);

    const auto = { scrollHeight: 1200, scrollTop: 0, scrollTo };
    scrollMessagesToBottom(auto, 'auto');
    expect(auto.scrollTop).toBe(1200);
    expect(scrollTo).toHaveBeenCalledTimes(1);

    // No scrollTo (jsdom / old engine) or a throwing implementation falls back.
    const plain = { scrollHeight: 900, scrollTop: 0 };
    scrollMessagesToBottom(plain, 'smooth');
    expect(plain.scrollTop).toBe(900);

    const throwing = {
      scrollHeight: 800,
      scrollTop: 0,
      scrollTo: () => {
        throw new Error('not implemented');
      },
    };
    scrollMessagesToBottom(throwing, 'smooth');
    expect(throwing.scrollTop).toBe(800);
  });

  it('reads prefers-reduced-motion from matchMedia', () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
    expect(prefersReducedMotion()).toBe(true);
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })));
    expect(prefersReducedMotion()).toBe(false);
    vi.stubGlobal('matchMedia', undefined);
    expect(prefersReducedMotion()).toBe(false);
  });
});
