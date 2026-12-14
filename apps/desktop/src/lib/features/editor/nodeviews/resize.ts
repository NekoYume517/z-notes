/**
 * Pointer-driven width resizing shared by the image and video node views.
 *
 * The handle is a thin `role="separator"` strip on the right edge of the
 * rendered media. A drag previews the width by styling the element directly
 * (no document transaction per pointer move, which would flood the undo
 * history); the final width is committed once on pointerup through a
 * ProseMirror transaction supplied by the node view.
 *
 * All drag state lives in this closure — never on `window` or a module global
 * — so two node views cannot interfere and a destroyed view can release its
 * capture and listeners. The body class only disables text selection and shows
 * the resize cursor for the duration of the drag; it is removed on pointerup,
 * pointercancel or view destruction.
 */

/** Smallest width a user may drag an image down to, in CSS pixels. */
export const MIN_IMAGE_WIDTH = 80;

/** Smallest width a user may drag a video down to, in CSS pixels. */
export const MIN_VIDEO_WIDTH = 160;

/** Fallback editor content width when the DOM cannot be measured (tests). */
export const DEFAULT_MAX_WIDTH = 720;

/** Clamp a proposed width to the allowed range (rounded to whole pixels). */
export function clampWidth(width: number, min: number, max: number): number {
  const upper = Math.max(min, max);
  return Math.min(Math.max(Math.round(width), min), upper);
}

/**
 * The editor content width the media may grow to.
 *
 * The node lives in a paragraph capped by the reading column, so the parent's
 * `clientWidth` is the authority; the editor surface itself is the fallback
 * when the node is detached (initial mount, tests).
 */
export function measureContentWidth(
  container: HTMLElement,
  surface?: HTMLElement | null,
): number {
  const parent = container.parentElement?.clientWidth ?? 0;
  const editor = surface?.clientWidth ?? 0;
  const measured = Math.max(parent, editor);
  return measured > 0 ? measured : DEFAULT_MAX_WIDTH;
}

/** What the resize handle needs from its node view. */
export interface WidthResizerOptions {
  /** The visible drag handle. */
  handle: HTMLElement;
  /** The element that gains `data-resizing` while a drag is active. */
  container: HTMLElement;
  /** Lower bound in CSS pixels. */
  min: number;
  /** Current upper bound in CSS pixels (measured per move). */
  max: () => number;
  /** Width the drag starts from, in CSS pixels. */
  currentWidth: () => number;
  /** Apply a live preview width. */
  preview: (width: number) => void;
  /** Persist the final width (called once, after a completed drag). */
  commit: (width: number) => void;
  /** Restore the pre-drag width (pointercancel or view destruction). */
  cancel: () => void;
}

interface DragState {
  pointerId: number;
  startX: number;
  startWidth: number;
  lastWidth: number;
  moved: boolean;
}

/**
 * Wire a pointer drag on `handle`; returns a disposer that removes every
 * listener, releases the pointer capture and cancels an in-flight drag.
 */
export function attachWidthResizer(options: WidthResizerOptions): () => void {
  let drag: DragState | null = null;

  const releaseCapture = (pointerId: number): void => {
    const handle = options.handle as HTMLElement & {
      hasPointerCapture?: (id: number) => boolean;
      releasePointerCapture?: (id: number) => void;
    };
    try {
      if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture?.(pointerId);
    } catch {
      // jsdom and older webviews do not implement pointer capture.
    }
  };

  const finish = (commit: boolean): void => {
    const state = drag;
    if (state === null) return;
    drag = null;
    options.handle.removeEventListener('pointermove', onMove);
    options.handle.removeEventListener('pointerup', onUp);
    options.handle.removeEventListener('pointercancel', onCancel);
    releaseCapture(state.pointerId);
    delete options.container.dataset.resizing;
    document.body.classList.remove('znote-width-resizing');
    if (!commit) {
      options.cancel();
    } else if (state.moved) {
      options.commit(state.lastWidth);
    }
  };

  function onMove(event: Event): void {
    const pointer = event as PointerEvent;
    if (drag === null || pointer.pointerId !== drag.pointerId) return;
    event.preventDefault();
    const width = clampWidth(
      drag.startWidth + (pointer.clientX - drag.startX),
      options.min,
      options.max(),
    );
    drag.lastWidth = width;
    if (width !== Math.round(drag.startWidth)) drag.moved = true;
    options.preview(width);
  }

  function onUp(event: Event): void {
    const pointer = event as PointerEvent;
    if (drag === null || pointer.pointerId !== drag.pointerId) return;
    event.preventDefault();
    finish(true);
  }

  function onCancel(): void {
    finish(false);
  }

  function onDown(event: Event): void {
    const pointer = event as PointerEvent;
    if (pointer.button !== 0 || drag !== null) return;
    event.preventDefault();
    event.stopPropagation();
    const upper = Math.max(options.min, options.max());
    const start = clampWidth(options.currentWidth(), options.min, upper);
    drag = {
      pointerId: pointer.pointerId,
      startX: pointer.clientX,
      startWidth: start,
      lastWidth: start,
      moved: false,
    };
    options.container.dataset.resizing = 'true';
    document.body.classList.add('znote-width-resizing');
    options.handle.addEventListener('pointermove', onMove);
    options.handle.addEventListener('pointerup', onUp);
    options.handle.addEventListener('pointercancel', onCancel);
    try {
      (
        options.handle as HTMLElement & { setPointerCapture?: (id: number) => void }
      ).setPointerCapture?.(pointer.pointerId);
    } catch {
      // jsdom and older webviews do not implement pointer capture.
    }
  }

  options.handle.addEventListener('pointerdown', onDown);

  return () => {
    if (drag !== null) finish(false);
    options.handle.removeEventListener('pointerdown', onDown);
  };
}
