/**
 * Structural contract for `NoteTypeBadge.tsx` (node N36).
 *
 * The badge is tiny markup; a source assertion pins the accessibility wiring and
 * the "use design tokens, not invented colours" rule without mounting a WebView.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(here, 'NoteTypeBadge.tsx'), 'utf8');

describe('NoteTypeBadge', () => {
  it('keys styling and tests on the type', () => {
    expect(source).toContain('data-type={meta.type}');
    expect(source).toContain('NOTE_TYPE_META[type]');
  });

  it('renders the glyph as decorative and the label as text', () => {
    expect(source).toContain('className="note-type-glyph" aria-hidden="true"');
    expect(source).toContain('{meta.glyph}');
    expect(source).toContain('{meta.label}');
    expect(source).toContain('{showLabel &&');
  });

  it('uses design tokens instead of invented colours', () => {
    const style = readFileSync(resolve(here, 'noteTypes.css'), 'utf8');
    expect(style).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(style).not.toMatch(/\brgba?\(/i);
    expect(style).toContain('var(--color-surface-muted)');
    expect(style).toContain('var(--color-text-muted)');
  });
});
