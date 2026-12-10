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
