/**
 * Source-mode session tests (node N15).
 *
 * The session is the one place that decides when a document becomes source
 * text and when source text becomes a document. These tests pin the four
 * properties the host relies on:
 *
 * * entering produces the serialized document;
 * * typed text is what gets parsed back;
 * * an untouched text returns the *same* document (no degradation by viewing);
 * * cancel restores the original document.
 */
import { describe, expect, it } from 'vitest';

import { markdownToEditorDoc } from '../md/toEditor';
import { sourceMarkdownToEditorDoc } from './convert';
import { createSourceSession } from './session';

const doc = sourceMarkdownToEditorDoc('# Title\n\n- [ ] task\n- [x] done\n').doc;

describe('createSourceSession', () => {
  it('starts in rich mode with no document', () => {
    const session = createSourceSession();
    expect(session.mode).toBe('rich');
    expect(session.doc).toBeNull();
    expect(session.dirty).toBe(false);
    expect(session.markdown).toBe('');
  });

  it('enters source mode with the serialized document', () => {
    const session = createSourceSession();
    const entered = session.enter(doc);
    expect(session.mode).toBe('source');
    expect(entered.markdown).toBe('# Title\n\n- [ ] task\n- [x] done\n');
    expect(session.markdown).toBe(entered.markdown);
    expect(session.dirty).toBe(false);
    expect(session.doc).toBe(doc);
  });

  it('tracks edits as dirty', () => {
    const session = createSourceSession();
    session.enter(doc);
    session.update('# Title\n\nedited\n');
    expect(session.dirty).toBe(true);
  });

  it('parses edited text back into a new document', () => {
    const session = createSourceSession();
    session.enter(doc);
    session.update('# Title\n\nedited **body**\n');
    const result = session.exit();
    expect(session.mode).toBe('rich');
    expect(session.dirty).toBe(false);
    expect(result.doc).not.toBe(doc);
    const resultDoc = result.doc!;
    expect(resultDoc.textContent).toBe('Titleedited body');
    const marks: string[] = [];
    resultDoc.descendants((node) => {
      for (const mark of node.marks) marks.push(mark.type.name);
      return true;
    });
    expect(marks).toContain('strong');
    expect(session.doc).toBe(result.doc);
  });

  it('previews the current draft without leaving source mode', () => {
    const session = createSourceSession();
    session.enter(doc);
    const untouched = session.preview();
    expect(untouched).toBe(doc);
    expect(session.mode).toBe('source');

    session.update('# Title\n\nkept typing\n');
    const preview = session.preview();
    expect(preview).not.toBe(doc);
    expect(preview.textContent).toBe('Titlekept typing');
    // The preview must not consume the session: the mode and dirty flag stay.
    expect(session.mode).toBe('source');
    expect(session.dirty).toBe(true);
    expect(session.preview()).toBe(preview);
  });

  it('returns the untouched document when nothing was typed', () => {
    const session = createSourceSession();
    session.enter(doc);
    const result = session.exit();
    expect(result.doc).toBe(doc);
    expect(result.issues).toEqual([]);
  });

  it('ignores update() while in rich mode', () => {
    const session = createSourceSession();
    const entered = session.enter(doc);
    session.exit();
    session.update('ignored');
    expect(session.markdown).toBe(entered.markdown);
    expect(session.mode).toBe('rich');
  });

  it('cancel discards the draft and keeps the original document', () => {
    const session = createSourceSession();
    session.enter(doc);
    session.update('broken [');
    session.cancel();
    expect(session.mode).toBe('rich');
    expect(session.dirty).toBe(false);
    expect(session.doc).toBe(doc);
  });

  it('carries raw HTML back without reporting a degradation', () => {
    const session = createSourceSession();
    session.enter(doc);
    session.update('<div>raw</div>\n');
    const result = session.exit();
    expect(result.issues).toEqual([]);
    const resultDoc = result.doc!;
    expect(resultDoc.firstChild?.type.name).toBe('html_block');
    expect(resultDoc.firstChild?.attrs.value).toBe('<div>raw</div>');
    expect(session.issues).toBe(result.issues);
  });
});

describe('first entry keeps the stored bytes (N73)', () => {
  const BS = String.fromCharCode(92);
  /** What the production open path (`md/toEditor`) produces for a note body. */
  const opened = (text: string) => markdownToEditorDoc(text).doc;

  it('shows the original spelling instead of the canonical one', () => {
    const original = '* item\n\n';
    const doc = opened(original);

    // Without the host-supplied bytes the bridge can only offer its
    // canonical spelling — the old first-entry behaviour.
    const legacy = createSourceSession();
    const canonical = legacy.enter(doc).markdown;
    expect(canonical).not.toBe(original);
    expect(canonical).toContain('- item');

    // With them the session starts from exactly what is on disk.
    const session = createSourceSession();
    const entered = session.enter(doc, original);
    expect(entered.markdown).toBe(original);
    expect(session.dirty).toBe(false);
  });

  it('returns the same document and text when nothing was typed', () => {
    const original = '* item\n\n';
    const doc = opened(original);
    const session = createSourceSession();
    session.enter(doc, original);

    const result = session.exit();
    expect(result.doc).toBe(doc);
    expect(session.markdown).toBe(original);
    // Not dirty means the host must not write a "normalised" draft.
    expect(session.dirty).toBe(false);
  });

  it('saves a marker change once and never normalises it again', () => {
    const original = '* item\n';
    const doc = opened(original);
    const session = createSourceSession();
    session.enter(doc, original);

    // The user deliberately changes the marker; this is their edit.
    session.update('- item\n');
    expect(session.dirty).toBe(true);
    const first = session.exit();
    expect(first.doc!.textContent).toBe('item');

    // Second entry starts from the saved spelling and is already canonical.
    const second = createSourceSession();
    second.enter(first.doc!);
    expect(second.markdown).toBe('- item\n');
    expect(second.dirty).toBe(false);
    const untouched = second.exit();
    expect(untouched.doc).toBe(first.doc);
    expect(second.markdown).toBe('- item\n');

    // A third cycle changes neither the text nor the document.
    const third = createSourceSession();
    third.enter(untouched.doc!);
    expect(third.markdown).toBe('- item\n');
    expect(third.exit().doc).toBe(untouched.doc);
  });

  it('does not accumulate trailing blank lines across untouched cycles', () => {
    const original = '- item\n\n\n';
    const doc = opened(original);
    for (let cycle = 0; cycle < 3; cycle += 1) {
      const session = createSourceSession();
      session.enter(doc, original);
      expect(session.markdown).toBe(original);
      const result = session.exit();
      expect(result.doc).toBe(doc);
      expect(session.markdown).toBe(original);
    }
  });

  it('reports a degraded table on the first entry and upgrades it on a real edit', () => {
    const original = '| A |\n| --- |\n| b |\n';
    const doc = opened(original);

    const session = createSourceSession();
    const entered = session.enter(doc, original);
    // Visible hint: the rich document is the save adapter's text fallback, so
    // the source text and the rich document do not correspond one-to-one.
    expect(entered.issues.some((issue) => issue.kind === 'lossy_roundtrip')).toBe(true);
    expect(entered.markdown).toBe(original);
    // Viewing it changes nothing.
    expect(session.exit().doc).toBe(doc);

    // Editing one cell is an explicit change: the exit parse recognises the
    // GFM table again, so the rich document becomes a real table with the edit.
    const edited = createSourceSession();
    edited.enter(doc, original);
    edited.update(original.replace('| b |', '| B |'));
    const result = edited.exit();
    expect(result.doc!.firstChild?.type.name).toBe('table');
    expect(result.doc!.textContent).toBe('AB');
  });

  it('reports an escaped emphasis marker on the first entry', () => {
    const original = `${BS}*not em*\n`;
    const doc = opened(original);
    const session = createSourceSession();
    const entered = session.enter(doc, original);
    expect(entered.markdown).toBe(original);
    expect(entered.issues.some((issue) => issue.kind === 'lossy_roundtrip')).toBe(true);
    // The original still hands back the untouched document.
    expect(session.exit().doc).toBe(doc);
  });
});

describe('Sessions without original bytes (N88)', () => {
  // The production open path (`markdownToEditorDoc`) does not register the
  // document in the bridge, so a rich-text edit or a programmatic document has
  // no original spelling. `\*not em*` then shows as canonical `*not em*`,
  // which parses back as live emphasis — a real rewrite if the displayed text
  // is saved.
  const input = `${String.fromCharCode(92)}*not em*\n`;
  const canonical = '*not em*\n';

  function unseenDoc() {
    return markdownToEditorDoc(input).doc;
  }

  it('reports the missing original and stays clean until the user decides', () => {
    const doc = unseenDoc();
    const session = createSourceSession();
    const entered = session.enter(doc);
    expect(entered.markdown).toBe(canonical);
    expect(entered.issues.some((issue) => issue.kind === 'missing_original')).toBe(true);
    expect(session.dirty).toBe(false);

    // Looking at the source and leaving writes nothing: the same document
    // comes back and the host's clean-session gate skips the save (N73).
    const result = session.exit();
    expect(result.doc).toBe(doc);
    expect(session.dirty).toBe(false);
  });

  it('only counts as a change after the displayed text is accepted', () => {
    const doc = unseenDoc();
    const session = createSourceSession();
    session.enter(doc);
    session.acceptDisplayed();
    expect(session.dirty).toBe(true);

    const result = session.exit();
    expect(result.doc).not.toBe(doc);
    // The canonical spelling lost the escape: the saved document now carries
    // live emphasis, which is exactly why the warning must exist.
    let hasEm = false;
    result.doc!.descendants((node) => {
      if (node.marks.some((mark) => mark.type.name === 'em')) hasEm = true;
      return true;
    });
    expect(hasEm).toBe(true);
    expect(session.dirty).toBe(false);
  });

  it('does not report a missing original when the stored bytes are known', () => {
    const doc = markdownToEditorDoc(input).doc;
    const session = createSourceSession();
    const entered = session.enter(doc, input);
    expect(entered.markdown).toBe(input);
    expect(entered.issues.some((issue) => issue.kind === 'missing_original')).toBe(false);
    expect(session.exit().doc).toBe(doc);
  });
});

describe('enterMarkdown sessions (N59 huge notes)', () => {
  const markdown = '# Huge\n\nbody\n';

  it('leaves an untouched session without parsing or producing a document', () => {
    const session = createSourceSession();
    session.enterMarkdown(markdown);
    expect(session.doc).toBeNull();
    const result = session.exit();
    expect(result.doc).toBeNull();
    expect(result.issues).toEqual([]);
    expect(session.mode).toBe('rich');
    expect(session.markdown).toBe(markdown);
  });

  it('also refuses to parse edited text on an implicit exit', () => {
    // Closing, switching note or unmounting must not synchronously parse a
    // multi-megabyte draft; the host has already flushed the raw text.
    const session = createSourceSession();
    session.enterMarkdown(markdown);
    session.update(`${markdown}edited\n`);
    const result = session.exit();
    expect(result.doc).toBeNull();
    expect(session.mode).toBe('rich');
  });

  it('parses when the user explicitly asks for rich text', () => {
    const session = createSourceSession();
    session.enterMarkdown(markdown);
    session.update('# Huge\n\n**edited**\n');
    const result = session.exit(true);
    expect(result.doc).not.toBeNull();
    expect(result.doc!.textContent).toBe('Hugeedited');
    expect(session.mode).toBe('rich');
    expect(session.doc).toBe(result.doc);
  });

  it('parses an unchanged draft only when explicitly forced', () => {
    const session = createSourceSession();
    session.enterMarkdown(markdown);
    const result = session.exit(true);
    expect(result.doc).not.toBeNull();
    expect(result.doc!.textContent).toBe('Hugebody');
  });
});
