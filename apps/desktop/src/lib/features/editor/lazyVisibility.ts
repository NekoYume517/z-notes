/**
 * Near-viewport visibility helper for lazy editor content.
 *
 * Heavy node views (KaTeX, images, media attachments, wiki embeds, syntax
 * highlighting) stay unloaded while their block is far outside the viewport
 * and mount as soon as it comes within the root margin. When
 * `IntersectionObserver` is unavailable (jsdom tests / very old engines) the
 * callback runs immediately so existing synchronous behaviour is preserved.
 */

export interface NearViewportOptions {
  /** Distance outside the viewport that still counts as "near". */
  rootMargin?: string;
  /** Optional scrolling root (defaults to the browser viewport). */
  root?: Element | null;
}

export interface NearViewportHandle {
  /** Whether the target is currently within the near-viewport band. */
  isNear(): boolean;
  /** Stop observing; no further callbacks fire. */
  destroy(): void;
}

/**
 * Call `onNear` when `target` first comes within `rootMargin` of the viewport.
 * Subsequent leave/re-enter transitions update {@link NearViewportHandle.isNear}
 * but do not call `onNear` again.
 */
export function observeNearViewport(
  target: Element | null | undefined,
  onNear: () => void,
  options: NearViewportOptions = {},
): NearViewportHandle {
  if (
    !target ||
    typeof IntersectionObserver === 'undefined'
  ) {
    onNear();
    return {
      isNear: () => true,
      destroy: () => {},
    };
  }
  let near = false;
  let fired = false;
  let destroyed = false;
  let observer: IntersectionObserver;
  try {
    observer = new IntersectionObserver(
      (entries) => {
        if (destroyed) return;
        const entry = entries[entries.length - 1];
        if (!entry) return;
        const next = entry.isIntersecting;
        near = next;
        if (next && !fired) {
          fired = true;
          try {
            onNear();
          } catch {
            // A node view being torn down must never break observation.
          }
        }
      },
      {
        root: options.root ?? null,
        rootMargin: options.rootMargin ?? '900px 0px',
        threshold: 0,
      },
    );
    observer.observe(target);
  } catch {
    onNear();
    return {
      isNear: () => true,
      destroy: () => {},
    };
  }
  return {
    isNear: () => near,
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      try {
        observer.disconnect();
      } catch {
        // Already disconnected.
      }
    },
  };
}
