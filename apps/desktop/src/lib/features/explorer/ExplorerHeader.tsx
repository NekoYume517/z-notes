import { Fragment, useEffect, useState, type CSSProperties } from 'react';
import Glyph from '../../design/Glyph';
import InlineRename from '../../components/InlineRename';
import type { BrowseMode } from './browseMode';

export interface ExplorerCrumb {
  id: number | null;
  title: string;
}

interface Props {
  browseMode: BrowseMode;
  canGoBack: boolean;
  canGoForward: boolean;
  canGoUp: boolean;
  crumbs: ExplorerCrumb[];
  onBack: () => void;
  onForward: () => void;
  onUp: () => void;
  onNavigate: (id: number | null) => void;
  onRenameCurrent: (title: string) => void;
  onNewFolder: () => void;
  onNewNote: () => void;
  onModeChange: (mode: BrowseMode) => void;
}

/**
 * File-manager header: icon navigation controls, an editable breadcrumb and a
 * single icon toggle between the folder form and the full directory tree.
 */
export default function ExplorerHeader({
  browseMode,
  canGoBack,
  canGoForward,
  canGoUp,
  crumbs,
  onBack,
  onForward,
  onUp,
  onNavigate,
  onRenameCurrent,
  onNewFolder,
  onNewNote,
  onModeChange,
}: Props) {
  const current = crumbs[crumbs.length - 1] ?? { id: null, title: '主目录' };
  const currentId = current.id;
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    setEditing(false);
  }, [currentId]);

  return (
    <div className={'toolbar' + (browseMode === 'directory' ? ' directory' : '')}>
      {browseMode === 'directory' ? (
        <>
          <div className="dir-nav" role="group" aria-label="目录导航">
            <button
              type="button"
              className="dir-nav-btn dir-back"
              aria-label="后退"
              title="后退"
              disabled={!canGoBack}
              onClick={onBack}
            >
              <Glyph name="arrow-left" size={16} />
            </button>
            <button
              type="button"
              className="dir-nav-btn dir-forward"
              aria-label="前进"
              title="前进"
              disabled={!canGoForward}
              onClick={onForward}
            >
              <Glyph name="arrow-right" size={16} />
            </button>
            <button
              type="button"
              className="dir-nav-btn dir-up"
              aria-label="上一级文件夹"
              title="上一级文件夹"
              disabled={!canGoUp}
              onClick={onUp}
            >
              <Glyph name="arrow-up" size={16} />
            </button>
          </div>
          <nav className="dir-path explorer-breadcrumb" aria-label="当前路径">
            {crumbs.map((crumb, index) => {
              const last = index === crumbs.length - 1;
              const key = crumb.id ?? `root-${index}`;
              const strength =
                crumbs.length <= 1
                  ? 100
                  : Math.round(40 + (index / (crumbs.length - 1)) * 60);
              const crumbStyle = { '--crumb-strength': `${strength}%` } as CSSProperties;
              const separator =
                index > 0 ? (
                  <span className="crumb-sep" aria-hidden="true">
                    &gt;
                  </span>
                ) : null;
              if (last && crumb.id === null) {
                return (
                  <Fragment key={key}>
                    {separator}
                    <span
                      className="crumb current static"
                      style={crumbStyle}
                      aria-current="location"
                    >
                      {crumb.title}
                    </span>
                  </Fragment>
                );
              }
              if (last && editing) {
                return (
                  <Fragment key={key}>
                    {separator}
                    <InlineRename
                      initialValue={crumb.title}
                      ariaLabel="重命名当前文件夹"
                      className="breadcrumb-rename"
                      onCommit={(title) => {
                        setEditing(false);
                        onRenameCurrent(title);
                      }}
                      onCancel={() => setEditing(false)}
                    />
                  </Fragment>
                );
              }
              return (
                <Fragment key={key}>
                  {separator}
                  <button
                    type="button"
                    className={last ? 'crumb current' : 'crumb'}
                    style={crumbStyle}
                    aria-current={last ? 'location' : undefined}
                    title={
                      last
                        ? '点击编辑当前文件夹名称'
                        : `返回「${crumb.title}」`
                    }
                    onClick={() => {
                      if (last) {
                        if (crumb.id !== null) setEditing(true);
                        return;
                      }
                      setEditing(false);
                      onNavigate(crumb.id);
                    }}
                  >
                    {crumb.title}
                  </button>
                </Fragment>
              );
            })}
          </nav>
        </>
      ) : (
        <strong className="explorer-title">全部目录</strong>
      )}
      <div className="toolbar-actions">
        <button
          type="button"
          className="browse-mode-toggle"
          data-mode={browseMode}
          aria-label={browseMode === 'tree' ? '切换到文件夹形式' : '切换到树状结构'}
          title={browseMode === 'tree' ? '切换到文件夹形式' : '切换到树状结构'}
          onClick={() => onModeChange(browseMode === 'tree' ? 'directory' : 'tree')}
        >
          <Glyph name={browseMode === 'tree' ? 'folder' : 'tree'} size={16} />
        </button>
        <button type="button" title="新建文件夹" aria-label="新建文件夹" onClick={onNewFolder}>
          <Glyph name="folder-add" />
        </button>
        <button type="button" title="新建笔记" aria-label="新建笔记" onClick={onNewNote}>
          <Glyph name="plus" />
        </button>
      </div>
    </div>
  );
}
