import { useImperativeHandle, useLayoutEffect, useRef, useState, type Ref, type ReactNode } from 'react';
import type { Node as PMNode } from 'prosemirror-model';
import { createSourceSession } from './session';
import { SEARCH_TRUNCATION_HINT, dismissLargeDocNotice, isLargeDocNoticeDismissed, largeDocMessage, type DocSize } from '../large-doc';
import SourceEditor from './SourceEditor';
import './SourceMode.css';

export interface SourceHandle {
  toggleSource(): Promise<void>;
  exitSourceNow(): void;
  currentMarkdown(): string | null;
  sourceDirty(): boolean;
}

interface Props {
  ref?: Ref<SourceHandle>;
  doc: PMNode;
  onDocChange?: (doc: PMNode) => void;
  onDraftChange?: (doc: PMNode) => void;
  rich?: ReactNode;
  ariaLabel?: string;
  initialSource?: boolean;
  initialMarkdown?: string;
  originalMarkdown?: string;
  largeDoc?: { noteId: number; size: DocSize } | null;
  onModeChange?: (source: boolean) => void;
  onBeforeExit?: () => boolean | Promise<boolean>;
  confirmRichSwitch?: () => boolean | Promise<boolean>;
}

const DRAFT_DEBOUNCE_MS = 300;

export default function SourceMode({ ref, doc, rich, ariaLabel = '编辑器', initialSource, initialMarkdown, originalMarkdown,
  largeDoc = null, onModeChange, onBeforeExit, confirmRichSwitch, onDraftChange, onDocChange }: Props) {
  const [session] = useState(createSourceSession);
  const [dismissed, dismiss] = useState(false);
  const [entered, setEntered] = useState('');
  const [, render] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const alive = useRef(false);
  const sourceMode = session.mode === 'source';
  const issues = session.issues;
  const missingOriginal = issues.some(issue => issue.kind === 'missing_original');
  const conversionIssues = issues.filter(issue => issue.kind !== 'missing_original');

  function enterSource(text?: string) {
    const result = text !== undefined ? session.enterMarkdown(text) :
      originalMarkdown === undefined ? session.enter(doc) : session.enter(doc, originalMarkdown);
    setEntered(result.markdown);
    render(n => n + 1);
    onModeChange?.(true);
  }
  function exitSource(forceParse: boolean, discard = false) {
    if (session.mode !== 'source') return;
    clearTimeout(timer.current);
    if (discard || (largeDoc && !forceParse)) session.cancel();
    else {
      const result = session.exit(forceParse);
      if (result.doc !== null) onDocChange?.(result.doc);
    }
    render(n => n + 1);
    onModeChange?.(false);
  }
  function handleInput(next: string) {
    session.update(next);
    render(n => n + 1);
    if (!onDraftChange) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (session.mode === 'source') onDraftChange?.(largeDoc ? doc : session.preview());
    }, DRAFT_DEBOUNCE_MS);
  }
  async function confirmRichText() {
    if (!largeDoc) return true;
    if (confirmRichSwitch) return confirmRichSwitch();
    return window.confirm(largeDocMessage('huge', largeDoc.size) + '。切换到富文本需要解析全文，可能短暂卡顿。确定切换吗？');
  }
  async function requestExit(displayed = false) {
    if (displayed) session.acceptDisplayed();
    else if (!(await confirmRichText())) return;
    const allowed = (await onBeforeExit?.()) ?? true;
    if (!allowed || !alive.current || session.mode !== 'source') return;
    if (displayed) exitSource(false);
    else exitSource(largeDoc !== null);
  }
  async function toggle() {
    if (session.mode === 'source') await requestExit();
    else enterSource();
  }
  useImperativeHandle(ref, () => ({
    toggleSource: toggle,
    exitSourceNow(): void { if (session.mode === 'source') exitSource(false); },
    currentMarkdown(): string | null { return session.mode === 'source' ? session.markdown : null; },
    sourceDirty(): boolean { return session.dirty; },
  }));
  useLayoutEffect(() => {
    alive.current = true;
    if (initialSource && session.mode !== 'source') enterSource(initialMarkdown);
    return () => { alive.current = false; clearTimeout(timer.current); };
  }, []);

  if (!sourceMode && rich === false) return null;
  return <div className="source-mode">
    {sourceMode && missingOriginal && <div className="original-warning" role="status">
      没有可直接对照的原始内容，源码中的符号和空行可能已被整理过，退出时内容可能随之改变。
      {session.markdown === entered && <>
        <button data-action="keep-original" onClick={() => exitSource(false, true)}>保留原文退出</button>
        <button data-action="save-displayed" onClick={() => void requestExit(true)}>按显示内容保存</button>
      </>}
    </div>}
    {largeDoc && !dismissed && !isLargeDocNoticeDismissed(largeDoc.noteId) &&
      <div className="large-doc-notice" role="status">{largeDocMessage('huge', largeDoc.size)}，已自动切换到源码模式。{SEARCH_TRUNCATION_HINT}
        <button onClick={() => { dismissLargeDocNotice(largeDoc.noteId); dismiss(true); }}>忽略</button>
      </div>}
    {rich !== false && <div role="toolbar" aria-label="视图切换">
      <button className="toggle" aria-pressed={sourceMode} onClick={toggle}>{sourceMode ? '富文本' : '源码'}</button>
    </div>}
    {sourceMode ? <SourceEditor value={session.markdown} issues={conversionIssues} oninput={handleInput}
      ariaLabel={ariaLabel + ' · Markdown 源码'} /> : rich ?? <p>没有可显示的编辑器</p>}
  </div>;
}
