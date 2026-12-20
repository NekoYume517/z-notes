import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import AiMarkdown, { isSafeMarkdownLink } from './AiMarkdown';

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
  vi.restoreAllMocks();
});

function mountMarkdown(text: string, streaming = false): HTMLElement {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = createRoot(target);
  flushSync(() => instance.render(createElement(AiMarkdown, { text, streaming })));
  mounted.push({
    target,
    destroy: () => {
      instance.unmount();
      target.remove();
    },
  });
  return target;
}

const FULL_MARKDOWN = [
  '# 标题一',
  '',
  '## 标题二',
  '',
  '普通段落，**粗体**、*斜体*、~~删除线~~ 和 `行内代码`。',
  '',
  '- 第一项',
  '  - 嵌套项',
  '- [ ] 待办事项',
  '- [x] 已完成事项',
  '',
  '1. 有序一',
  '2. 有序二',
  '',
  '> 引用内容',
  '',
  '```js',
  'const answer = 42;',
  '```',
  '',
  '| 名称 | 值 |',
  '| --- | --- |',
  '| A | 1 |',
  '',
  '---',
  '',
  '[安全链接](https://example.com/path)',
  '[邮件](mailto:test@example.com)',
  '[危险链接](javascript:alert(1))',
  '',
  '<script>window.__aiXss = 1</script>',
  '',
  '<img src=x onerror="window.__aiXss = 1">',
].join('\n');

describe('AiMarkdown', () => {
  it('renders headings, inline marks, lists, task items, quotes, tables and rules', () => {
    const target = mountMarkdown(FULL_MARKDOWN);
    const root = target.querySelector('[data-testid="ai-markdown"]')!;
    expect(root).not.toBeNull();

    expect(root.querySelector('h1')?.textContent).toBe('标题一');
    expect(root.querySelector('h2')?.textContent).toBe('标题二');
    expect(root.querySelector('strong')?.textContent).toBe('粗体');
    expect(root.querySelector('em')?.textContent).toBe('斜体');
    expect(root.querySelector('del')?.textContent).toBe('删除线');
    expect(root.querySelector('code.ai-md-inline-code')?.textContent).toBe('行内代码');
    expect(root.querySelector('p.ai-md-p')?.textContent).toContain('普通段落');

    const lists = root.querySelectorAll('ul.ai-md-list');
    expect(lists.length).toBeGreaterThanOrEqual(2);
    expect(root.textContent).toContain('嵌套项');
    const ordered = root.querySelector('ol.ai-md-list');
    expect(ordered?.getAttribute('start')).toBe('1');
    expect(ordered?.querySelectorAll('li')).toHaveLength(2);

    const taskItems = root.querySelectorAll('li.ai-md-task-item');
    expect(taskItems).toHaveLength(2);
    const boxes = Array.from(root.querySelectorAll<HTMLInputElement>('input.ai-md-checkbox'));
    expect(boxes).toHaveLength(2);
    expect(boxes[0].checked).toBe(false);
    expect(boxes[1].checked).toBe(true);
    expect(boxes[0].disabled).toBe(true);
    expect(taskItems[0].textContent).toContain('待办事项');
    expect(taskItems[1].textContent).toContain('已完成事项');

    expect(root.querySelector('blockquote.ai-md-quote')?.textContent).toContain('引用内容');

    const table = root.querySelector('table.ai-md-table');
    expect(table).not.toBeNull();
    expect(table?.querySelectorAll('th')).toHaveLength(2);
    expect(table?.querySelectorAll('td')).toHaveLength(2);
    expect(table?.textContent).toContain('A');
    expect(root.querySelector('hr.ai-md-hr')).not.toBeNull();
  });

  it('renders fenced code blocks with a language label, highlighting and a working copy button', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const target = mountMarkdown('```python\ndef greet(name):\n    return "hi " + name\n```');
    const block = target.querySelector('[data-testid="ai-code-block"]') as HTMLElement;
    expect(block).not.toBeNull();
    expect(block.dataset.language).toBe('python');
    expect(block.querySelector('.ai-code-lang')?.textContent).toBe('Python');
    const code = block.querySelector('code.ai-code-content');
    expect(code?.textContent).toContain('def greet(name):');
    expect(code?.querySelector('.hljs-keyword')?.textContent).toBe('def');
    expect(code?.querySelector('.hljs-string')?.textContent).toContain('"hi "');

    const copy = block.querySelector('button.ai-code-copy') as HTMLButtonElement;
    expect(copy.getAttribute('aria-label')).toBe('复制代码');
    flushSync(() => copy.click());
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText).toHaveBeenCalledWith('def greet(name):\n    return "hi " + name');
    await vi.waitFor(() => expect(copy.getAttribute('aria-label')).toBe('已复制'));
    expect(copy.textContent).toContain('已复制');
  });

  it('allows only http/https/mailto links and marks them safe', () => {
    expect(isSafeMarkdownLink('https://example.com')).toBe(true);
    expect(isSafeMarkdownLink('http://example.com')).toBe(true);
    expect(isSafeMarkdownLink('mailto:a@b.com')).toBe(true);
    expect(isSafeMarkdownLink('javascript:alert(1)')).toBe(false);
    expect(isSafeMarkdownLink('data:text/html,<script>')).toBe(false);
    expect(isSafeMarkdownLink('/relative/path')).toBe(false);
    expect(isSafeMarkdownLink('')).toBe(false);

    const target = mountMarkdown(FULL_MARKDOWN);
    const links = Array.from(target.querySelectorAll<HTMLAnchorElement>('a.ai-md-link'));
    expect(links).toHaveLength(2);
    expect(links[0].getAttribute('href')).toBe('https://example.com/path');
    expect(links[0].getAttribute('target')).toBe('_blank');
    expect(links[0].getAttribute('rel')).toBe('noopener noreferrer nofollow');
    expect(links[1].getAttribute('href')).toBe('mailto:test@example.com');
    expect(target.querySelector('a[href^="javascript"]')).toBeNull();
    const disabled = target.querySelector('.ai-md-link-disabled');
    expect(disabled?.textContent).toBe('危险链接');
  });

  it('never interprets raw HTML or scripts from model output', () => {
    delete (window as unknown as { __aiXss?: unknown }).__aiXss;
    const target = mountMarkdown(FULL_MARKDOWN);
    expect(target.querySelector('script')).toBeNull();
    expect(target.querySelector('img')).toBeNull();
    expect((window as unknown as { __aiXss?: unknown }).__aiXss).toBeUndefined();
    expect(target.textContent).toContain('<script>window.__aiXss = 1</script>');

    const inline = mountMarkdown('hello <b onclick="x()">raw</b> and <a href="javascript:1">x</a>');
    expect(inline.querySelector('b')).toBeNull();
    expect(inline.querySelector('a')).toBeNull();
    expect(inline.textContent).toContain('hello');
    expect(inline.textContent).toContain('raw');
  });

  it('renders images as safe links instead of loading them', () => {
    const target = mountMarkdown('![说明](https://example.com/a.png) ![坏图](javascript:alert(1))');
    const link = target.querySelector('a.ai-md-image-link');
    expect(link?.getAttribute('href')).toBe('https://example.com/a.png');
    expect(target.querySelector('img')).toBeNull();
    expect(target.querySelector('.ai-md-image-placeholder')?.textContent).toBe('坏图');
  });

  it('throttles streaming updates and renders the final markdown immediately', async () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const instance = createRoot(target);
    const render = (text: string, streaming: boolean) => {
      flushSync(() => instance.render(createElement(AiMarkdown, { text, streaming })));
    };
    render('**第一版**', true);
    // Streaming text is throttled: the initial value is shown immediately.
    expect(target.querySelector('strong')?.textContent).toBe('第一版');
    render('**第一版** 更新', true);
    await vi.waitFor(() => expect(target.textContent).toContain('更新'));
    render('## 最终标题', false);
    expect(target.querySelector('h2')?.textContent).toBe('最终标题');
    instance.unmount();
    target.remove();
  });

  it('keeps completed Markdown chunks mounted while only the live tail streams', async () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const instance = createRoot(target);
    const render = (text: string, streaming: boolean) => {
      flushSync(() => instance.render(createElement(AiMarkdown, { text, streaming })));
    };
    render('# 标题\n\n第一段。\n\n第二段开始', true);
    await vi.waitFor(() => expect(target.querySelector('h1')?.textContent).toBe('标题'));
    const heading = target.querySelector('h1')!;
    const firstParagraph = target.querySelectorAll('p.ai-md-p')[0]!;
    expect(firstParagraph.textContent).toBe('第一段。');

    render('# 标题\n\n第一段。\n\n第二段开始，继续输出更多内容', true);
    await vi.waitFor(() => expect(target.textContent).toContain('继续输出更多内容'));
    // Completed blocks were memoized: their DOM nodes are reused untouched.
    expect(target.querySelector('h1')).toBe(heading);
    expect(target.querySelectorAll('p.ai-md-p')[0]).toBe(firstParagraph);
    expect(firstParagraph.textContent).toBe('第一段。');
    instance.unmount();
    target.remove();
  });

  it('defers highlighting an unclosed streaming code fence until it closes', async () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const instance = createRoot(target);
    const render = (text: string, streaming: boolean) => {
      flushSync(() => instance.render(createElement(AiMarkdown, { text, streaming })));
    };
    render('说明\n\n```js\nconst a = 1;\n', true);
    await vi.waitFor(() => expect(target.querySelector('.ai-code-block')).not.toBeNull());
    expect(target.querySelector('.ai-code-content .hljs-keyword')).toBeNull();

    render('说明\n\n```js\nconst a = 1;\n```', false);
    expect(target.querySelector('.ai-code-content .hljs-keyword')?.textContent).toBe('const');

    // A closed fence highlights even while the surrounding reply streams.
    render('```js\nconst b = 2;\n```\n\n继续', true);
    expect(target.querySelectorAll('.ai-code-content .hljs-keyword')[0]?.textContent).toBe('const');
    instance.unmount();
    target.remove();
  });

  it('escapes code block source so markup in model output stays literal text', () => {
    const target = mountMarkdown('```html\n<script>alert("x")</script> & <b>bold</b>\n```');
    const block = target.querySelector('.ai-code-block')!;
    expect(block.querySelector('script')).toBeNull();
    expect(block.querySelector('b')).toBeNull();
    expect(block.querySelector('.ai-code-content')?.textContent).toBe(
      '<script>alert("x")</script> & <b>bold</b>',
    );
  });

  it('renders very large code blocks as plain text without token spans', async () => {
    const text = '```js\n' + 'const value = 1; // line\n'.repeat(2200) + '```';
    const target = mountMarkdown(text, false);
    const code = target.querySelector('.ai-code-content') as HTMLElement;
    expect(code).not.toBeNull();
    expect(code.textContent).toContain('const value = 1; // line');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(code.querySelectorAll('span').length).toBe(0);
  });

  it('highlights large code blocks asynchronously without blocking the first render', async () => {
    const lines = Array.from({ length: 260 }, (_, i) => `const value${i} = ${i} * 2; // line ${i}`);
    const text = '```js\n' + lines.join('\n') + '\n```';
    const target = mountMarkdown(text, false);
    const block = target.querySelector('.ai-code-block');
    expect(block).not.toBeNull();
    expect(block!.querySelector('.ai-code-content')?.textContent).toContain('const value0 = 0 * 2;');
    await vi.waitFor(
      () => expect(block!.querySelector('.ai-code-content .hljs-keyword')?.textContent).toBe('const'),
      { timeout: 3000 },
    );
  });
});
