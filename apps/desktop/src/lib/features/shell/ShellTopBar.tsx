import { Fragment } from 'react';
import type { Node as PMNode } from 'prosemirror-model';
import Glyph from '../../design/Glyph';
import AvatarStack from '../../components/AvatarStack';
import type { NoteDto } from '../../ipc/bindings';
import type { WorkspaceTab } from './WorkspaceNav';
import type { WorkspaceNavigation } from './navigation';

export interface ShellTopBarProps {
  narrow: boolean;
  heading: string;
  vaultPath: string;
  editorVisible: boolean;
  activeNote: NoteDto | null;
  currentDoc: PMNode | null;
  navigation: WorkspaceNavigation;
  breadcrumbs: () => Array<{ id: number; title: string }>;
  creating: boolean;
  collaborators: Array<{ id: number; name: string; color: string }>;
  switchTab: (tab: WorkspaceTab) => void;
  openCommands: () => void;
  toggleFocus: () => void;
  newNote: () => void;
  /** Whether the right-hand AI assistant column is open. */
  aiOpen: boolean;
  toggleAi: () => void;
}

export default function ShellTopBar({
  narrow,
  heading,
  vaultPath,
  editorVisible,
  activeNote,
  currentDoc,
  navigation,
  breadcrumbs,
  creating,
  collaborators,
  switchTab,
  openCommands,
  toggleFocus,
  newNote,
  aiOpen,
  toggleAi,
}: ShellTopBarProps) {
  return (
    <header className={'shell-toolbar' + (narrow ? ' narrow' : '')}>
      <div className="toolbar-left">
        <div className="shell-brand">
          <button
            className="brand-mark"
            aria-label="返回首页"
            title="首页"
            onClick={() => switchTab('home')}
          >
            Z
          </button>
          {!narrow && (
            <span className="brand-name" title={vaultPath || 'Z-Notes'}>
              Z-Notes
            </span>
          )}
        </div>
        <nav className="breadcrumbs" aria-label="位置">
          <span className="crumb crumb-current">{heading}</span>
          {editorVisible && activeNote && (
            <>
              {breadcrumbs().map((folder) => (
                <Fragment key={folder.id}>
                  <span className="crumb-sep" aria-hidden="true">/</span>
                  <span className="crumb">{folder.title}</span>
                </Fragment>
              ))}
              <span className="crumb-sep" aria-hidden="true">/</span>
              <span className="crumb crumb-current" title={activeNote.node.title}>
                {activeNote.node.title || '未命名'}
              </span>
            </>
          )}
        </nav>
      </div>
      <div className="toolbar-actions">
        {!narrow && (
          <button
            className="tool"
            title="命令面板 (Ctrl+Shift+P)"
            aria-label="命令面板"
            onClick={() => openCommands()}
          >
            <Glyph name="command" />
          </button>
        )}
        {editorVisible && activeNote && currentDoc && (
          <button
            className="tool"
            title={navigation.focused ? '显示中间栏 (Esc)' : '隐藏中间栏'}
            aria-label="隐藏中间栏"
            aria-pressed={navigation.focused}
            onClick={() => toggleFocus()}
          >
            <Glyph name="focus" />
          </button>
        )}
        <button
          className="tool"
          title={aiOpen ? '收起 AI 助手' : '打开 AI 助手'}
          aria-label="AI 助手"
          aria-pressed={aiOpen}
          onClick={() => toggleAi()}
        >
          <Glyph name="ai" />
        </button>
        <button
          className="new-note-button"
          aria-label="新建笔记"
          disabled={creating}
          onClick={() => newNote()}
          title="新建笔记"
        >
          <Glyph name="plus" size={16} />
          <span className="new-note-label">新建</span>
        </button>
        {!!collaborators.length && editorVisible && <AvatarStack people={collaborators} />}
      </div>
    </header>
  );
}
