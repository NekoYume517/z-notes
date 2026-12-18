import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(here, 'Editor.css'), 'utf8');
const tokens = readFileSync(resolve(here, '../../design/tokens.css'), 'utf8');

function ruleBody(selector: string): string {
  const match = new RegExp(`${selector}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match) throw new Error(`missing CSS rule: ${selector}`);
  return match[1].replace(/\s+/g, ' ').trim();
}

function tokenPx(name: string): number {
  const match = new RegExp(`${name}:\\s*(\\d+)px`).exec(tokens);
  if (!match) throw new Error(`missing token: ${name}`);
  return Number(match[1]);
}

describe('editor block rhythm', () => {
  it('gives top-level lists the same bottom spacing as other top-level blocks', () => {
    const blockGap = ruleBody(String.raw`\.znote-surface\s*>\s*\*`);
    expect(blockGap).toContain('margin-block: 0 var(--space-3)');
    const listGap = ruleBody(
      String.raw`\.znote-surface\s*>\s*ul,\s*\.znote-surface\s*>\s*ol`,
    );
    expect(listGap).toContain('margin-block: 0 var(--space-3)');
  });

  it('aligns task checkbox and text with bullet/ordered list content', () => {
    const listRule = ruleBody(String.raw`\.znote-surface\s+ul,\s*\.znote-surface\s+ol`);
    expect(listRule).toContain('padding-left: var(--space-5)');

    const taskList = ruleBody(String.raw`\.znote-surface\s+\.znote-task-list`);
    expect(taskList).toContain('padding-left: 0');

    const taskItem = ruleBody(String.raw`\.znote-surface\s+\.znote-task-item`);
    expect(taskItem).toContain('gap: var(--space-2)');

    const checkbox = ruleBody(String.raw`\.znote-surface\s+\.znote-task-checkbox`);
    expect(checkbox).toContain('width: var(--space-4)');
    expect(checkbox).toContain('height: var(--space-4)');
    // No browser-default side/bottom margins so the 16px + 8px inset is exact.
    expect(checkbox).toMatch(/margin:\s*calc\([^;]+\)\s+0\s+0/);

    expect(tokenPx('--space-4') + tokenPx('--space-2')).toBe(tokenPx('--space-5'));
  });

  it('keeps blockquote spacing on the same 12px rhythm', () => {
    expect(ruleBody(String.raw`\.znote-surface\s+blockquote`)).toContain(
      'margin: 0 0 var(--space-3)',
    );
    expect(ruleBody(String.raw`\.znote-surface\s+blockquote\s+p`)).toContain(
      'margin-block: 0 var(--space-3)',
    );
    expect(
      ruleBody(String.raw`\.znote-surface\s+blockquote\s*>\s*:last-child`),
    ).toContain('margin-bottom: 0');
  });

  it('keeps ProseMirror separator images inline so the caret stays beside inline atoms', () => {
    // The global `img { display: block }` reset would turn the separator after
    // an inline formula into a line break and draw the caret on the next line.
    const separator = ruleBody(String.raw`\.znote-surface\s+img\.ProseMirror-separator`);
    expect(separator).toContain('display: inline !important');
    expect(separator).toContain('width: 0 !important');
    expect(separator).toContain('height: 0 !important');
    expect(separator).toContain('margin: 0 !important');
  });

  it('uses one 12px block rhythm inside quotes, lists, callouts and toggles too', () => {
    const nested = ruleBody(
      String.raw`\.znote-surface\s+blockquote\s*>\s*\*,\s*\.znote-surface\s+li\s*>\s*\*,\s*\.znote-surface\s+\.znote-task-content\s*>\s*\*,\s*\.znote-surface\s+\.znote-callout-content\s*>\s*\*,\s*\.znote-surface\s+\.znote-details-content\s*>\s*\*`,
    );
    expect(nested).toContain('margin-block: 0 var(--space-3)');
    const tail = ruleBody(
      String.raw`\.znote-surface\s+\.znote-callout-content\s*>\s*:last-child,\s*\.znote-surface\s+\.znote-details-content\s*>\s*:last-child`,
    );
    expect(tail).toContain('margin-bottom: 0');
    // Table cells keep their content tight; cell padding owns the spacing.
    expect(ruleBody(String.raw`\.znote-surface\s+th\s+p,\s*\.znote-surface\s+td\s+p`)).toContain(
      'margin: 0',
    );
    // Code blocks use the same relaxed line-height as the rest of the prose.
    const codeCss = readFileSync(resolve(here, 'nodeviews/CodeBlock.css'), 'utf8');
    expect(codeCss).not.toContain('line-height: 1.65');
    expect(codeCss).toContain('line-height: var(--line-relaxed)');
  });

  it('keeps nested lists flush with their parent list item (indent changes width only)', () => {
    // The item's own paragraph drops its bottom margin when a nested list
    // follows, for plain li (bullet/ordered) and task item content alike, so
    // indenting never adds an extra 12px gap above the sub-list.
    const flush = ruleBody(
      String.raw`\.znote-surface\s+li\s*>\s*p:has\(\+\s*ul,\s*\+\s*ol\),\s*\.znote-surface\s+\.znote-task-content\s*>\s*p:has\(\+\s*ul,\s*\+\s*ol\)`,
    );
    expect(flush).toContain('margin-bottom: 0');
    // The nested list itself has no top margin and no trailing margin as the
    // last child, so its lines are spaced exactly like sibling items.
    expect(flush).not.toContain('margin-top');
    const nested = ruleBody(
      String.raw`\.znote-surface\s+blockquote\s*>\s*\*,\s*\.znote-surface\s+li\s*>\s*\*,\s*\.znote-surface\s+\.znote-task-content\s*>\s*\*,\s*\.znote-surface\s+\.znote-callout-content\s*>\s*\*,\s*\.znote-surface\s+\.znote-details-content\s*>\s*\*`,
    );
    // margin-block starts with 0: nested lists/charts never gain top spacing.
    expect(nested).toContain('margin-block: 0 var(--space-3)');
    const lastChild = ruleBody(
      String.raw`\.znote-surface\s+blockquote\s*>\s*:last-child,\s*\.znote-surface\s+li\s*>\s*:last-child,\s*\.znote-surface\s+\.znote-task-content\s*>\s*:last-child,\s*\.znote-surface\s+\.znote-callout-content\s*>\s*:last-child,\s*\.znote-surface\s+\.znote-details-content\s*>\s*:last-child`,
    );
    expect(lastChild).toContain('margin-bottom: 0');
    expect(tokenPx('--space-3')).toBe(12);
  });

  it('gives attachment-only paragraphs the same 12px rhythm and no extra strut or indent', () => {
    const attachmentPara = ruleBody(
      String.raw`\.znote-surface\s*>\s*p:has\(>\s*\.znote-attachment\)`,
    );
    expect(attachmentPara).toContain('line-height: 0');
    // The card itself still owns its line-height, so collapsing the paragraph
    // strut removes only ProseMirror's trailing break line, not the card text.
    const card = ruleBody(String.raw`\.znote-surface\s+\.znote-attachment`);
    expect(card).toContain('display: flex');
    expect(card).toContain('width: 100%');
    expect(card).toMatch(/line-height:\s*var\(--line-normal\)/);
    const indented = ruleBody(
      String.raw`\.znote-editor\.first-line-indent\s+\.znote-surface\s*>\s*p:has\(>\s*\.znote-attachment\)`,
    );
    expect(indented).toContain('text-indent: 0');
    // The top-level block rhythm is the shared 12px bottom margin.
    expect(ruleBody(String.raw`\.znote-surface\s*>\s*\*`)).toContain(
      'margin-block: 0 var(--space-3)',
    );
    expect(tokenPx('--space-3')).toBe(12);
  });

  it('gives image-only paragraphs the same 12px rhythm, no strut and no first-line indent', () => {
    const imagePara = ruleBody(
      String.raw`\.znote-surface\s*>\s*p:has\(>\s*\.znote-image\),\s*\.znote-surface\s*>\s*p:has\(>\s*img\)`,
    );
    expect(imagePara).toContain('line-height: 0');
    const indented = ruleBody(
      String.raw`\.znote-editor\.first-line-indent\s+\.znote-surface\s*>\s*p:has\(>\s*\.znote-image\),\s*\.znote-editor\.first-line-indent\s+\.znote-surface\s*>\s*p:has\(>\s*img\)`,
    );
    expect(indented).toContain('text-indent: 0');
    // The image wrapper keeps normal text metrics for its failed-image label;
    // the paragraph collapses only the strut line box.
    expect(ruleBody(String.raw`\.znote-surface\s+\.znote-image`)).toContain(
      'line-height: var(--line-normal)',
    );
    expect(tokenPx('--space-3')).toBe(12);
  });

  it('drops the display first-line indent for centered / right aligned paragraphs', () => {
    const aligned = ruleBody(
      String.raw`\.znote-editor\.first-line-indent\s+\.znote-surface\s*>\s*p\[data-align='center'\],\s*\.znote-editor\.first-line-indent\s+\.znote-surface\s*>\s*p\[data-align='right'\]`,
    );
    expect(aligned).toContain('text-indent: 0');
  });

  it('defaults table cells to vertical-align middle so top/bottom overrides are explicit', () => {
    const cells = ruleBody(String.raw`\.znote-surface\s+th,\s*\.znote-surface\s+td`);
    expect(cells).toContain('vertical-align: middle');
    expect(cells).toContain('text-align: left');
  });

  it('hides the in-editor presence rail so the meta-row chip owns online status', () => {
    expect(ruleBody(String.raw`\.znote-collab\s+\.remote-cursors\s+\.presence-rail`)).toContain(
      'display:none',
    );
  });

  it('slides the block drop line smoothly between target boundaries (reduced motion off)', () => {
    const line = ruleBody(String.raw`\.znote-block-drop-line`);
    expect(line).toContain('transition:');
    expect(line).toMatch(/top\s+140ms\s+cubic-bezier\(0\.16,\s*1,\s*0\.3,\s*1\)/);
    expect(line).toMatch(/left\s+140ms/);
    expect(line).toMatch(/width\s+140ms/);
    // Reduced motion turns the drop-line slide off along with the handle/menu transitions.
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.znote-block-drop-line[\s\S]*?transition: none;/,
    );
  });
});
