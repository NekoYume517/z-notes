import { useEffect, useRef, useState } from 'react';
import Dialog from '../../components/Dialog';
import { resolvePromptConfig } from '../../components/promptDialog';
import { buildConfirmConfig } from '../explorer/confirm';
import NoteTypeBadge from './NoteTypeBadge';
import { NOTE_TYPE_META, NOTE_TYPE_ORDER, type NoteType } from './types';
import { planSwitch, switchConfirmLabel, type SwitchBlock, type SwitchWarning } from './switchPlan';

interface Props {
  type: NoteType;
  blocks?: readonly SwitchBlock[];
  onchange?: (to: NoteType, warning: SwitchWarning | null) => void;
}

export default function NoteTypeMenu({ type, blocks = [], onchange }: Props) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<{ to: NoteType; warning: SwitchWarning } | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const decisionFor = (target: NoteType) => planSwitch(target, type, blocks);

  useEffect(() => {
    if (!open) return;
    function dismiss(event: PointerEvent) {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  function choose(target: NoteType) {
    const decision = decisionFor(target);
    setOpen(false);
    trigger.current?.focus();
    if (target === type || !decision.allowed) return;
    if (decision.requiresConfirmation && decision.warning) {
      setPending({ to: target, warning: decision.warning });
    } else onchange?.(target, null);
  }

  function confirm() {
    if (pending) onchange?.(pending.to, pending.warning);
    setPending(null);
  }

  return (
    <div className="note-type-menu" ref={menu} onKeyDown={event => {
      if (event.key === 'Escape' && open) {
        event.preventDefault();
        setOpen(false);
        trigger.current?.focus();
      }
    }}>
      <button ref={trigger} type="button" className="note-type-trigger" aria-haspopup="menu"
        aria-expanded={open} onClick={() => setOpen(!open)}>
        <NoteTypeBadge type={type} /><span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="note-type-list" role="menu" aria-label="笔记类型">
          {NOTE_TYPE_ORDER.map(option => (
            <button key={option} className="note-type-option" role="menuitemradio" type="button"
              disabled={!decisionFor(option).allowed} aria-checked={option === type} onClick={() => choose(option)}>
              {NOTE_TYPE_META[option].label}
              <small>{NOTE_TYPE_META[option].description}</small>
            </button>
          ))}
        </div>
      )}
      {pending && (
        <Dialog config={resolvePromptConfig(buildConfirmConfig(pending.warning.message, switchConfirmLabel(pending.to)))}
          onconfirm={confirm} oncancel={() => setPending(null)} />
      )}
    </div>
  );
}
