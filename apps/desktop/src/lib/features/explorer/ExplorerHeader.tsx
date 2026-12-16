import Glyph from '../../design/Glyph';
import type { BrowseMode } from './browseMode';

interface Props {
  browseMode: BrowseMode;
  canGoBack: boolean;
  dirPath: string;
  onBack: () => void;
  onNewFolder: () => void;
  onNewNote: () => void;
  onModeChange: (mode: BrowseMode) => void;
}

/** Toolbar and browse-mode switch above the explorer listing. */
export default function ExplorerHeader({
  browseMode,
  canGoBack,
  dirPath,
  onBack,
  onNewFolder,
  onNewNote,
  onModeChange,
}: Props) {
  return (
    <>
      <div className="toolbar">
        {browseMode === 'directory' ? (
          <button
            type="button"
            className="dir-back"
            aria-label="返回上一个目录"
            title="返回上一个目录"
            disabled={!canGoBack}
            onClick={onBack}
          >
            <Glyph name="chevron-left" size={15} />
            <span>返回上一个目录</span>
          </button>
        ) : (
          <strong className="explorer-title">全部目录</strong>
        )}
        <button title="新建文件夹" aria-label="新建文件夹" onClick={onNewFolder}>
          <Glyph name="folder" />
        </button>
        <button title="新建笔记" aria-label="新建笔记" onClick={onNewNote}>
          <Glyph name="plus" />
        </button>
      </div>
      <div className="browse-subhead">
        <div className="browse-mode-switch" role="group" aria-label="浏览模式">
          <button
            type="button"
            aria-pressed={browseMode === 'tree'}
            className={browseMode === 'tree' ? 'active' : ''}
            onClick={() => onModeChange('tree')}
          >
            目录树
          </button>
          <button
            type="button"
            aria-pressed={browseMode === 'directory'}
            className={browseMode === 'directory' ? 'active' : ''}
            onClick={() => onModeChange('directory')}
          >
            文件管理
          </button>
        </div>
        {browseMode === 'directory' && (
          <span className="dir-path" title={dirPath}>
            {dirPath}
          </span>
        )}
      </div>
    </>
  );
}
