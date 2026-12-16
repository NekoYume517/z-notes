import { Fragment, useEffect, useLayoutEffect, useRef, useState, type DragEvent as ReactDragEvent } from 'react';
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
  /** File-manager mode only: whether the checkbox multi-select mode is on. */
  multiSelect?: boolean;
  onToggleMultiSelect?: () => void;
  /**
   * Drag-and-drop onto an ancestor crumb: move the dragged rows into that
   * folder (`null` = root). The current crumb is not a drop target.
   */
  onDropCrumb?: (target: number | null) => void;
}

/** A crumb kept on screen briefly while it fades out after navigating away. */
interface LeavingCrumb {
  key: string;
  crumb: ExplorerCrumb;
}

const ENTER_MS = 200;
const EXIT_MS = 160;
const EASE_OUT = 'cubic-bezier(0.16, 1, 0.3, 1)';

function crumbKey(crumb: ExplorerCrumb): string {
  return crumb.id === null ? 'root' : String(crumb.id);
}

function sameCrumbs(a: readonly ExplorerCrumb[], b: readonly ExplorerCrumb[]): boolean {
  return a.length === b.length && a.every((item, index) => crumbKey(item) === crumbKey(b[index]));
}

function reducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

function canAnimate(element: HTMLElement | null): element is HTMLElement {
  return !!element && typeof element.animate === 'function';
}

function playEnter(element: HTMLElement | null): void {
  if (!canAnimate(element)) {
    return;
  }
  element.animate(
    [
      { opacity: 0, translate: '8px 0' },
      { opacity: 1, translate: '0 0' },
    ],
    { duration: ENTER_MS, easing: EASE_OUT },
  );
}

/**
 * File-manager header: icon navigation controls, an editable breadcrumb and a
 * single icon toggle between the folder form and the full directory tree.
 *
 * The gray address bar itself never animates. Only the items that differ
 * between two paths move: new crumbs (and their `>` separator) slide/fade in,
 * removed crumbs stay on screen as `data-crumb-motion="exit"` ghosts for a
 * moment, fade out and are then dropped from the DOM.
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
  multiSelect = false,
  onToggleMultiSelect,
  onDropCrumb,
}: Props) {
  const current = crumbs[crumbs.length - 1] ?? { id: null, title: '主目录' };
  const currentId = current.id;
  const [editing, setEditing] = useState(false);

  const navRef = useRef<HTMLElement>(null);
  /** Crumb (by key) currently highlighted as the active drop target. */
  const [dropKey, setDropKey] = useState<string | null>(null);
  const dropRef = useRef<string | null>(null);
  function setDropCrumb(key: string | null): void {
    if (dropRef.current === key) return;
    dropRef.current = key;
    setDropKey(key);
  }
  /** Highlight an ancestor crumb while rows are dragged over it. */
  function crumbDragProps(crumb: ExplorerCrumb, last: boolean) {
    if (!onDropCrumb || last) return {};
    const key = crumbKey(crumb);
    return {
      onDragOver: (event: ReactDragEvent<HTMLElement>) => {
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
        setDropCrumb(key);
      },
      onDragEnter: (event: ReactDragEvent<HTMLElement>) => {
        event.preventDefault();
        setDropCrumb(key);
      },
      onDragLeave: (event: ReactDragEvent<HTMLElement>) => {
        const related = event.relatedTarget;
        if (related instanceof Node && event.currentTarget.contains(related)) return;
        if (dropRef.current === key) setDropCrumb(null);
      },
      onDrop: (event: ReactDragEvent<HTMLElement>) => {
        event.preventDefault();
        event.stopPropagation();
        setDropCrumb(null);
        onDropCrumb(crumb.id);
      },
    };
  }
  /** The path that was on screen at the previous render (layout effect). */
  const shownRef = useRef<ExplorerCrumb[] | null>(null);
  /** Crumb keys currently waiting to play their enter animation. */
  const enterRef = useRef<Set<string>>(new Set());
  /** Ghosts fade out on their own timers; they are not React state so the
      per-crumb timer callbacks below can prune them without re-rendering the
      whole header (or dropping a freshly added ghost of the same key). */
  const leavingRef = useRef<LeavingCrumb[]>([]);
  /** How many leading crumbs of the current path are already on screen. */
  const [sharedCount, setSharedCount] = useState<number>(0);
  const [, setLeavingVersion] = useState(0);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    setEditing(false);
  }, [currentId]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();
    };
  }, []);

  function setLeaving(next: LeavingCrumb[]): void {
    leavingRef.current = next;
    setLeavingVersion((version) => version + 1);
  }

  useLayoutEffect(() => {
    const previous = shownRef.current;
    shownRef.current = crumbs.map((crumb) => ({ ...crumb }));
    if (previous === null || sameCrumbs(previous, crumbs)) {
      return;
    }
    // Longest common prefix by crumb id. Crumbs after it leave (ghosts) and
    // new crumbs after it enter; the shared prefix (including the root) and
    // the gray bar itself stay put.
    let shared = 0;
    while (
      shared < previous.length &&
      shared < crumbs.length &&
      crumbKey(previous[shared]) === crumbKey(crumbs[shared])
    ) {
      shared += 1;
    }
    const removed: LeavingCrumb[] = previous.slice(shared).map((crumb) => ({
      key: crumbKey(crumb),
      crumb,
    }));
    const entering = new Set<string>();
    for (let index = shared; index < crumbs.length; index += 1) {
      entering.add(crumbKey(crumbs[index]));
    }

    const timers = timersRef.current;
    timers.forEach((timer) => clearTimeout(timer));
    timers.clear();

    if (reducedMotion()) {
      enterRef.current.clear();
      setSharedCount(crumbs.length);
      setLeaving([]);
      return;
    }
    enterRef.current = entering;
    setSharedCount(shared);
    setLeaving(removed);
    removed.forEach((item) => {
      const timer = setTimeout(() => {
        timers.delete(item.key);
        const next = leavingRef.current.filter((entry) => entry !== item);
        if (next.length !== leavingRef.current.length) {
          setLeaving(next);
        }
      }, EXIT_MS);
      timers.set(item.key, timer);
    });
  }, [crumbs]);

  // Play the per-item animations after the DOM has the new crumbs / ghosts.
  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav || reducedMotion()) {
      enterRef.current = new Set();
      return;
    }
    const entering = enterRef.current;
    if (entering.size > 0) {
      entering.forEach((key) => {
        playEnter(nav.querySelector<HTMLElement>(`[data-crumb-id="crumb-${key}"]`));
        playEnter(nav.querySelector<HTMLElement>(`[data-crumb-id="sep-${key}"]`));
      });
      enterRef.current = new Set();
    }
    nav.querySelectorAll<HTMLElement>('[data-crumb-motion="exit"]').forEach((element) => {
      if (!canAnimate(element) || element.dataset.crumbAnimated === '1') {
        return;
      }
      element.dataset.crumbAnimated = '1';
      element.animate(
        [
          { opacity: 1, translate: '0 0' },
          { opacity: 0, translate: '6px 0' },
        ],
        { duration: EXIT_MS, easing: EASE_OUT, fill: 'forwards' },
      );
    });
  });

  function renderCrumbBody(crumb: ExplorerCrumb, last: boolean, entering: boolean) {
    const id = `${crumbKey(crumb)}`;
    const motion = entering ? { 'data-crumb-motion': 'enter' } : {};
    if (last && crumb.id === null) {
      return (
        <span
          className="crumb current static"
          aria-current="location"
          data-crumb-id={`crumb-${id}`}
          {...motion}
        >
          {crumb.title}
        </span>
      );
    }
    if (last && editing) {
      return (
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
      );
    }
    return (
      <button
        type="button"
        className={
          (last ? 'crumb current' : 'crumb') +
          (!last && dropKey === crumbKey(crumb) ? ' drop-target' : '')
        }
        aria-current={last ? 'location' : undefined}
        data-crumb-id={`crumb-${id}`}
        {...motion}
        {...crumbDragProps(crumb, last)}
        title={last ? '点击编辑当前文件夹名称' : `返回「${crumb.title}」`}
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
    );
  }

  function renderCrumb(crumb: ExplorerCrumb, index: number, entering: boolean) {
    const last = index === crumbs.length - 1;
    const key = crumbKey(crumb);
    return (
      <Fragment key={key}>
        {index > 0 && (
          <span
            className="crumb-sep"
            aria-hidden="true"
            data-crumb-id={`sep-${key}`}
            {...(entering ? { 'data-crumb-motion': 'enter' } : {})}
          >
            &gt;
          </span>
        )}
        {renderCrumbBody(crumb, last, entering)}
      </Fragment>
    );
  }

  const settled = sharedCount > crumbs.length ? crumbs.length : sharedCount;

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
          <nav className="dir-path explorer-breadcrumb" aria-label="当前路径" ref={navRef}>
            {crumbs.slice(0, settled).map((crumb, index) => renderCrumb(crumb, index, false))}
            {leavingRef.current.map((item) => (
              <Fragment key={`exit-${item.key}`}>
                <span className="crumb-sep" aria-hidden="true" data-crumb-motion="exit">
                  &gt;
                </span>
                <span className="crumb ghost" aria-hidden="true" data-crumb-motion="exit">
                  {item.crumb.title}
                </span>
              </Fragment>
            ))}
            {crumbs.slice(settled).map((crumb, offset) => renderCrumb(crumb, settled + offset, true))}
          </nav>
        </>
      ) : (
        <strong className="explorer-title">全部目录</strong>
      )}
      <div className="toolbar-actions">
        {browseMode === 'directory' && onToggleMultiSelect && (
          <button
            type="button"
            className={'multi-select-toggle' + (multiSelect ? ' active' : '')}
            aria-pressed={multiSelect}
            aria-label={multiSelect ? '退出多选模式' : '进入多选模式'}
            title={multiSelect ? '退出多选模式' : '进入多选模式'}
            onClick={onToggleMultiSelect}
          >
            <Glyph name="select" size={16} />
          </button>
        )}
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
