import { useEffect, useState, type FocusEvent as ReactFocusEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';

import Glyph from '../../design/Glyph';
import type { IconName } from '../../design/icon/icons';

export type WorkspaceTab = 'home' | 'browse' | 'search' | 'trash' | 'settings';

interface Props {
  tab: WorkspaceTab;
  onselect: (tab: WorkspaceTab) => void;
  /** Create a blank note in 默认 and open it straight in the editor. */
  onquicknew: () => void;
  /** Whether the rail shows its labels in a wide strip form. */
  expanded: boolean;
  /** Flip between the compact icon rail and the expanded strip rail. */
  ontoggle: () => void;
  /** Expanded rail width in CSS pixels (ignored while compact). */
  railwidth?: number;
  /** True while the rail's edge splitter is dragging (disables width transition). */
  dragging?: boolean;
  /** Email / display name of the signed-in account; null while signed out. */
  accountname?: string | null;
  /** Whether an account is signed in; false renders the 离线使用 entry. */
  accountsignedin?: boolean;
  /** Sign the account out from the footer row (opens the login gate again). */
  onlogout?: () => void;
  /** Open the login gate / account settings from the offline entry. */
  onopenaccount?: () => void;
}

const TABS: ReadonlyArray<{ id: WorkspaceTab; label: string; icon: IconName }> = [
  { id: 'home', label: '首页', icon: 'home' },
  { id: 'browse', label: '浏览', icon: 'folder' },
  { id: 'search', label: '搜索', icon: 'search' },
  { id: 'trash', label: '回收站', icon: 'trash' },
  { id: 'settings', label: '设置', icon: 'settings' },
];

interface RailTip {
  label: string;
  left: number;
  top: number;
}

/**
 * Left-most functional rail. Each entry is a persistent workspace tab: the
 * shell keeps every tab's DOM mounted, so switching away and back never resets
 * the directory position, search query, or the editor session.
 *
 * The rail has two forms: the compact icon rail (default) hides the labels and
 * shows them in a floating tooltip on hover/focus; the hamburger toggle at the
 * top-left expands the rail into a strip with a "收起文字" row and labels to
 * the right of each icon. In the expanded form the rail's right edge is a
 * Shell Splitter, so the parent owns the width and the drag state.
 */
export default function WorkspaceNav({
  tab,
  onselect,
  onquicknew,
  expanded,
  ontoggle,
  railwidth,
  dragging = false,
  accountname = null,
  accountsignedin = false,
  onlogout,
  onopenaccount,
}: Props) {
  const [tip, setTip] = useState<RailTip | null>(null);

  function showTip(
    event: ReactMouseEvent<HTMLButtonElement> | ReactFocusEvent<HTMLButtonElement>,
    label: string,
    always = false,
  ): void {
    // Labels are already visible in the expanded strip; tooltips only serve
    // the compact icon rail (or an icon-only control such as logout).
    if (expanded && !always) return;
    const rect = event.currentTarget.getBoundingClientRect();
    setTip({ label, left: rect.right + 10, top: rect.top + rect.height / 2 });
  }

  function hideTip(): void {
    setTip((current) => (current === null ? current : null));
  }

  // A tooltip left over from the compact rail must never linger once expanded.
  useEffect(() => {
    if (expanded) setTip(null);
  }, [expanded]);

  const toggleLabel = expanded ? '收起文字' : '展开功能栏';
  const accountLabel = accountsignedin ? (accountname ?? '').trim() || '已登录' : '离线使用';

  return (
    <nav
      className={
        'workspace-rail' +
        (expanded ? ' expanded' : '') +
        (dragging ? ' dragging' : '')
      }
      data-expanded={expanded ? 'true' : 'false'}
      style={expanded && railwidth !== undefined ? { width: `${railwidth}px` } : undefined}
      aria-label="功能分区"
    >
      <div className="rail-header">
        <button
          type="button"
          className="rail-toggle"
          data-action="rail-toggle"
          aria-label={toggleLabel}
          aria-expanded={expanded}
          onClickCapture={() => setTip(null)}
          onClick={ontoggle}
          onMouseEnter={(event) => showTip(event, toggleLabel)}
          onMouseLeave={hideTip}
          onFocus={(event) => showTip(event, toggleLabel)}
          onBlur={hideTip}
        >
          <Glyph name="menu" size={20} />
          <span>收起文字</span>
        </button>
      </div>
      <div className="rail-tabs">
        <button
          type="button"
          className="rail-tab rail-quick"
          data-action="quick-new"
          aria-label="快速新建"
          onClickCapture={() => setTip(null)}
          onClick={onquicknew}
          onMouseEnter={(event) => showTip(event, '快速新建')}
          onMouseLeave={hideTip}
          onFocus={(event) => showTip(event, '快速新建')}
          onBlur={hideTip}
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
              onClickCapture={() => setTip(null)}
              onClick={() => onselect(item.id)}
              onMouseEnter={(event) => showTip(event, item.label)}
              onMouseLeave={hideTip}
              onFocus={(event) => showTip(event, item.label)}
              onBlur={hideTip}
            >
              <Glyph name={item.icon} size={20} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>
      {accountsignedin ? (
        <div className="rail-account" data-account="signed-in">
          <span className="rail-account-name">
            <Glyph name="user" size={20} />
            <span>{accountLabel}</span>
          </span>
          <button
            type="button"
            className="rail-account-logout"
            data-action="logout"
            aria-label="退出登录"
            onClickCapture={() => setTip(null)}
            onClick={onlogout}
            onMouseEnter={(event) => showTip(event, '退出登录', true)}
            onMouseLeave={hideTip}
            onFocus={(event) => showTip(event, '退出登录', true)}
            onBlur={hideTip}
          >
            <Glyph name="logout" size={20} />
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="rail-account rail-account-offline"
          data-account="offline"
          data-action="account"
          aria-label="离线使用"
          onClickCapture={() => setTip(null)}
          onClick={onopenaccount}
          onMouseEnter={(event) => showTip(event, '离线使用')}
          onMouseLeave={hideTip}
          onFocus={(event) => showTip(event, '离线使用')}
          onBlur={hideTip}
        >
          <Glyph name="user" size={20} />
          <span className="rail-account-label">离线使用</span>
        </button>
      )}
      {tip !== null &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="rail-tooltip"
            role="tooltip"
            style={{ left: `${tip.left}px`, top: `${tip.top}px` }}
          >
            {tip.label}
          </div>,
          document.body,
        )}
    </nav>
  );
}
