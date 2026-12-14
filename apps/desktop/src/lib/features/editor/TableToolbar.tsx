import './TableToolbar.css';
import { TABLE_COMMANDS, type TableCommandId } from './tableBar';

interface Props {
  left: number;
  top: number;
  oncommand: (id: TableCommandId) => void;
}

export default function TableToolbar({ left, top, oncommand }: Props) {
  let previousGroup: string | null = null;
  return (
    <div
      className="znote-table-toolbar"
      data-table-toolbar
      role="toolbar"
      aria-label="表格操作"
      style={{ left, top }}
      onMouseDown={(event) => event.preventDefault()}
    >
      {TABLE_COMMANDS.map((cmd) => {
        const separator = previousGroup !== null && previousGroup !== cmd.group;
        previousGroup = cmd.group;
        return (
          <span className="znote-table-toolbar-item" key={cmd.id}>
            {separator && <span className="znote-table-sep" aria-hidden="true" />}
            <button
              type="button"
              className={'znote-table-btn' + (cmd.danger ? ' danger' : '')}
              data-table-action={cmd.id}
              aria-label={cmd.title}
              title={cmd.title}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => oncommand(cmd.id)}
            >
              {cmd.label}
            </button>
          </span>
        );
      })}
    </div>
  );
}
