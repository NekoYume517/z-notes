import Glyph from '../../design/Glyph';
import './SelectionToolbar.css';
import { FLOATING_COMMANDS, type FloatingCommandId } from './floatingToolbar';

interface Props {
  left: number;
  top: number;
  active: Record<string, boolean>;
  oncommand: (id: FloatingCommandId) => void;
}
export default function SelectionToolbar({ left, top, active, oncommand }: Props) {
  return (
    <div
      className="znote-floating"
      data-floating-toolbar
      role="toolbar"
      aria-label="选中文字格式"
      style={{ left, top }}
    >
      {FLOATING_COMMANDS.map((cmd) => (
        <button
          key={cmd.id}
          type="button"
          className={'znote-float-btn' + (active[cmd.id] ? ' pressed' : '')}
          data-role={cmd.id}
          aria-label={cmd.label}
          aria-pressed={!!active[cmd.id]}
          title={cmd.label}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => oncommand(cmd.id)}
        >
          <Glyph name={cmd.icon} />
        </button>
      ))}
    </div>
  );
}
