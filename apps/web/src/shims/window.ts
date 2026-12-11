/**
 * `@tauri-apps/api/window` replacement for the browser build (N70).
 *
 * The only window API the shell touches is the close guard: the desktop app
 * intercepts the frame's close request to flush autosave. A browser tab cannot
 * veto its own close, so the guard becomes a no-op (the existing `beforeunload`
 * handler still runs) and the remaining window controls report that they are
 * unavailable instead of throwing.
 */

export interface CloseRequestedEvent {
  preventDefault(): void;
}

export interface WindowOptions {
  decorations?: boolean;
  title?: string;
}

export class Window {
  readonly label = 'main';
  async onCloseRequested(_handler: (event: CloseRequestedEvent) => void): Promise<() => void> {
    return () => {
      // Browser tabs own their lifecycle; nothing to unlisten.
    };
  }
  async setTitle(title: string): Promise<void> {
    if (typeof document !== 'undefined') document.title = title;
  }
  async close(): Promise<void> {
    return;
  }
  async minimize(): Promise<void> {
    return;
  }
  async maximize(): Promise<void> {
    return;
  }
  async unmaximize(): Promise<void> {
    return;
  }
  async toggleMaximize(): Promise<void> {
    return;
  }
  async isMaximized(): Promise<boolean> {
    return false;
  }
  async isFullscreen(): Promise<boolean> {
    return Boolean(typeof document !== 'undefined' && document.fullscreenElement);
  }
  async startDragging(): Promise<void> {
    return;
  }
  async setFocus(): Promise<void> {
    return;
  }
}

let current: Window | null = null;

export function getCurrentWindow(): Window {
  current ??= new Window();
  return current;
}