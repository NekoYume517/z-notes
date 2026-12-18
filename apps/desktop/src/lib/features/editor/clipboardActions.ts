/**
 * Clipboard actions for the editor's right-click menu (copy / cut / paste).
 *
 * Copy and cut route through the browser's `copy` / `cut` commands first so
 * ProseMirror's own clipboard handlers serialize rich HTML + readable plain
 * text (including `data-pm-slice`) and cut removes the selection in one
 * undoable transaction. When `execCommand` is unavailable (jsdom / restricted
 * webviews) a Clipboard API fallback serializes the same selection and writes
 * HTML + text; cut only deletes after the write succeeded.
 *
 * Paste mirrors Ctrl+V: the system clipboard is read through the async
 * Clipboard API (`read()` for HTML / images, falling back to `readText()`),
 * turned into a DataTransfer and dispatched as a synthetic `paste` event on
 * the editor DOM. ProseMirror's paste listener then runs the same
 * `handlePaste` pipeline (attachment files, bare-URL links, Markdown blocks,
 * rich HTML) as a real keyboard paste.
 */
import type { EditorView } from 'prosemirror-view';

export type ClipboardCommand = 'copy' | 'cut';

export interface ClipboardPayload {
  html?: string;
  text?: string;
  files?: File[];
}

export interface ClipboardItemLike {
  types: readonly string[];
  getType(type: string): Promise<Blob>;
}

/** The subset of the async Clipboard API these actions need. */
export interface ClipboardReader {
  read?: () => Promise<readonly ClipboardItemLike[]>;
  readText?: () => Promise<string>;
  write?: (items: readonly unknown[]) => Promise<void>;
  writeText?: (text: string) => Promise<void>;
}

export interface ClipboardEnvironment {
  document?: Document;
  clipboard?: ClipboardReader | null;
  BlobCtor?: typeof Blob;
  FileCtor?: typeof File;
  ClipboardItemCtor?: typeof ClipboardItem;
  DataTransferCtor?: typeof DataTransfer;
  ClipboardEventCtor?: typeof ClipboardEvent;
  EventCtor?: typeof Event;
}

export type PasteOutcome = 'pasted' | 'empty' | 'unavailable';

function resolveDocument(env: ClipboardEnvironment): Document | undefined {
  if (env.document !== undefined) return env.document;
  return typeof document !== 'undefined' ? document : undefined;
}

function resolveClipboard(env: ClipboardEnvironment): ClipboardReader | undefined {
  if (env.clipboard !== undefined) return env.clipboard ?? undefined;
  return typeof navigator !== 'undefined'
    ? (navigator.clipboard as unknown as ClipboardReader | undefined)
    : undefined;
}

function resolveBlob(env: ClipboardEnvironment): typeof Blob | undefined {
  return env.BlobCtor ?? (typeof Blob !== 'undefined' ? Blob : undefined);
}

function resolveFile(env: ClipboardEnvironment): typeof File | undefined {
  return env.FileCtor ?? (typeof File !== 'undefined' ? File : undefined);
}

async function readBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') return blob.text();
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('blob read failed'));
    reader.readAsText(blob);
  });
}

function imageExtension(mime: string): string {
  const subtype = (mime.split('/')[1] ?? '').split('+')[0].toLowerCase();
  if (subtype === 'jpeg') return 'jpg';
  return subtype || 'png';
}

/**
 * Turn clipboard items (text/html, text/plain, image/*) into a paste payload.
 * Returns null when no usable flavour was found.
 */
export async function payloadFromClipboardItems(
  items: readonly ClipboardItemLike[],
  env: ClipboardEnvironment = {},
): Promise<ClipboardPayload | null> {
  const FileCtor = resolveFile(env);
  const payload: ClipboardPayload = {};
  let hasAnything = false;
  for (const item of items) {
    for (const type of item.types ?? []) {
      let blob: Blob;
      try {
        blob = await item.getType(type);
      } catch {
        continue;
      }
      if (type === 'text/html') {
        try {
          payload.html = await readBlobText(blob);
          hasAnything = true;
        } catch {
          // Ignore an unreadable flavour and keep the others.
        }
      } else if (type === 'text/plain') {
        try {
          payload.text = await readBlobText(blob);
          hasAnything = true;
        } catch {
          // Ignore an unreadable flavour and keep the others.
        }
      } else if (type.startsWith('image/') && FileCtor) {
        try {
          const file = new FileCtor([blob], `clipboard-image.${imageExtension(type)}`, { type });
          payload.files = [...(payload.files ?? []), file];
          hasAnything = true;
        } catch {
          // Skip files the environment cannot construct.
        }
      }
    }
  }
  return hasAnything ? payload : null;
}

/**
 * Read the system clipboard: rich items first (`read()`), then plain text
 * (`readText()`). Returns null when neither API is available or permitted.
 */
export async function readClipboardPayload(
  env: ClipboardEnvironment = {},
): Promise<ClipboardPayload | null> {
  const clipboard = resolveClipboard(env);
  if (!clipboard) return null;
  if (typeof clipboard.read === 'function') {
    try {
      const items = await clipboard.read();
      const payload = await payloadFromClipboardItems(items, env);
      if (payload) return payload;
    } catch {
      // Permission denied / unsupported: fall through to readText.
    }
  }
  if (typeof clipboard.readText === 'function') {
    try {
      const text = await clipboard.readText();
      return { text };
    } catch {
      // Both clipboard reads failed; report unavailable to the caller.
    }
  }
  return null;
}

interface PasteDataLike {
  files: ArrayLike<File>;
  items: ArrayLike<unknown>;
  getData(type: string): string;
  setData(type: string, value: string): void;
  clearData(): void;
}

function createPasteData(
  payload: ClipboardPayload,
  env: ClipboardEnvironment,
): PasteDataLike {
  const DataTransferCtor =
    env.DataTransferCtor ?? (typeof DataTransfer !== 'undefined' ? DataTransfer : undefined);
  const files = payload.files ?? [];
  if (DataTransferCtor) {
    try {
      const transfer = new DataTransferCtor();
      if (payload.html !== undefined) transfer.setData('text/html', payload.html);
      if (payload.text !== undefined) transfer.setData('text/plain', payload.text);
      for (const file of files) transfer.items.add(file);
      return transfer as unknown as PasteDataLike;
    } catch {
      // Fall through to the minimal carrier below.
    }
  }
  return {
    files,
    items: files.map((file) => ({ kind: 'file', getAsFile: () => file })),
    getData: (type: string) => {
      if (type === 'text/html') return payload.html ?? '';
      if (type === 'text/plain' || type === 'Text') return payload.text ?? '';
      return '';
    },
    setData: () => {},
    clearData: () => {},
  };
}

function payloadHasContent(payload: ClipboardPayload): boolean {
  return (
    (payload.text?.length ?? 0) > 0 ||
    (payload.html?.length ?? 0) > 0 ||
    (payload.files?.length ?? 0) > 0
  );
}

/**
 * Dispatch a synthetic `paste` event carrying the payload on the editor DOM.
 * ProseMirror's paste listener reads `event.clipboardData` and runs the same
 * pipeline as a native Ctrl+V.
 */
export function dispatchClipboardPaste(
  view: EditorView,
  payload: ClipboardPayload,
  env: ClipboardEnvironment = {},
): boolean {
  if (!payloadHasContent(payload)) return false;
  const doc = resolveDocument(env);
  if (!doc) return false;
  const data = createPasteData(payload, env);
  const ClipboardEventCtor =
    env.ClipboardEventCtor ?? (typeof ClipboardEvent !== 'undefined' ? ClipboardEvent : undefined);
  const EventCtor = env.EventCtor ?? (typeof Event !== 'undefined' ? Event : undefined);
  let event: Event | null = null;
  if (ClipboardEventCtor) {
    try {
      event = new ClipboardEventCtor('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: data as unknown as DataTransfer,
      });
    } catch {
      event = null;
    }
  }
  if (!event && EventCtor) {
    event = new EventCtor('paste', { bubbles: true, cancelable: true });
  }
  if (!event) return false;
  try {
    Object.defineProperty(event, 'clipboardData', { value: data, configurable: true });
  } catch {
    // The constructor already attached clipboardData.
  }
  try {
    view.focus();
  } catch {
    // Focus is best-effort in non-browser environments.
  }
  view.dom.dispatchEvent(event);
  return true;
}

/**
 * Paste from the system clipboard via the context menu.
 *
 * 'empty' means the clipboard is readable but carries no text/html/file;
 * 'unavailable' means every read path (Clipboard API and legacy paste
 * command) failed, so the caller can show a hint to use Ctrl+V.
 */
export async function pasteFromSystemClipboard(
  view: EditorView,
  env: ClipboardEnvironment = {},
): Promise<PasteOutcome> {
  const payload = await readClipboardPayload(env);
  if (payload) {
    if (!payloadHasContent(payload)) return 'empty';
    return dispatchClipboardPaste(view, payload, env) ? 'pasted' : 'unavailable';
  }
  const doc = resolveDocument(env);
  if (doc && typeof doc.execCommand === 'function') {
    try {
      view.focus();
      if (doc.execCommand('paste')) return 'pasted';
    } catch {
      // Legacy paste command unsupported; fall through to unavailable.
    }
  }
  return 'unavailable';
}

async function writeClipboardPayload(
  payload: { html: string; text: string },
  env: ClipboardEnvironment,
): Promise<boolean> {
  const clipboard = resolveClipboard(env);
  if (!clipboard) return false;
  const BlobCtor = resolveBlob(env);
  const ClipboardItemCtor =
    env.ClipboardItemCtor ??
    (typeof ClipboardItem !== 'undefined' ? ClipboardItem : undefined);
  if (clipboard.write && ClipboardItemCtor && BlobCtor) {
    try {
      const data: Record<string, Blob> = {
        'text/plain': new BlobCtor([payload.text], { type: 'text/plain' }),
      };
      if (payload.html.length > 0) {
        data['text/html'] = new BlobCtor([payload.html], { type: 'text/html' });
      }
      await clipboard.write([new ClipboardItemCtor(data)]);
      return true;
    } catch {
      // Rich write failed (permissions / unsupported type): try plain text.
    }
  }
  if (clipboard.writeText) {
    try {
      await clipboard.writeText(payload.text);
      return true;
    } catch {
      // Plain write also failed.
    }
  }
  return false;
}

/**
 * Copy or cut the current selection.
 *
 * The browser's own copy/cut command is preferred because ProseMirror handles
 * it with its rich clipboard serializer and an undoable cut transaction. On
 * failure the selection is serialized through the view and written with the
 * Clipboard API; a cut only deletes after the write succeeded.
 */
export async function copySelectionToClipboard(
  view: EditorView,
  command: ClipboardCommand,
  env: ClipboardEnvironment = {},
): Promise<boolean> {
  if (view.state.selection.empty) return false;
  try {
    view.focus();
  } catch {
    // Focus is best-effort outside a live browser view.
  }
  const doc = resolveDocument(env);
  if (doc && typeof doc.execCommand === 'function') {
    try {
      if (doc.execCommand(command)) return true;
    } catch {
      // Fall through to the Clipboard API fallback.
    }
  }
  let html = '';
  let text = '';
  try {
    const slice = view.state.selection.content();
    const serialized = view.serializeForClipboard(slice);
    html = serialized.dom.innerHTML;
    text = serialized.text;
  } catch {
    return false;
  }
  const wrote = await writeClipboardPayload({ html, text }, env);
  if (!wrote) return false;
  if (command === 'cut') {
    view.dispatch(
      view.state.tr.deleteSelection().scrollIntoView().setMeta('uiEvent', 'cut'),
    );
  }
  return true;
}
