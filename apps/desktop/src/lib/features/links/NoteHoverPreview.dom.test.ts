import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import NoteHoverPreview from './NoteHoverPreview';
import type { LinksApi } from './linksApi';

const mounted: Array<() => void> = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.();
});

function fakeApi(excerpt: string, title = '目标笔记'): LinksApi {
  return {
    listBacklinks: vi.fn(async () => []),
    listUnresolvedLinks: vi.fn(async () => []),
    completeLinks: vi.fn(async () => []),
    retargetLinks: vi.fn(async () => 0),
    notePreview: vi.fn(async (_dbPath: string, id: number) => ({ id, title, excerpt })),
  };
}

async function mountPreview(api: LinksApi): Promise<HTMLElement> {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const root = createRoot(target);
  flushSync(() =>
    root.render(createElement(NoteHoverPreview, { dbPath: '/vault.db', noteId: 7, api })),
  );
  mounted.push(() => {
    root.unmount();
    target.remove();
  });
  await vi.waitFor(() => expect(target.querySelector('strong.title')).not.toBeNull());
  return target;
}

describe('NoteHoverPreview', () => {
  it('renders Markdown excerpt as formatted DOM instead of raw syntax', async () => {
    const api = fakeApi('# 三维建模\n\n这是 **粗体** 和 *斜体* 以及 ~~删除~~ 和 `code`。\n\n- 项目一\n- 项目二\n\n> 引用段落');
    const target = await mountPreview(api);
    const card = target.querySelector('.hover-card')!;
    expect(card.querySelector('strong.title')?.textContent).toBe('目标笔记');
    expect(card.querySelector('h1')?.textContent).toBe('三维建模');
    expect(card.querySelector('strong:not(.title)')?.textContent).toBe('粗体');
    expect(card.querySelector('em')?.textContent).toBe('斜体');
    expect(card.querySelector('del')?.textContent).toBe('删除');
    expect(card.querySelector('code')?.textContent).toBe('code');
    expect(card.querySelectorAll('ul li').length).toBe(2);
    expect(card.querySelector('blockquote')?.textContent).toContain('引用段落');
    expect(card.textContent).not.toContain('**粗体**');
    expect(card.textContent).not.toContain('# 三维建模');
  });

  it('renders links safely and stops card clicks from bubbling out of them', async () => {
    const api = fakeApi('[安全](https://example.com/a) 和 [危险](javascript:alert(1))');
    const parentClick = vi.fn();
    const target = document.createElement('div');
    document.body.appendChild(target);
    const root = createRoot(target);
    flushSync(() =>
      root.render(
        createElement(
          'div',
          { className: 'znote-link-hover', onClick: parentClick },
          createElement(NoteHoverPreview, { dbPath: '/vault.db', noteId: 7, api }),
        ),
      ),
    );
    mounted.push(() => {
      root.unmount();
      target.remove();
    });
    await vi.waitFor(() => expect(target.querySelector('.hover-markdown')).not.toBeNull());
    const card = target.querySelector('.hover-card')!;
    const link = card.querySelector('a.hover-md-link') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('https://example.com/a');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(card.querySelector('a[href^="javascript"]')).toBeNull();
    expect(card.textContent).toContain('危险');
    flushSync(() => {
      link.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(parentClick).not.toHaveBeenCalled();
  });

  it('shows raw HTML as text and never executes script', async () => {
    const api = fakeApi('<script>window.__pwned = true</script> <img src=x onerror="window.__pwned=1">');
    const target = await mountPreview(api);
    const card = target.querySelector('.hover-card')!;
    expect(card.querySelector('script')).toBeNull();
    expect(card.querySelector('img')).toBeNull();
    expect(card.textContent).toContain('<script>');
    expect((window as unknown as { __pwned?: unknown }).__pwned).toBeUndefined();
  });

  it('renders fenced code, tables and horizontal rules compactly', async () => {
    const api = fakeApi('```js\nconst a = 1;\n```\n\n| 列一 | 列二 |\n| --- | --- |\n| 值一 | 值二 |\n\n---');
    const target = await mountPreview(api);
    const card = target.querySelector('.hover-card')!;
    expect(card.querySelector('pre.hover-md-pre code')?.textContent).toContain('const a = 1;');
    expect(card.querySelector('.hover-md-table-wrap table')?.textContent).toContain('值一');
    expect(card.querySelector('hr.hover-md-hr')).not.toBeNull();
  });

  it('renders images as alt text instead of loading them', async () => {
    const api = fakeApi('说明 ![架构图](assets/a.png)');
    const target = await mountPreview(api);
    const card = target.querySelector('.hover-card')!;
    expect(card.querySelector('img')).toBeNull();
    expect(card.textContent).toContain('[图片：架构图]');
  });

  it('strips block-id markers and attachment width hints from the excerpt', async () => {
    const api = fakeApi('正文段落 ^b-1655f904 [附件](assets/a.pdf#znotes-w=320) ^abc');
    const target = await mountPreview(api);
    const card = target.querySelector('.hover-card')!;
    expect(card.textContent).not.toContain('^b-1655f904');
    expect(card.textContent).not.toContain('^abc');
    expect(card.textContent).not.toContain('#znotes-w=320');
    expect(card.textContent).toContain('正文段落');
  });

  it('shows the explicit empty state for a blank excerpt', async () => {
    const api = fakeApi('   ');
    const target = await mountPreview(api);
    const card = target.querySelector('.hover-card')!;
    expect(card.querySelector('small')?.textContent).toBe('（暂无正文）');
    expect(card.querySelector('.hover-markdown')).toBeNull();
  });

  it('handles an unclosed Markdown fragment without throwing', async () => {
    const api = fakeApi('# 未闭合标题 **粗体没有收尾 `代码');
    const target = await mountPreview(api);
    const card = target.querySelector('.hover-card')!;
    expect(card.querySelector('h1')).not.toBeNull();
    expect(card.textContent).toContain('未闭合标题');
  });
});
