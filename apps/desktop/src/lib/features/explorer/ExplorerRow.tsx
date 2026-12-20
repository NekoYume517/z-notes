import type { CSSProperties, DragEvent, MouseEvent } from 'react';
import Glyph from '../../design/Glyph';
import InlineRename from '../../components/InlineRename';
import type { TreeEntryDto } from '../../ipc/bindings';
import type { BrowseMode } from './browseMode';
import type { DropZone } from './dnd';
import type { TreeGuide } from './treeLogic';
import type { RowPresence } from './presenceMap';
import ExplorerPresenceMarker from './ExplorerPresenceMarker';
import { formatNodeTime } from './nodeTime';

interface Props {
  entry: TreeEntryDto;
  browseMode: BrowseMode;
  chosen: boolean;
  editing: boolean;
  dragging: boolean;
  expanded: boolean;
  showBadge: boolean;
  dragBadge: number;
  dropZone: DropZone | 'root' | null;
  guides: TreeGuide[] | undefined;
  dragTransform: (id: number) => string;
  hasChildren: (id: number) => boolean;
  onSelect: (entry: TreeEntryDto, event: MouseEvent) => void;
  startRename: (entry: TreeEntryDto) => void;
  commitRename: (id: number, title: string) => void;
  cancelRename: (id: number) => void;
  onMenu: (entry: TreeEntryDto, event: MouseEvent) => void;
  onToggle: (id: number) => void;
  newFolderIn: (parent: number | null) => Promise<void>;
  run: (task: Promise<void>) => void;
  onCreateNoteInFolder: (id: number) => void;
  onselectnote?: (noteId: number) => void;
  enterDirectory: (id: number) => void;
  onDragStart: (entry: TreeEntryDto, event: DragEvent) => void;
  onDragEnd: () => void;
  /** True in file-manager multi-select mode: rows show checkboxes. */
  multiSelect?: boolean;
  /** Other devices of the same account viewing this note (or notes inside a folder). */
  presence?: RowPresence | null;
}

/** One row of the explorer tree or the file-manager listing. */
export default function ExplorerRow({
  entry,
  browseMode,
  chosen,
  editing,
  dragging,
  expanded,
  showBadge,
  dragBadge,
  dropZone,
  guides,
  dragTransform,
  hasChildren,
  onSelect,
  startRename,
  commitRename,
  cancelRename,
  onMenu,
  onToggle,
  newFolderIn,
  run,
  onCreateNoteInFolder,
  onselectnote,
  enterDirectory,
  onDragStart,
  onDragEnd,
  multiSelect = false,
  presence = null,
}: Props) {
  const { node, depth } = entry;
  const folder = node.node_type === 'folder';
  const directory = browseMode === 'directory';
  const context = (event: MouseEvent) => onMenu(entry, event);
  const created = directory ? formatNodeTime(node.created_at) : '';
  const updated = directory ? formatNodeTime(node.updated_at) : '';

  return (
    <li
      role="treeitem"
      data-node={node.id}
      aria-level={depth + 1}
      aria-expanded={folder && browseMode === 'tree' ? expanded : undefined}
      aria-selected={chosen}
      draggable={!editing}
      className={[
        'row',
        directory && 'directory-row',
        chosen && 'selected',
        editing && 'editing',
        dragging && 'dragging',
        dropZone && 'drop-' + dropZone,
      ]
        .filter(Boolean)
        .join(' ')}
      style={{
        paddingLeft: directory ? undefined : depth * 18,
        '--indent': `${depth * 18}px`,
        transform: dragTransform(entry.node.id),
      } as CSSProperties}
      onContextMenu={(e) => {
        if ((e.target as HTMLElement).closest('input')) {
          return;
        }
        if ((e.target as HTMLElement).closest('.row-presence')) {
          return;
        }
        context(e);
      }}
      onClick={(e) => {
        // Directory (file-manager) mode: the whole row is the click target —
        // name, dates, trailing blank space — so clicking anywhere non-
        // interactive behaves like clicking the label (open the note / enter
        // the folder / toggle the multi-selection). Buttons (row actions,
        // quick-create), the checkbox and the rename input keep their own
        // behaviour and stop the bubbling themselves.
        if (!directory || editing) return;
        const target = e.target as HTMLElement;
        if (target.closest('.actions, input')) return;
        // Other buttons (row actions, quick-create, toggle) act on their own;
        // the label button deliberately bubbles here so the row handles it once.
        if (target.closest('button') && !target.closest('button.label')) return;
        onSelect(entry, e);
      }}
      onDoubleClick={(e) => {
        if (editing) {
          return;
        }
        // In multi-select mode a double click only toggles like a single
        // click: rows never open or enter folders.
        if (multiSelect) {
          e.preventDefault();
          return;
        }
        if ((e.target as HTMLElement).closest('.actions, .toggle, input, .row-presence')) {
          return;
        }
        if (directory) {
          e.preventDefault();
          if (folder) enterDirectory(node.id);
          // Only real notes open in the editor: `get_note` rejects any other
          // node type with `note <id> not found`, so an unknown/legacy row
          // must not trigger a failing open.
          else if (node.node_type === 'note') onselectnote?.(node.id);
          return;
        }
        e.preventDefault();
        startRename(entry);
      }}
      onDragStart={(e) => {
        if (editing) {
          e.preventDefault();
          return;
        }
        onDragStart(entry, e);
      }}
      onDragEnd={() => {
        onDragEnd();
      }}
    >
      {presence && <ExplorerPresenceMarker rowId={node.id} presence={presence} />}
      {showBadge && (
        <span className="drag-badge" aria-hidden="true">
          {dragBadge}
        </span>
      )}
      {!directory && depth > 0 && (
        <span className="guides" aria-hidden="true">
          {guides?.map((g) => (
            <span key={g.x} className="guide" style={{ left: g.x }} />
          ))}
          <span className="elbow" style={{ left: (depth - 1) * 18 + 9 }} />
        </span>
      )}
      {!directory &&
        (folder && hasChildren(node.id) ? (
          <button
            className="toggle"
            aria-expanded={expanded}
            aria-label={expanded ? '折叠' : '展开'}
            onClick={() => {
              onToggle(node.id);
            }}
          >
            <Glyph name="chevron-right" size={12} />
          </button>
        ) : (
          <span className="toggle-spacer" />
        ))}
      {editing ? (
        <div className={'label editing' + (chosen ? ' selected' : '')}>
          <span className="icon" aria-hidden="true">
            <Glyph name={folder ? 'folder' : 'file'} size={16} />
          </span>
          <InlineRename
            key={node.id}
            initialValue={node.title || '未命名'}
            ariaLabel={`重命名${folder ? '文件夹' : '笔记'}「${node.title || '未命名'}」`}
            onCommit={(title) => commitRename(node.id, title)}
            onCancel={() => cancelRename(node.id)}
          />
        </div>
      ) : (
        <button
          className={'label' + (chosen ? ' selected' : '')}
          aria-checked={directory && multiSelect ? chosen : undefined}
          onClick={(e) => {
            // In directory mode the row <li> handles the click so clicking the
            // label and clicking the rest of the row run the exact same
            // path (and once); the label stays a real button for keyboard
            // Enter/Space focus.
            if (directory) return;
            onSelect(entry, e);
          }}
        >
          {directory && (
            <span
              className={'row-check' + (chosen ? ' checked' : '')}
              aria-hidden="true"
            >
              <Glyph name="check" size={11} />
            </span>
          )}
          <span className="icon" aria-hidden="true">
            <Glyph name={folder ? 'folder' : 'file'} size={16} />
          </span>
          <span className="title">{node.title || '未命名'}</span>
        </button>
      )}
      {directory && (
        <>
          <span className="cell-date cell-created" title={created}>
            {created}
          </span>
          <span className="cell-date cell-updated" title={updated}>
            {updated}
          </span>
        </>
      )}
      <span className="actions">
        {folder && (
          <>
            <button
              title="在此文件夹新建文件夹"
              aria-label={`在「${node.title || '未命名'}」中新建文件夹`}
              onClick={(event) => {
                event.stopPropagation();
                run(newFolderIn(node.id));
              }}
            >
              <Glyph name="folder-add" size={16} />
            </button>
            <button
              title="在此文件夹新建笔记"
              aria-label={`在「${node.title || '未命名'}」中新建笔记`}
              onClick={(event) => {
                event.stopPropagation();
                onCreateNoteInFolder(node.id);
              }}
            >
              <Glyph name="file-add" size={16} />
            </button>
          </>
        )}
        <button
          aria-label={'更多操作：' + (node.title || '未命名')}
          aria-haspopup="menu"
          onClick={context}
        >
          <Glyph name="more" size={18} />
        </button>
      </span>
    </li>
  );
}
