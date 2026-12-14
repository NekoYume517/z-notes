import { NOTE_TYPE_META, type NoteType } from './types';
import './noteTypes.css';

export default function NoteTypeBadge({ type, showLabel = true }: { type: NoteType; showLabel?: boolean }) {
  const meta = NOTE_TYPE_META[type];
  return (
    <span className="note-type-badge" data-type={meta.type} title={meta.description}>
      <span className="note-type-glyph" aria-hidden="true">{meta.glyph}</span>
      {showLabel && <span>{meta.label}</span>}
    </span>
  );
}
