import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef } from 'react';
import { Editor, editorDocToMarkdown, markdownToEditorDoc, type EditorHandle } from '../editor/host';
import type { CollabRoomConfig } from '../collab/collabSession';

/** Commands the share page needs from the lazy editor chunk. */
export interface ShareEditorApi {
  /** Fold a remote Markdown body into the live editor without remounting it. */
  applyRemoteMarkdown(markdown: string): void;
}

interface Props {
  /** Markdown the editor starts with; later changes arrive via the ref. */
  initialMarkdown: string;
  /** Called with the serialized Markdown after every local edit transaction. */
  onLocalChange: (markdown: string) => void;
  /**
   * The online-presence room for this share visitor (`presenceOnly: true`).
   * A `read` role locks the surface/toolbar (read-only links) while still
   * showing other people's cursors and broadcasting this reader's position.
   */
  presenceRoom?: CollabRoomConfig | null;
  /** Called once after the editor mounted (the page flushes buffered text). */
  onready?: () => void;
  /** The room's live presence list (TTL-pruned by the room itself). */
  onpresence?: (people: Array<{ id: number; name: string; color: string }>) => void;
  /** Maps Markdown `assets/<name>` references to the share attachment route. */
  resolveAssetUrl?: (href: string | null | undefined) => string | null;
}

/**
 * The rich-text editor used by the share page.
 *
 * Kept in its own module so it can be loaded with `React.lazy`: importing it
 * pulls in ProseMirror, markdown-it and the editor schema (a large chunk) and
 * must never be part of the first-paint bundle.
 */
const ShareEditorSurface = forwardRef<ShareEditorApi, Props>(function ShareEditorSurface(
  { initialMarkdown, onLocalChange, presenceRoom, onready, onpresence, resolveAssetUrl },
  ref,
) {
  const inner = useRef<EditorHandle>(null);
  const readyRef = useRef(onready);
  readyRef.current = onready;
  // The parser is intentionally only consulted for the starting document; a
  // later remote body is folded in through the editor's own remap path.
  const initialDoc = useMemo(() => markdownToEditorDoc(initialMarkdown).doc, []);
  useImperativeHandle(
    ref,
    () => ({
      applyRemoteMarkdown(markdown: string) {
        const next = markdownToEditorDoc(markdown).doc;
        inner.current?.applyRemoteDocument(next);
      },
    }),
    [],
  );
  useEffect(() => {
    // Let the page fold in any remote frame that arrived while this lazy chunk
    // was loading (a no-op when the text still matches).
    readyRef.current?.();
  }, []);
  return (
    <Editor
      ref={inner}
      initialDoc={initialDoc}
      ariaLabel="笔记正文"
      onchange={(doc) => onLocalChange(editorDocToMarkdown(doc).markdown)}
      collab={presenceRoom ?? null}
      onpresence={onpresence}
      resolveAssetUrl={resolveAssetUrl}
    />
  );
});

export default ShareEditorSurface;
