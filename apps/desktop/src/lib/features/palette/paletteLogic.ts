/**
 * Pure palette logic (N20): turning commands / notes into ranked rows,
 * highlight segments, and keyboard selection math.
 *
 * Components and tests share these helpers; nothing here touches the DOM.
 */

import type { IconName } from '../../design/icon/icons';
import { fuzzyMatch, type CommandDefinition, type CommandRegistry } from '../../commands/registry';
import type { PaletteNote } from './noteSource';

/** The two modes the palette opens in. */
export type PaletteMode = 'commands' | 'notes';

/** Maximum rows rendered at once. */
export const PALETTE_RESULT_LIMIT = 50;

/** One rendered row, whichever mode produced it. */
export interface PaletteItem {
  /** Stable list key (`command:<id>` / `note:<id>`). */
  id: string;
  kind: 'command' | 'note';
  title: string;
  subtitle: string;
  icon?: IconName;
  shortcut?: string;
  /** Character indices in `title` to highlight. */
  positions: number[];
  score: number;
  /** Set for `kind === 'command'`. */
  command?: CommandDefinition;
  /** Set for `kind === 'note'`. */
  noteId?: number;
}

/** Map registry matches to palette rows (order already ranked by the registry). */
export function commandItems(
  registry: CommandRegistry,
  query: string,
  limit = PALETTE_RESULT_LIMIT,
): PaletteItem[] {
  return registry.search(query, limit).map(({ command, score, positions }) => ({
    id: `command:${command.id}`,
    kind: 'command',
    title: command.title,
    subtitle: command.category ?? '命令',
    icon: command.icon,
    shortcut: command.shortcut,
    positions,
    score,
    command,
  }));
}

/** `2026-12-10T...` → `2026-12-10`; falls back to the section label. */
export function noteSubtitle(updatedAt: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})/u.exec(updatedAt);
  return match ? match[1] : '笔记';
}

/**
 * Rank note titles.
 *
 * Empty query: recently opened notes first (in recency order), then the rest
 * by `updatedAt` descending. With a query: fuzzy score descending, recency as
 * the tie-breaker, then `updatedAt` / title for a deterministic order.
 */
export function noteItems(
  notes: readonly PaletteNote[],
  query: string,
  recentIds: readonly number[],
  limit = PALETTE_RESULT_LIMIT,
): PaletteItem[] {
  const trimmed = query.trim();
  const recentRank = new Map(recentIds.map((id, index) => [id, index]));
  const scored: { note: PaletteNote; score: number; positions: number[] }[] = [];

  for (const note of notes) {
    const match = fuzzyMatch(trimmed, note.title);
    if (!match) {
      continue;
    }
    scored.push({ note, score: match.score, positions: match.positions });
  }

  const rank = (note: PaletteNote): number => recentRank.get(note.id) ?? -1;

  /** Recent notes first, newest-opened first; -1 sorts after every rank. */
  const compareRecent = (a: PaletteNote, b: PaletteNote): number => {
    const rankA = rank(a);
    const rankB = rank(b);
    if (rankA === -1 && rankB === -1) {
      return 0;
    }
    if (rankA === -1) {
      return 1;
    }
    if (rankB === -1) {
      return -1;
    }
    return rankA - rankB;
  };

  scored.sort((a, b) => {
    if (trimmed.length === 0) {
      const byRecent = compareRecent(a.note, b.note);
      if (byRecent !== 0) {
        return byRecent;
      }
    } else {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      const byRecent = compareRecent(a.note, b.note);
      if (byRecent !== 0) {
        return byRecent;
      }
    }
    const byUpdated = b.note.updatedAt.localeCompare(a.note.updatedAt);
    return byUpdated !== 0 ? byUpdated : a.note.title.localeCompare(b.note.title);
  });

  return scored.slice(0, Math.max(0, limit)).map(({ note, score, positions }) => ({
    id: `note:${note.id}`,
    kind: 'note',
    title: note.title,
    subtitle: noteSubtitle(note.updatedAt),
    icon: 'file',
    positions,
    score,
    noteId: note.id,
  }));
}

/* --------------------------------------------------------------------------
 * Highlighting
 * ---------------------------------------------------------------------- */

export interface HighlightSegment {
  text: string;
  match: boolean;
}

/** Split `text` into plain and matched runs for `<mark>` rendering. */
export function highlightSegments(
  text: string,
  positions: readonly number[],
): HighlightSegment[] {
  if (text.length === 0) {
    return [];
  }
  const matched = new Set(
    positions.filter((position) => position >= 0 && position < text.length),
  );
  const segments: HighlightSegment[] = [];
  let start = 0;
  let state = matched.has(0);

  for (let index = 1; index <= text.length; index += 1) {
    const next = index < text.length ? matched.has(index) : state;
    if (index === text.length || next !== state) {
      segments.push({ text: text.slice(start, index), match: state });
      start = index;
      state = next;
    }
  }
  return segments;
}

/* --------------------------------------------------------------------------
 * Selection
 * ---------------------------------------------------------------------- */

/** Clamp an index into `[0, length - 1]`, or -1 for an empty list. */
export function clampIndex(index: number, length: number): number {
  if (length <= 0) {
    return -1;
  }
  return Math.min(Math.max(index, 0), length - 1);
}

/** Move the selection by `delta`, wrapping at both ends. */
export function stepIndex(index: number, delta: number, length: number): number {
  if (length <= 0) {
    return -1;
  }
  const current = clampIndex(index, length);
  return ((current + delta) % length + length) % length;
}