/**
 * CSS contract for the meta row under the note title: the folder pill, date
 * and time triggers keep their icons optically centred against the text glyphs
 * (flex centring + a small optical translate on the svg), while the row keeps
 * its left-aligned layout and right-pinned online chip.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const folderCss = readFileSync(resolve(here, 'EditorFolderPicker.css'), 'utf8');
const createdAtCss = readFileSync(resolve(here, 'CreatedAtField.css'), 'utf8');
const paneCss = readFileSync(resolve(here, 'styles/editor-pane.css'), 'utf8');

function ruleBody(css: string, pattern: RegExp): string {
  const match = pattern.exec(css);
  if (!match) throw new Error(`missing CSS rule: ${pattern}`);
  return match[1].replace(/\s+/g, ' ').trim();
}

describe('editor meta row icon / text optical centring', () => {
  it('centres the folder pill contents and nudges the folder icon down optically', () => {
    const trigger = ruleBody(folderCss, /\.editor-folder-trigger\s*\{([^}]*)\}/);
    expect(trigger).toContain('display: inline-flex');
    expect(trigger).toContain('align-items: center');
    expect(trigger).toContain('height: 24px');
    expect(trigger).toContain('line-height: 1');
    const icon = ruleBody(folderCss, /\.editor-folder-trigger\s*>\s*svg\s*\{([^}]*)\}/);
    expect(icon).toMatch(/transform:\s*translateY\((0\.5|1|1\.5)px\)/);
    const chevron = ruleBody(folderCss, /\.editor-folder-trigger-chevron\s*\{([^}]*)\}/);
    expect(chevron).toContain('align-items: center');
    const optionIcon = ruleBody(folderCss, /\.editor-folder-option\s+svg\s*\{([^}]*)\}/);
    expect(optionIcon).toMatch(/transform:\s*translateY\((0\.5|1)px\)/);
  });

  it('centres the date and time triggers and nudges their icons optically', () => {
    const trigger = ruleBody(createdAtCss, /\.created-at-trigger\s*\{([^}]*)\}/);
    expect(trigger).toContain('display: inline-flex');
    expect(trigger).toContain('align-items: center');
    expect(trigger).toContain('height: 24px');
    expect(trigger).toContain('line-height: 1');
    const icon = ruleBody(createdAtCss, /\.created-at-trigger\s*>\s*svg\s*\{([^}]*)\}/);
    expect(icon).toMatch(/transform:\s*translateY\((0\.5|1|1\.5)px\)/);
    const text = ruleBody(createdAtCss, /\.created-at-text\s*\{([^}]*)\}/);
    expect(text).toContain('line-height: 1');
  });

  it('keeps the meta row left aligned with the online chip pinned right (no centring grid)', () => {
    const row = ruleBody(paneCss, /\.editor-meta-row\s*\{([^}]*)\}/);
    expect(row).toContain('display: flex');
    expect(row).toContain('flex-wrap: nowrap');
    expect(row).toContain('align-items: center');
    expect(row).not.toContain('justify-content: center');
    const chip = ruleBody(paneCss, /\.editor-meta-row\s+\.online-chip\s*\{([^}]*)\}/);
    expect(chip).toContain('margin-inline-start: auto');
  });

  it('styles the persistent save status chip as a quiet, non-shrinking item', () => {
    const status = ruleBody(paneCss, /\.editor-meta-row\s+\.save-status\s*\{([^}]*)\}/);
    expect(status).toContain('flex: none');
    expect(status).toContain('white-space: nowrap');
    expect(status).toContain('font-size: var(--text-xs)');
    const failed = ruleBody(
      paneCss,
      /\.editor-meta-row\s+\.save-status\[data-state='error'\],\s*\.editor-meta-row\s+\.save-status\[data-state='conflict'\]\s*\{([^}]*)\}/,
    );
    expect(failed).toContain('color: var(--color-danger)');
  });
});
