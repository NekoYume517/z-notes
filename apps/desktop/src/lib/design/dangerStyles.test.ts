import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Destructive-action colour contract.
 *
 * The product requirement is that every delete / purge action reads as red
 * text in both themes. The tokens are covered in `skin.test.ts`; these source
 * assertions pin that the delete surfaces actually consume those tokens
 * instead of falling back to a neutral or hard-coded colour.
 */

const DESKTOP_ROOT = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((base) =>
  existsSync(resolve(base, 'src/lib/design/tokens.css')),
);

function read(relativePath: string): string {
  if (!DESKTOP_ROOT) {
    throw new Error('Could not locate apps/desktop from the current working directory');
  }
  return readFileSync(resolve(DESKTOP_ROOT, relativePath), 'utf8');
}

describe('danger red styles', () => {
  it('uses the danger token on context-menu, batch, dialog and panel delete actions', () => {
    const contextMenu = read('src/lib/components/ContextMenu.css');
    expect(contextMenu).toMatch(/\.context-menu \.danger\s*\{[^}]*color:\s*var\(--color-danger\)/);
    expect(contextMenu).toMatch(
      /\.context-menu \.menu-item\.danger:is\(:hover, \.active\)\s*\{[^}]*color:\s*var\(--color-danger\)/,
    );

    const explorer = read('src/lib/features/explorer/ExplorerTree.css');
    expect(explorer).toMatch(
      /\.batch-bar button\.danger[\s\S]*?\{[^}]*color:\s*var\(--color-danger\)/,
    );

    const noteList = read('src/lib/features/notelist/NoteList.css');
    expect(noteList).toMatch(/\.note-list :is\(\.danger, \[role=alert\]\)\s*\{[^}]*color:\s*var\(--color-danger\)/);

    const dialog = read('src/lib/components/Dialog.css');
    expect(dialog).toMatch(
      /\.dialog-actions button\[type=submit\]\.danger[\s\S]*?\{[^}]*color:\s*var\(--color-danger\)/,
    );

    const confirmPopover = read('src/lib/components/ConfirmPopover.css');
    expect(confirmPopover).toMatch(
      /\.confirm-popover-actions \.danger\s*\{[^}]*background:\s*var\(--color-danger-soft\);[^}]*color:\s*var\(--color-danger\)/,
    );

    const tags = read('src/lib/features/tags/TagsPanel.css');
    expect(tags).toMatch(/\.tags-panel li button\.danger[\s\S]*?\{[^}]*color:\s*var\(--color-danger\)/);

    const trash = read('src/lib/features/trash/TrashPanel.css');
    expect(trash).toMatch(/\.trash-page button\.danger[\s\S]*?\{[^}]*color:\s*var\(--color-danger\)/);
  });

  it('marks the destructive confirm helper as danger while ordinary prompts stay neutral', () => {
    const confirm = read('src/lib/features/explorer/confirm.ts');
    expect(confirm).toContain('danger = false');
    expect(confirm).toContain('danger,');
    const prompt = read('src/lib/components/usePrompt.tsx');
    expect(prompt).toContain("buildConfirmConfig(message, confirmLabel, '取消', true)");
  });

  it('keeps the delete buttons in TagsPanel, TrashPanel and comments marked for danger', () => {
    expect(read('src/lib/features/tags/TagsPanel.tsx')).toContain('className="danger" onClick={() => action(\'delete\', path)}');
    const trashPanel = read('src/lib/features/trash/TrashPanel.tsx');
    expect(trashPanel).toMatch(/<button\s+type="button"\s+className="danger"\s+disabled=\{!!busy \|\| !entries\.length\}/);
    expect(trashPanel).toContain('全部永久删除');
    expect(trashPanel).not.toContain('清理过期内容');
    expect(trashPanel).toContain('全部恢复');
    expect(read('src/lib/features/collab/CommentThreads.tsx')).toContain('className="action danger"');
  });
});
