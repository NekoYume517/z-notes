/**
 * Shared preferences sync helpers: push the local theme + editor timings into
 * the vault preferences file (which rides in the account snapshot) and apply
 * preferences received from another device back onto the local stores.
 *
 * Machine-level state (sidebar width, window size, device ids) is deliberately
 * not part of this payload.
 */

import type {
  EditorPreferencesDto,
  PreferencesDto_Serialize,
  PreferencesUpdateDto_Serialize,
} from '../../ipc/bindings';
import { readStoredTheme, setTheme, type ThemePreference } from '../../design/theme';
import type { SettingsStore } from '../../stores/settings';

export function editorPreferencesPayload(settings: Pick<SettingsStore, 'autosaveDelayMs' | 'snapshotIntervalMs' | 'firstLineIndent'>): EditorPreferencesDto {
  return {
    autosave_delay_ms: settings.autosaveDelayMs,
    snapshot_interval_ms: settings.snapshotIntervalMs,
    first_line_indent: settings.firstLineIndent,
  };
}

/** Build the `preferences_update` payload for the current local state. */
export function localPreferencesPayload(
  theme: ThemePreference,
  settings: Pick<SettingsStore, 'autosaveDelayMs' | 'snapshotIntervalMs' | 'firstLineIndent'>,
): PreferencesUpdateDto_Serialize {
  return {
    theme,
    editor: editorPreferencesPayload(settings),
  };
}

/** Whether two payloads describe the same theme + editor preferences. */
export function samePreferencesPayload(
  a: PreferencesUpdateDto_Serialize | null | undefined,
  b: PreferencesUpdateDto_Serialize | null | undefined,
): boolean {
  if (!a || !b) return a === b;
  return (
    (a.theme ?? null) === (b.theme ?? null) &&
    !!a.editor === !!b.editor &&
    (!a.editor || !b.editor ||
      (a.editor.autosave_delay_ms === b.editor.autosave_delay_ms &&
        a.editor.snapshot_interval_ms === b.editor.snapshot_interval_ms &&
        a.editor.first_line_indent === b.editor.first_line_indent))
  );
}

/** Whether the backend has no preferences file yet (first run after upgrade). */
export function preferencesNeedInitialPush(prefs: Pick<PreferencesDto_Serialize, 'updated_at'>): boolean {
  return !prefs.updated_at || prefs.updated_at.trim() === '';
}

export interface ApplyRemotePreferencesOptions {
  settings: SettingsStore;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  /** Theme applier (defaults to `setTheme`, which also updates localStorage). */
  applyTheme?: (theme: ThemePreference) => void;
  document?: Document;
}

/**
 * Apply synced preferences (theme + editor timings) to the local stores.
 * Returns whether anything changed.
 */
export function applyRemotePreferences(
  prefs: Pick<PreferencesDto_Serialize, 'theme' | 'editor'>,
  options: ApplyRemotePreferencesOptions,
): boolean {
  let changed = false;
  const theme = prefs.theme;
  if (theme === 'light' || theme === 'dark' || theme === 'system') {
    const storage = options.storage === undefined ? undefined : options.storage;
    const current = readStoredTheme(storage === undefined ? undefined : storage);
    if (current !== theme) {
      if (options.applyTheme) {
        options.applyTheme(theme);
      } else {
        setTheme(theme, {
          ...(storage === undefined ? {} : { storage }),
          ...(options.document ? { document: options.document } : {}),
        });
      }
      changed = true;
    }
  }
  const editor = prefs.editor;
  if (editor) {
    const current = options.settings.snapshot();
    if (
      current.autosaveDelayMs !== editor.autosave_delay_ms ||
      current.snapshotIntervalMs !== editor.snapshot_interval_ms ||
      current.firstLineIndent !== editor.first_line_indent
    ) {
      options.settings.applySynced({
        autosaveDelayMs: editor.autosave_delay_ms,
        snapshotIntervalMs: editor.snapshot_interval_ms,
        firstLineIndent: editor.first_line_indent,
      });
      changed = true;
    }
  }
  return changed;
}
