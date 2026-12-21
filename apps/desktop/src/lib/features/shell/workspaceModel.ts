import type { WorkspaceTab } from './WorkspaceNav';

export const TAB_LABELS: Record<WorkspaceTab, string> = {
  home: '首页',
  browse: '浏览',
  search: '搜索',
  trash: '回收站',
  settings: '设置',
};

export function isContentTab(tab: WorkspaceTab): boolean {
  return tab === 'home' || tab === 'browse' || tab === 'search';
}

/** Left-rail tab order used to pick the direction of the content transition. */
const TAB_ORDER: readonly WorkspaceTab[] = ['home', 'browse', 'search', 'trash', 'settings'];

/**
 * Direction for the right-hand content animation when moving between rail
 * tabs: moving to a later tab enters from the right, moving back enters from
 * the left. Returns null for the active tab itself.
 */
export function tabSwitchDirection(
  from: WorkspaceTab,
  to: WorkspaceTab,
): 'forward' | 'backward' | null {
  if (from === to) return null;
  return TAB_ORDER.indexOf(to) > TAB_ORDER.indexOf(from) ? 'forward' : 'backward';
}

/**
 * Note id to hand off when leaving Home for Browse: if a note is open in
 * Home's split editor, Browse keeps that editor open and asks the explorer to
 * reveal the note. Returns null for every other tab transition, or when Home
 * has no open note.
 */
export function homeToBrowseHandoff(
  from: WorkspaceTab,
  to: WorkspaceTab,
  homeEditorOpen: boolean,
  activeNoteId: number | null,
  showedNoteId: number | null,
): number | null {
  if (from !== 'home' || to !== 'browse' || !homeEditorOpen) return null;
  if (showedNoteId === null) return null;
  return activeNoteId ?? showedNoteId;
}

export type EditorHostModule = typeof import('../editor/host');
// Type-only derivations keep the shell free of static source/outline imports
// (the lazy-entry tests treat even a type import as a coupling).
export type OutlineItem = ReturnType<EditorHostModule['outlineOf']>[number];
export type WordCount = ReturnType<EditorHostModule['countDocument']>;
export type DetailTab = 'outline' | 'backlinks' | 'tags' | 'metadata' | 'history';
export const DETAIL_STORAGE_KEY = 'znotes.layout.detail';
export const DETAIL_TABS: ReadonlyArray<{ id: DetailTab; label: string }> = [
  { id: 'outline', label: '大纲' },
  { id: 'backlinks', label: '反链' },
  { id: 'tags', label: '标签' },
  { id: 'metadata', label: '属性' },
  { id: 'history', label: '历史' },
];

export interface DetailPreference {
  collapsed: boolean;
}

export function readDetailPreference(): DetailPreference | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(DETAIL_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const collapsed = (parsed as Record<string, unknown>).collapsed;
    return typeof collapsed === 'boolean' ? { collapsed } : null;
  } catch {
    return null;
  }
}

export function writeDetailPreference(collapsed: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(DETAIL_STORAGE_KEY, JSON.stringify({ collapsed }));
  } catch {
    // Storage may be unavailable; the in-memory state still applies.
  }
}

export const EMPTY_COUNT: WordCount = {
  characters: 0,
  words: 0,
  cjkCharacters: 0,
  latinWords: 0,
  codeCharacters: 0,
  codeWords: 0,
};

export interface SyncDocUpdatePayload {
  doc_id: string;
  note_id: number | null;
  /**
   * Realtime `note-text` updates carry the new body and its server revision
   * stamp so the shell can fold the change in place without fetching the note
   * again. Older/structural updates omit both and take the reload path.
   */
  markdown?: string;
  updated_at?: string;
}

/** Body + revision extracted from a fast remote update payload. */
export interface RemoteDocFastPayload {
  markdown: string;
  updatedAt: string;
}

/**
 * Read the optional fast-path body carried by a realtime `note-text` update.
 *
 * Returns null when either the body or the non-empty revision stamp is missing
 * (structural updates, older senders), so the caller reloads the note from the
 * backend instead.
 */
export function remoteDocFastPayload(
  payload: Pick<SyncDocUpdatePayload, 'markdown' | 'updated_at'>,
): RemoteDocFastPayload | null {
  if (typeof payload.markdown !== 'string') return null;
  if (typeof payload.updated_at !== 'string' || payload.updated_at === '') return null;
  return { markdown: payload.markdown, updatedAt: payload.updated_at };
}
