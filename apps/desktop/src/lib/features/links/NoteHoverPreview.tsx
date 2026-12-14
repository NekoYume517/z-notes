import { useEffect, useState } from 'react';
import { linksApi, type LinksApi, type NotePreview } from './linksApi';
import { loadPreview, previewExcerptLabel } from './preview';

interface Props {
  dbPath: string;
  noteId?: number | null;
  title?: string | null;
  api?: LinksApi;
}

export default function NoteHoverPreview({ dbPath, noteId, title, api = linksApi }: Props) {
  const [preview, setPreview] = useState<NotePreview | null>();
  useEffect(() => {
    let active = true;
    setPreview(undefined);
    const pending = title?.trim()
      ? loadPreview(api, dbPath, { kind: 'title', title })
      : noteId != null ? loadPreview(api, dbPath, { kind: 'id', noteId }) : Promise.resolve(null);
    void pending.then(result => {
      if (active) setPreview(result);
    });
    return () => { active = false; };
  }, [api, dbPath, noteId, title]);

  if (preview === null) return null;
  return (
    <div className="hover-card" role="tooltip">
      {preview ? <><strong className="title">{preview.title}</strong><small>{previewExcerptLabel(preview)}</small></> : '加载预览…'}
    </div>
  );
}
