/**
 * Format toolbar presentation.
 *
 * Renders the docked/floating toolbar wrapper (move grip, tool groups, overflow
 * trigger, optional comment group and resize strip). All state lives in the
 * editor session; this component only keeps the DOM contract in one place.
 */
import {
  Fragment,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import Glyph from '../../design/Glyph';
import type { IconName } from '../../design/icon/icons';
import type { ToolbarOrientation, ToolbarPosition } from './toolbarPosition';
import { toolbarDisabledReason, type ToolbarGroup, type ToolbarItem } from './toolbarConfig';

interface Props {
  groups: ToolbarGroup[];
  groupHasVisible: boolean[];
  hiddenToolKeys: ReadonlySet<IconName>;
  hasHiddenTools: boolean;
  anyVisibleGroup: boolean;
  orientation: ToolbarOrientation;
  position: ToolbarPosition | null;
  renderedWidth: number | null;
  height: number | null;
  overflowOpen: boolean;
  readonly: boolean;
  showComments: boolean;
  comments: () => ReactNode;
  wrapRef: (node: HTMLDivElement | null) => void;
  onHandlePointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onHandlePointerMove: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onHandlePointerUp: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onHandlePointerCancel: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onHandleDoubleClick: () => void;
  onHandleKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  onOverflowClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onResizePointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onResizePointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  onResizePointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  onResizePointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
  onResizeDoubleClick: () => void;
  onResizeKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
}

export default function EditorToolbar({
  groups,
  groupHasVisible,
  hiddenToolKeys,
  hasHiddenTools,
  anyVisibleGroup,
  orientation,
  position,
  renderedWidth,
  height,
  overflowOpen,
  readonly,
  showComments,
  comments,
  wrapRef,
  onHandlePointerDown,
  onHandlePointerMove,
  onHandlePointerUp,
  onHandlePointerCancel,
  onHandleDoubleClick,
  onHandleKeyDown,
  onOverflowClick,
  onResizePointerDown,
  onResizePointerMove,
  onResizePointerUp,
  onResizePointerCancel,
  onResizeDoubleClick,
  onResizeKeyDown,
}: Props) {
  function tool(item: ToolbarItem | undefined, collapsed = false) {
    if (!item) return null;
    const pressed = item.active?.() === true;
    const unavailable = item.disabled?.() === true;
    const reason = unavailable ? toolbarDisabledReason(item) : undefined;
    const label = reason ? `${item.label}（${reason}）` : item.label;
    return (
      <button
        type="button"
        key={item.key}
        className={
          'znote-tool' + (pressed ? ' pressed' : '') + (collapsed ? ' collapsed' : '')
        }
        data-role={item.key}
        aria-label={item.label}
        title={label}
        aria-pressed={item.active ? pressed : undefined}
        aria-hidden={collapsed || undefined}
        tabIndex={collapsed ? -1 : undefined}
        disabled={readonly || unavailable}
        onClick={() => item.run()}
      >
        <Glyph name={item.key} />
      </button>
    );
  }

  return (
    <div
      className={
        'znote-toolbar-wrap' +
        (orientation === 'vertical' ? ' vertical' : '') +
        (position ? ' floating' : '')
      }
      style={
        position ||
        renderedWidth !== null ||
        (height !== null && orientation === 'vertical')
          ? {
              ...(position ? { left: position.left, top: position.top } : {}),
              ...(renderedWidth !== null
                ? { width: renderedWidth }
                : {}),
              ...(height !== null && orientation === 'vertical'
                ? { height }
                : {}),
            }
          : undefined
      }
      ref={wrapRef}
    >
      <button
        type="button"
        className="znote-toolbar-handle"
        aria-label="移动格式工具栏"
        title="拖动移动工具栏，双击回到顶部"
        onPointerDown={onHandlePointerDown}
        onPointerMove={onHandlePointerMove}
        onPointerUp={onHandlePointerUp}
        onPointerCancel={onHandlePointerCancel}
        onDoubleClick={onHandleDoubleClick}
        onKeyDown={onHandleKeyDown}
      >
        <Glyph name="grip" />
      </button>
      <div
        className={'znote-toolbar' + (orientation === 'vertical' ? ' vertical' : '')}
        role="toolbar"
        aria-label="格式工具栏"
        aria-orientation={orientation}
      >
        {groups.map((group, groupIndex) => {
          const hasVisible = groupHasVisible[groupIndex];
          const showSeparator =
            hasVisible && groupHasVisible.slice(0, groupIndex).some(Boolean);
          return (
            <Fragment key={group.label}>
              {groupIndex > 0 && (
                <span
                  className={'znote-toolbar-sep' + (showSeparator ? '' : ' collapsed')}
                  aria-hidden="true"
                />
              )}
              <div className="znote-tool-group" role="group" aria-label={group.label}>
                {group.items.map((item) => tool(item, hiddenToolKeys.has(item.key)))}
              </div>
            </Fragment>
          );
        })}
        <span
          className={
            'znote-toolbar-sep' +
            (hasHiddenTools && anyVisibleGroup ? '' : ' collapsed')
          }
          aria-hidden="true"
        />
        <div
          className="znote-tool-group znote-toolbar-overflow-group"
          role={hasHiddenTools ? 'group' : undefined}
          aria-label={hasHiddenTools ? '更多' : undefined}
          aria-hidden={hasHiddenTools ? undefined : true}
        >
          <button
            type="button"
            className={
              'znote-tool znote-toolbar-overflow' +
              (overflowOpen ? ' open' : '') +
              (hasHiddenTools ? '' : ' collapsed')
            }
            data-role="overflow"
            aria-haspopup="menu"
            aria-expanded={overflowOpen}
            aria-label="更多工具"
            title="更多工具"
            aria-hidden={!hasHiddenTools || undefined}
            tabIndex={hasHiddenTools ? undefined : -1}
            disabled={readonly}
            onClick={onOverflowClick}
          >
            <Glyph name="more" />
          </button>
        </div>
        {showComments && (
          <>
            <span
              className={
                'znote-toolbar-sep' +
                (anyVisibleGroup || hasHiddenTools ? '' : ' collapsed')
              }
              aria-hidden="true"
            />
            <div className="znote-tool-group" role="group" aria-label="评论">
              {comments()}
            </div>
          </>
        )}
      </div>
      <div
        className="znote-toolbar-resize"
        role="separator"
        aria-orientation={orientation === 'vertical' ? 'horizontal' : 'vertical'}
        aria-label={
          orientation === 'vertical' ? '调整格式工具栏高度' : '调整格式工具栏宽度'
        }
        title={
          orientation === 'vertical'
            ? '上下拖动调整高度，向右上角拖动恢复横排，双击恢复自适应高度'
            : '左右拖动调整宽度，向下拖动切换竖排，双击恢复自适应'
        }
        tabIndex={0}
        onPointerDown={onResizePointerDown}
        onPointerMove={onResizePointerMove}
        onPointerUp={onResizePointerUp}
        onPointerCancel={onResizePointerCancel}
        onDoubleClick={onResizeDoubleClick}
        onKeyDown={onResizeKeyDown}
      />
    </div>
  );
}
