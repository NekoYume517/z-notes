import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import ReleaseNotes, { isSafeReleaseImage, isSafeReleaseLink } from './ReleaseNotes';

const mounted: Array<{ target: HTMLElement; destroy: () => void }> = [];

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.destroy();
});

function mountNotes(source: string): HTMLElement {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const instance = createRoot(target);
  flushSync(() => instance.render(createElement(ReleaseNotes, { source })));
  mounted.push({
    target,
    destroy: () => {
      instance.unmount();
      target.remove();
    },
  });
  return target;
}

function readUpdateFile(name: string): string {
  const relativePath = `src/lib/features/update/${name}`;
  const base = [process.cwd(), resolve(process.cwd(), 'apps/desktop')].find((candidate) =>
    existsSync(resolve(candidate, relativePath)),
  );
  if (!base) throw new Error('Could not locate ' + name);
  return readFileSync(resolve(base, relativePath), 'utf8');
}

describe('ReleaseNotes Markdown rendering', () => {
  it('renders headings, lists, bold text, inline code, code blocks, tables and links as DOM', () => {
    const target = mountNotes(
      [
        '## 更新内容',
        '',
        '- **新功能**：支持 [发布页](https://github.com/NekoYume517/z-notes/releases) 链接',
        '- 修复 `inline` 代码',
        '',
        '```ts',
        'const answer = 42;',
        '```',
        '',
        '| 列 | 值 |',
        '| --- | --- |',
        '| A | 1 |',
      ].join('\n'),
    );
    expect(target.querySelector('h2')?.textContent).toBe('更新内容');
    const items = target.querySelectorAll('li');
    expect(items.length).toBe(2);
    expect(items[0].querySelector('strong')?.textContent).toBe('新功能');
    const link = items[0].querySelector('a') as HTMLAnchorElement;
    expect(link).not.toBeNull();
    expect(link.getAttribute('href')).toBe('https://github.com/NekoYume517/z-notes/releases');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(link.getAttribute('rel')).toContain('noreferrer');
    expect(items[1].querySelector('code')?.textContent).toBe('inline');
    const pre = target.querySelector('.release-notes-code');
    expect(pre?.getAttribute('data-language')).toBe('ts');
    expect(pre?.querySelector('pre code')?.textContent).toContain('const answer = 42;');
    expect(target.querySelector('table th')?.textContent).toBe('列');
    expect(target.querySelector('table td')?.textContent).toBe('A');
    // Markdown syntax is gone from the rendered text.
    expect(target.textContent).not.toContain('##');
    expect(target.textContent).not.toContain('**');
    expect(target.textContent).not.toContain('```');
  });

  it('escapes raw HTML and script tags instead of executing them', () => {
    const target = mountNotes(
      '正常内容\n\n<script>window.__releaseNotesPwned = true</script>\n\n<img src=x onerror="window.__releaseNotesPwned = true">',
    );
    expect(target.querySelector('script')).toBeNull();
    expect(target.querySelector('img')).toBeNull();
    expect(target.textContent).toContain('<script>window.__releaseNotesPwned = true</script>');
    expect((window as unknown as { __releaseNotesPwned?: boolean }).__releaseNotesPwned).toBeUndefined();
  });

  it('never renders unsafe link or image destinations', () => {
    const target = mountNotes(
      '[坏链接](javascript:alert(1)) [数据链接](data:text/html,hi) ![图](javascript:alert(1)) ![远程图](https://example.com/a.png)',
    );
    const anchors = Array.from(target.querySelectorAll('a'));
    expect(anchors.every((a) => /^https?:\/\//.test(a.getAttribute('href') ?? ''))).toBe(true);
    expect(target.querySelector('a[href^="javascript"]')).toBeNull();
    const image = target.querySelector('img') as HTMLImageElement;
    expect(image?.getAttribute('src')).toBe('https://example.com/a.png');
    expect(image?.getAttribute('loading')).toBe('lazy');
    expect(isSafeReleaseLink('mailto:hi@example.com')).toBe(true);
    expect(isSafeReleaseLink('ftp://example.com')).toBe(false);
    expect(isSafeReleaseImage('data:image/png;base64,aaa')).toBe(false);
  });

  it('renders task lists and blockquotes and shows an empty-state text for blank notes', () => {
    const target = mountNotes('- [x] 已完成\n- [ ] 待办\n\n> 引用说明');
    const boxes = target.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(boxes.length).toBe(2);
    expect(boxes[0].checked).toBe(true);
    expect(boxes[1].checked).toBe(false);
    expect(target.querySelector('blockquote')?.textContent).toContain('引用说明');

    const empty = mountNotes('   ');
    expect(empty.textContent).toContain('此版本没有提供更新说明');
  });

  it('keeps long release notes inside a scrollable container', () => {
    const long = Array.from({ length: 60 }, (_, index) => `- 第 ${index + 1} 条更新`).join('\n');
    const target = mountNotes(long);
    expect(target.querySelectorAll('li').length).toBe(60);

    const promptCss = readUpdateFile('UpdatePrompt.css');
    expect(promptCss).toMatch(/\.update-prompt-notes\s*\{[^}]*max-height:/);
    expect(promptCss).toMatch(/\.update-prompt-notes\s*\{[^}]*overflow-y:\s*auto/);
    const settingsCss = readUpdateFile('UpdateSettingsSection.css');
    expect(settingsCss).toMatch(/\.update-notes-scroll\s*\{[^}]*max-height:/);
    expect(settingsCss).toMatch(/\.update-notes-scroll\s*\{[^}]*overflow-y:\s*auto/);
  });
});
