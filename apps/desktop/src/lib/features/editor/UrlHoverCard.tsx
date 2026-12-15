import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { normalizeEditedExternalUrl } from './externalLink';

interface Props {
  /** Currently saved external URL for the hovered link. */
  url: string;
  /** Read-only shares show the plain URL and never enter edit mode. */
  readonly: boolean;
  /** Open a URL in the system browser. */
  onOpen: (url: string) => void;
  /** Persist a normalized new URL; returns false when the link could not be updated. */
  onSave: (nextUrl: string) => boolean;
  /** Notify the editor that the inline URL editor opened or closed. */
  onEditingChange: (editing: boolean) => void;
  /** Return focus to the editor after Enter / Escape settles the edit. */
  onFocusEditor: () => void;
}

/** Keep the Enter that ends a WebKit IME composition from committing. */
const COMPOSITION_GRACE_MS = 50;
const INVALID_URL_MESSAGE = '请输入有效的网址（以 http://、https:// 或 mailto: 开头）';
const SAVE_FAILED_MESSAGE = '无法更新链接，请重试';

type CommitMode = 'enter' | 'blur';

/**
 * Content of the external-link hover card, placed inside the Editor's
 * `.hover-card` wrapper.
 *
 * Display mode shows the URL as a clickable button that switches to an
 * in-place input (prefilled, focused and fully selected). Enter / blur commit,
 * Escape cancels, and the ↗ button opens the current (or newly saved) URL.
 */
export default function UrlHoverCard({
  url,
  readonly,
  onOpen,
  onSave,
  onEditingChange,
  onFocusEditor,
}: Props) {
  const input = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const ignoreEnterUntil = useRef(0);
  const editingRef = useRef(false);
  const readonlyRef = useRef(readonly);
  readonlyRef.current = readonly;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(url);
  const [error, setError] = useState<string | null>(null);

  useLayoutEffect(() => {
    if (!editing) return;
    const element = input.current;
    if (!element) return;
    element.focus();
    element.select();
  }, [editing]);

  // If a collab session turns read-only while the input is open, render the
  // plain URL and release the editor's edit hold instead of stranding the card.
  useLayoutEffect(() => {
    if (readonly && editingRef.current) endEdit();
  }, [readonly]);

  function beginEdit(): void {
    if (readonly || editingRef.current) return;
    editingRef.current = true;
    setDraft(url);
    setError(null);
    setEditing(true);
    onEditingChange(true);
  }

  /** Leave edit mode; does not touch focus or the document. */
  function endEdit(): void {
    if (!editingRef.current) return;
    editingRef.current = false;
    setEditing(false);
    setError(null);
    onEditingChange(false);
  }

  /**
   * Try to settle the edit. Returns `true` when edit mode was exited (valid
   * save, unchanged URL, empty input, or any blur abandon).
   */
  function commit(mode: CommitMode): boolean {
    if (!editingRef.current) return true;
    if (readonlyRef.current) {
      endEdit();
      return true;
    }
    const normalized = normalizeEditedExternalUrl(draft);
    if (normalized === null) {
      if (draft.trim() === '') {
        // Empty input cancels the edit (inline-rename behaviour).
        endEdit();
        return true;
      }
      if (mode === 'blur') {
        endEdit();
        return true;
      }
      setError(INVALID_URL_MESSAGE);
      return false;
    }
    if (normalized === url) {
      // Unchanged: leave edit mode without a transaction.
      endEdit();
      return true;
    }
    if (!onSave(normalized)) {
      if (mode === 'blur') {
        endEdit();
        return true;
      }
      setError(SAVE_FAILED_MESSAGE);
      return false;
    }
    endEdit();
    return true;
  }

  function handleKeydown(event: KeyboardEvent<HTMLInputElement>): void {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (composing.current || Date.now() < ignoreEnterUntil.current) return;
      if (commit('enter')) onFocusEditor();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (editingRef.current) endEdit();
      onFocusEditor();
    }
  }

  function handleOpenClick(event: { preventDefault(): void; stopPropagation(): void }): void {
    event.preventDefault();
    event.stopPropagation();
    if (!editingRef.current) {
      onOpen(url);
      return;
    }
    const normalized = normalizeEditedExternalUrl(draft);
    if (normalized === null) {
      if (draft.trim() === '') {
        endEdit();
        return;
      }
      setError(INVALID_URL_MESSAGE);
      return;
    }
    if (normalized !== url) {
      if (!onSave(normalized)) {
        setError(SAVE_FAILED_MESSAGE);
        return;
      }
    }
    endEdit();
    onOpen(normalized);
  }

  let urlControl;
  if (readonly) {
    urlControl = (
      <span className="znote-url-text" role="tooltip">
        {url}
      </span>
    );
  } else if (editing) {
    urlControl = (
      <input
        ref={input}
        className="znote-url-text znote-url-input"
        type="text"
        value={draft}
        aria-label="链接地址"
        aria-invalid={error !== null ? true : undefined}
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          setDraft(event.currentTarget.value);
          if (error !== null) setError(null);
        }}
        onKeyDown={handleKeydown}
        onBlur={() => {
          commit('blur');
        }}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={() => {
          composing.current = false;
          ignoreEnterUntil.current = Date.now() + COMPOSITION_GRACE_MS;
        }}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onContextMenu={(event) => event.stopPropagation()}
      />
    );
  } else {
    urlControl = (
      <button
        type="button"
        className="znote-url-text znote-url-edit"
        aria-label="编辑链接地址"
        title="点击编辑链接地址"
        onClick={(event) => {
          event.stopPropagation();
          beginEdit();
        }}
      >
        {url}
      </button>
    );
  }

  return (
    <>
      <div className="znote-url-row">
        {urlControl}
        <button
          type="button"
          className="znote-url-open"
          aria-label="在浏览器中打开"
          title="在浏览器中打开"
          onMouseDown={(event) => event.preventDefault()}
          onClick={handleOpenClick}
        >
          ↗
        </button>
      </div>
      {error !== null && (
        <p className="znote-url-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}
