/**
 * Command-palette entry for sharing the current note (N38).
 *
 * The shell registers the returned definition and supplies the opener (usually
 * toggling `ShareButton` or a share dialog). Keeping the command as data means
 * the palette can list it before any share UI has been loaded.
 */

import type { CommandDefinition } from '../../commands/registry';

/** Build the "分享此笔记…" palette command. */
export function createShareCommand(open: () => void): CommandDefinition {
  return {
    id: 'note.share',
    title: '分享此笔记…',
    category: '笔记',
    keywords: ['share', '分享', '链接', '公开', '只读', '协作'],
    icon: 'share',
    run: () => {
      open();
    },
  };
}