import { useState } from 'react';
import type { NoteBlockDto } from '../../ipc/bindings';
import type { NoteTypeApi } from './api';
import NoteTypeMenu from './NoteTypeMenu';
import type { SwitchWarning } from './switchPlan';
import type { NoteType } from './types';

interface Props {
  api: NoteTypeApi;
  dbPath: string;
  noteId: number;
  initialType: NoteType;
  initialBlocks: NoteBlockDto[];
}

export default function NoteTypeMenuHarness({ api, dbPath, noteId, initialType, initialBlocks }: Props) {
  const [type, setType] = useState(initialType);
  const [blocks, setBlocks] = useState(initialBlocks);
  const [warning, setWarning] = useState('');

  async function change(to: NoteType, warning: SwitchWarning | null) {
    const result = await api.setNoteType(dbPath, noteId, to);
    setType(result.to);
    setBlocks(result.note.blocks);
    setWarning(result.warnings[0]?.message ?? warning?.message ?? '');
  }

  return (
    <>
      <NoteTypeMenu type={type} blocks={blocks} onchange={change} />
      <span data-testid="content">{blocks.map(block => block.content).join('|')}</span>
      <span data-testid="warning">{warning}</span>
    </>
  );
}
