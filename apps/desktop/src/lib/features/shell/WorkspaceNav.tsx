import Glyph from '../../design/Glyph';
import type { IconName } from '../../design/icon/icons';

export type WorkspaceTab = 'home' | 'browse' | 'search' | 'trash' | 'settings';

interface Props {
  tab: WorkspaceTab;
  onselect: (tab: WorkspaceTab) => void;
  /** Create a blank note in 默认 and open it straight in the editor. */
  onquicknew: () => void;
}

const TABS: ReadonlyArray<{ id: WorkspaceTab; label: string; icon: IconName }> = [
  { id: 'home', label: '首页', icon: 'home' },
  { id: 'browse', label: '浏览', icon: 'folder' },
  { id: 'search', label: '搜索', icon: 'search' },
  { id: 'trash', label: '回收站', icon: 'trash' },
  { id: 'settings', label: '设置', icon: 'settings' },
];

/**
 * Left-most functional rail. Each entry is a persistent workspace tab: the
 * shell keeps every tab's DOM mounted, so switching away and back never resets
 * the directory position, search query, or the editor session.
 */
export default function WorkspaceNav({ tab, onselect, onquicknew }: Props) {
  return (
    <nav className="workspace-rail" aria-label="功能分区">
      <div className="rail-tabs">
        <button
          type="button"
          className="rail-tab rail-quick"
          data-action="quick-new"
          aria-label="快速新建"
          title="快速新建（在默认文件夹新建一篇空笔记）"
          onClick={onquicknew}
        >
          <Glyph name="file-add" size={20} />
          <span>快速新建</span>
        </button>
        {TABS.map((item) => {
          const active = item.id === tab;
          return (
            <button
              key={item.id}
              type="button"
              className={'rail-tab' + (active ? ' active' : '')}
              data-tab={item.id}
              aria-label={item.label}
              aria-current={active ? 'page' : undefined}
              title={item.label}
              onClick={() => onselect(item.id)}
            >
              <Glyph name={item.icon} size={20} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
