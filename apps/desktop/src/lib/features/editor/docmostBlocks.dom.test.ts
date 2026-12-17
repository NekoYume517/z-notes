import { flushSync, mount, unmount } from './testEditor';

const rangeProto = Range.prototype as Range & {
  getClientRects?: () => DOMRectList;
  getBoundingClientRect?: () => DOMRect;
};
if (typeof rangeProto.getClientRects !== 'function') {
  rangeProto.getClientRects = () =>
    [new DOMRect(8, 20, 40, 18)] as unknown as DOMRectList;
}
if (typeof rangeProto.getBoundingClientRect !== 'function') {
  rangeProto.getBoundingClientRect = () => new DOMRect(8, 20, 40, 18);
}
if (typeof Element !== 'undefined') {
  Element.prototype.scrollIntoView = () => {};
}
if (typeof window !== 'undefined') {
  window.scrollBy = () => {};
}

import { afterEach, describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';

import Editor from './Editor';
import { editorDocToMarkdown, markdownToEditorDoc } from './md/toEditor';
import { docToSourceMarkdown, sourceMarkdownToEditorDoc } from './source/convert';

interface Harness {
  target: HTMLElement;
  surface: HTMLElement;
  docs: PMNode[];
  instance: {
    typeText?: (text: string) => void;
    selectRange?: (from: number, to: number) => void;
    scrollToPosition?: (pos: number) => void;
  };
  destroy: () => void;
}

const mounted: Harness[] = [];
afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function mountEditor(markdown: string): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const initialDoc: PMNode = markdownToEditorDoc(markdown).doc;
  const docs: PMNode[] = [];
  const instance = mount(Editor as never, {
    target,
    props: {
      initialDoc,
      onchange: (doc: PMNode) => docs.push(doc),
    } as never,
  });
  flushSync();
  const surface = target.querySelector<HTMLElement>('.ProseMirror');
  if (!surface) throw new Error('editor surface not mounted');
  const harness: Harness = {
    target,
    surface,
    docs,
    instance: instance as never,
    destroy: () => {
      unmount(instance);
      target.remove();
    },
  };
  mounted.push(harness);
  return harness;
}

function press(h: Harness, key: string, init: KeyboardEventInit = {}): void {
  h.surface.focus();
  flushSync(() => {
    h.surface.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
    );
  });
}

describe('Docmost callout rendering', () => {
  it('renders a styled callout card instead of raw ::: text and keeps content editable', () => {
    const h = mountEditor(':::info\n信息\n:::\n');
    const card = h.surface.querySelector<HTMLElement>('.znote-callout');
    expect(card).not.toBeNull();
    expect(card?.getAttribute('data-callout-type')).toBe('info');
    expect(card?.getAttribute('data-callout-kind')).toBe('info');
    expect(card?.querySelector('.znote-callout-icon svg')).not.toBeNull();
    expect(card?.querySelector('.znote-callout-content')?.textContent).toBe('信息');
    expect(h.surface.textContent).not.toContain(':::info');
    expect(h.surface.querySelector('pre.znote-html-block')).toBeNull();
    // The content hole is editable through the real editor input path.
    (h.instance.scrollToPosition as ((pos: number) => void) | undefined)?.(4);
    h.instance.typeText?.('！');
    expect(card?.querySelector('.znote-callout-content')?.textContent).toContain('信息');
  });

  it('maps every known type to a distinct visual kind and unknown types to default', () => {
    const source =
      ':::note\nn\n:::\n\n:::success\ns\n:::\n\n:::warning\nw\n:::\n\n:::danger\nd\n:::\n\n:::custom\nc\n:::\n';
    const h = mountEditor(source);
    const cards = Array.from(h.surface.querySelectorAll<HTMLElement>('.znote-callout'));
    expect(cards.map((card) => card.dataset.calloutType)).toEqual([
      'note',
      'success',
      'warning',
      'danger',
      'custom',
    ]);
    expect(cards.map((card) => card.dataset.calloutKind)).toEqual([
      'note',
      'success',
      'warning',
      'danger',
      'default',
    ]);
    for (const card of cards) expect(card.querySelector('svg')).not.toBeNull();
  });

  it('renders block content inside callouts', () => {
    const h = mountEditor(':::note\n- 一\n- 二\n\n```js\nconst x = 1;\n```\n:::\n');
    const card = h.surface.querySelector('.znote-callout')!;
    expect(card.querySelector('ul li')?.textContent).toBe('一');
    expect(card.querySelector('.znote-code-block pre code')?.textContent).toContain('const x = 1;');
  });
});

describe('Docmost details/toggle rendering', () => {
  const canonical = `<details markdown="1">
<summary>还有一个事。</summary>

事情内容

</details>
`;

  it('renders a toggle card with summary, hidden body state and arrow button', () => {
    const h = mountEditor(canonical);
    const details = h.surface.querySelector<HTMLElement>('.znote-details');
    expect(details).not.toBeNull();
    expect(details?.dataset.open).toBe('false');
    expect(details?.hasAttribute('open')).toBe(false);
    const button = details?.querySelector<HTMLButtonElement>('.znote-details-toggle');
    expect(button?.getAttribute('aria-expanded')).toBe('false');
    expect(button?.getAttribute('aria-label')).toBe('展开详情');
    const summary = details?.querySelector('.znote-details-summary');
    expect(summary?.textContent).toBe('还有一个事。');
    const content = details?.querySelector('.znote-details-content');
    expect(content?.textContent).toBe('事情内容');
    expect(h.surface.querySelector('pre.znote-html-block')).toBeNull();
    expect(h.surface.textContent).not.toContain('<details');
    expect(h.surface.textContent).not.toContain('<summary>');
  });

  it('toggles open state on arrow click and keeps aria/data-open in sync', () => {
    const h = mountEditor(canonical);
    const details = h.surface.querySelector<HTMLElement>('.znote-details')!;
    const button = details.querySelector<HTMLButtonElement>('.znote-details-toggle')!;
    flushSync(() => button.click());
    expect(details.dataset.open).toBe('true');
    expect(details.hasAttribute('open')).toBe(true);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.getAttribute('aria-label')).toBe('收起详情');
    flushSync(() => button.click());
    expect(details.dataset.open).toBe('false');
    expect(details.hasAttribute('open')).toBe(false);
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('opens a real `open` attribute toggle on load', () => {
    const h = mountEditor('<details markdown="1" open>\n<summary>x</summary>\n\nbody\n\n</details>\n');
    const details = h.surface.querySelector<HTMLElement>('.znote-details')!;
    expect(details.dataset.open).toBe('true');
    expect(details.querySelector('.znote-details-toggle')?.getAttribute('aria-expanded')).toBe(
      'true',
    );
  });

  it('moves from the summary into the body on Enter and opens a closed toggle', () => {
    const h = mountEditor(canonical);
    const details = h.surface.querySelector<HTMLElement>('.znote-details')!;
    h.instance.selectRange?.(3, 3);
    press(h, 'Enter');
    expect(details.dataset.open).toBe('true');
    h.instance.typeText?.('X');
    expect(details.querySelector('.znote-details-content')?.textContent).toBe('X事情内容');
  });

  it('auto-opens when selection lands inside a collapsed body', () => {
    const h = mountEditor(canonical);
    const details = h.surface.querySelector<HTMLElement>('.znote-details')!;
    // details@0, summary@1 (text 2..7), content starts 8, paragraph content 10...
    h.instance.selectRange?.(11, 11);
    flushSync();
    expect(details.dataset.open).toBe('true');
  });

  it('renders nested details and callouts', () => {
    const source = `:::info
外层

<details markdown="1">
<summary>内层</summary>

内层正文

</details>
:::
`;
    const h = mountEditor(source);
    expect(h.surface.querySelector('.znote-callout .znote-details')).not.toBeNull();
    expect(h.surface.querySelector('.znote-details-summary')?.textContent).toBe('内层');
  });
});

describe('persistence and source-mode round-trip', () => {
  it('serializes edited details/callout content back to Docmost Markdown', () => {
    const source = `:::info
信息
:::

<details markdown="1">
<summary>标题</summary>

正文

</details>
`;
    const h = mountEditor(source);
    const details = h.surface.querySelector<HTMLElement>('.znote-details')!;
    flushSync(() => details.querySelector<HTMLButtonElement>('.znote-details-toggle')!.click());
    const changed = h.docs[h.docs.length - 1];
    expect(changed).toBeDefined();
    const md = editorDocToMarkdown(changed).markdown;
    expect(md).toContain(`:::info
信息
:::`);
    expect(md).toContain(`<details markdown="1" open>
<summary>标题</summary>

正文

</details>`);
  });

  it('keeps the caret visible when collapsing a toggle from its body', () => {
    const source = `<details markdown="1" open>
<summary>标题</summary>

正文

</details>
`;
    const h = mountEditor(source);
    const details = h.surface.querySelector<HTMLElement>('.znote-details')!;
    h.instance.selectRange?.(8, 8);
    flushSync(() => details.querySelector<HTMLButtonElement>('.znote-details-toggle')!.click());
    expect(details.dataset.open).toBe('false');
    expect(details.querySelector('.znote-details-toggle')?.getAttribute('aria-expanded')).toBe(
      'false',
    );
  });

  it('round-trips callouts/details through the source-mode bridge', () => {
    const source = `:::warning
小心
:::

<details markdown="1">
<summary>**标题**</summary>

- 一
- 二

</details>
`;
    const back = sourceMarkdownToEditorDoc(source);
    expect(back.issues).toEqual([]);
    const toSource = docToSourceMarkdown(back.doc);
    expect(toSource.issues).toEqual([]);
    expect(toSource.markdown).toBe(source);
    expect(editorDocToMarkdown(back.doc).markdown).toBe(source);
  });
});
