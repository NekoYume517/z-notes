import Glyph from '../../design/Glyph';
import type { BrowseMode } from './browseMode';

interface Props {
  browseMode: BrowseMode;
  onNewFolder: () => void;
  onNewNote: () => void;
}

/** Empty-listing placeholder with quick create actions. */
export default function ExplorerEmpty({ browseMode, onNewFolder, onNewNote }: Props) {
  return (
    <div className="browse-empty">
      <p>{browseMode === 'directory' ? '这个目录还没有文件夹或笔记' : '还没有文件夹或笔记'}</p>
      <div className="browse-empty-actions">
        <button className="folder-empty" onClick={onNewFolder}>
          <Glyph name="plus" size={15} />
          新建文件夹
        </button>
        <button className="folder-empty" onClick={onNewNote}>
          <Glyph name="plus" size={15} />
          新建笔记
        </button>
      </div>
    </div>
  );
}
