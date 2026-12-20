/**
 * Node view for `code_block`: a card with a language selector / copy header
 * above the editable code text. Syntax colouring itself is applied by the
 * `codeHighlightPlugin` inline decorations; this view only owns the chrome and
 * the language menu.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { EditorView, NodeView } from 'prosemirror-view';

import { ICONS, type IconName } from '../../../design/icon/icons';
import {
  markCodeBlockNear,
  setCodeHighlightLazyGating,
} from '../codeHighlight';
import { observeNearViewport } from '../lazyVisibility';
import { showToast } from '../../../components/toast';
import {
  customLanguageCandidate,
  filterLanguagePresets,
  findLanguagePreset,
  languageFromParams,
  languageLabel,
  paramsWithLanguage,
  type CodeLanguagePreset,
} from '../codeLanguages';
import './CodeBlock.css';

const SVG_NS = 'http://www.w3.org/2000/svg';
const COPY_FEEDBACK_MS = 1500;

function iconSvg(name: IconName, size: number): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.style.flex = 'none';
  for (const d of ICONS[name].paths) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  return svg;
}

function legacyCopy(text: string): boolean {
  if (typeof document.execCommand !== 'function' || !document.body) return false;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-9999px';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  area.remove();
  return ok;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Clipboard permissions can be denied; try the legacy path below.
  }
  return legacyCopy(text);
}

function sameLanguage(a: string, b: string): boolean {
  const presetA = findLanguagePreset(a);
  const presetB = findLanguagePreset(b);
  if (presetA || presetB) {
    return (presetA?.id ?? a.trim().toLowerCase()) === (presetB?.id ?? b.trim().toLowerCase());
  }
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

// Real browsers gate highlight.js work to code blocks near the viewport.
if (typeof IntersectionObserver !== 'undefined') {
  setCodeHighlightLazyGating(true);
}

interface MenuEntry {
  value: string;
  label: string;
  preset?: CodeLanguagePreset;
  custom?: boolean;
}

export function createCodeBlockNodeView(
  node: PMNode,
  view: EditorView,
  getPos: () => number | undefined,
): NodeView {
  let current = node;
  let menu: HTMLDivElement | null = null;
  let menuCleanup: (() => void) | null = null;
  let menuReturnFocus: HTMLElement | null = null;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let destroyed = false;
  let near = false;

  const dom = document.createElement('div');
  dom.className = 'znote-code-block';

  const header = document.createElement('div');
  header.className = 'znote-code-header';
  header.setAttribute('contenteditable', 'false');
  header.setAttribute('role', 'toolbar');
  header.setAttribute('aria-label', '代码块工具栏');

  const langButton = document.createElement('button');
  langButton.type = 'button';
  langButton.className = 'znote-code-lang';
  langButton.setAttribute('aria-haspopup', 'menu');
  langButton.setAttribute('aria-expanded', 'false');

  const langLabel = document.createElement('span');
  langLabel.className = 'znote-code-lang-label';

  const langChevron = document.createElement('span');
  langChevron.className = 'znote-code-lang-chevron';
  langChevron.appendChild(iconSvg('chevron-down', 12));

  langButton.append(langLabel, langChevron);

  const copyButton = document.createElement('button');
  copyButton.type = 'button';
  copyButton.className = 'znote-code-copy';
  copyButton.setAttribute('aria-label', '复制代码');
  copyButton.title = '复制代码';

  const copyIcon = document.createElement('span');
  copyIcon.className = 'znote-code-copy-icon';
  copyIcon.appendChild(iconSvg('copy', 13));

  const copyLabel = document.createElement('span');
  copyLabel.className = 'znote-code-copy-label';
  copyLabel.textContent = '复制';

  copyButton.append(copyIcon, copyLabel);
  header.append(langButton, copyButton);

  const pre = document.createElement('pre');
  pre.className = 'znote-code-pre';

  const code = document.createElement('code');
  code.className = 'znote-code-content hljs';
  code.setAttribute('spellcheck', 'false');
  pre.appendChild(code);
  dom.append(header, pre);

  const contentDOM = code;

  const markNear = (): void => {
    const pos = getPos();
    if (typeof pos === 'number') markCodeBlockNear(pos, view);
  };

  const visibility = observeNearViewport(
    dom,
    () => {
      if (destroyed || near) return;
      near = true;
      markNear();
    },
    { rootMargin: '900px 0px' },
  );

  function sync(next: PMNode): void {
    const language = languageFromParams(next.attrs.params);
    const label = languageLabel(language);
    langLabel.textContent = label;
    langButton.setAttribute('aria-label', `代码语言：${label}`);
    langButton.title = `代码语言：${label}（点击更换）`;
    langButton.dataset.language = language;
    dom.dataset.language = language;
    code.dataset.language = language;
    code.className =
      'znote-code-content hljs' + (language ? ` language-${language}` : '');
  }

  function revertCopy(): void {
    if (copyTimer !== undefined) {
      clearTimeout(copyTimer);
      copyTimer = undefined;
    }
    copyButton.classList.remove('copied');
    copyButton.setAttribute('aria-label', '复制代码');
    copyLabel.textContent = '复制';
    copyIcon.textContent = '';
    copyIcon.appendChild(iconSvg('copy', 13));
  }

  async function handleCopyClick(): Promise<void> {
    const ok = await copyText(current.textContent);
    if (destroyed) return;
    if (!ok) {
      showToast('复制失败，请检查剪贴板权限', 'error');
      return;
    }
    showToast('已复制代码', 'success');
    if (copyTimer !== undefined) clearTimeout(copyTimer);
    copyButton.classList.add('copied');
    copyButton.setAttribute('aria-label', '已复制');
    copyLabel.textContent = '已复制';
    copyIcon.textContent = '';
    copyIcon.appendChild(iconSvg('check', 13));
    copyTimer = setTimeout(() => {
      copyTimer = undefined;
      if (!destroyed) revertCopy();
    }, COPY_FEEDBACK_MS);
  }

  function placeMenu(): void {
    if (!menu) return;
    const rect = langButton.getBoundingClientRect();
    const viewportWidth = window.innerWidth || 1024;
    const viewportHeight = window.innerHeight || 768;
    const margin = 8;
    const gap = 6;
    const width = Math.min(260, Math.max(160, viewportWidth - margin * 2));
    menu.style.width = `${width}px`;
    menu.style.maxHeight = `${Math.max(120, Math.min(340, viewportHeight - margin * 2))}px`;
    const height = menu.offsetHeight || 320;
    const left = Math.max(margin, Math.min(rect.left, viewportWidth - width - margin));
    let top = rect.bottom + gap;
    if (top + height > viewportHeight - margin) {
      const above = rect.top - gap - height;
      top = above >= margin ? above : Math.max(margin, viewportHeight - height - margin);
    }
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  function closeMenu(refocus: boolean): void {
    if (!menu) return;
    const panel = menu;
    const cleanup = menuCleanup;
    const returnFocus = menuReturnFocus;
    menu = null;
    menuCleanup = null;
    menuReturnFocus = null;
    cleanup?.();
    panel.remove();
    langButton.setAttribute('aria-expanded', 'false');
    if (refocus && !destroyed) {
      const target =
        returnFocus && returnFocus.isConnected && returnFocus !== document.body
          ? returnFocus
          : langButton;
      target.focus();
    }
  }

  function chooseLanguage(value: string): void {
    const pos = getPos();
    closeMenu(false);
    if (typeof pos !== 'number') return;
    const previous = String(current.attrs.params ?? '').trim();
    const nextParams = paramsWithLanguage(previous, value);
    if (nextParams !== previous) {
      view.dispatch(
        view.state.tr.setNodeMarkup(pos, undefined, {
          ...current.attrs,
          params: nextParams,
        }),
      );
    }
    if (!destroyed) view.focus();
  }

  function openMenu(): void {
    if (menu) return;
    menuReturnFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const panel = document.createElement('div');
    panel.className = 'znote-code-lang-menu';
    panel.setAttribute('role', 'menu');
    panel.setAttribute('aria-label', '选择代码语言');
    panel.tabIndex = -1;

    const search = document.createElement('input');
    search.type = 'text';
    search.className = 'znote-code-lang-search';
    search.placeholder = '搜索或输入自定义类型…';
    search.setAttribute('aria-label', '搜索或输入代码语言');
    search.spellcheck = false;
    search.autocomplete = 'off';

    const optionsBox = document.createElement('div');
    optionsBox.className = 'znote-code-lang-options';
    panel.append(search, optionsBox);

    let query = '';
    let activeIndex = 0;
    let entries: MenuEntry[] = [];

    const currentLanguage = (): string => languageFromParams(current.attrs.params);

    const renderOptions = (): void => {
      const presets = filterLanguagePresets(query);
      const custom = customLanguageCandidate(query);
      const list: MenuEntry[] = presets.map((preset) => ({
        value: preset.id,
        label: preset.label,
        preset,
      }));
      if (custom && !list.some((entry) => sameLanguage(entry.value, custom))) {
        list.push({
          value: custom,
          label: `使用自定义类型 “${custom}”`,
          custom: true,
        });
      }
      entries = list;
      if (activeIndex >= entries.length) activeIndex = Math.max(0, entries.length - 1);
      optionsBox.textContent = '';
      if (entries.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'znote-code-lang-empty';
        empty.textContent = '没有匹配的语言';
        optionsBox.appendChild(empty);
        return;
      }
      const activeLanguage = currentLanguage();
      entries.forEach((entry, index) => {
        const option = document.createElement('button');
        option.type = 'button';
        option.className =
          'znote-code-lang-option' +
          (entry.custom ? ' custom' : '') +
          (index === activeIndex ? ' active' : '');
        option.setAttribute('role', 'menuitemradio');
        const checked = !entry.custom && sameLanguage(activeLanguage, entry.value);
        option.setAttribute('aria-checked', String(checked));
        option.dataset.language = entry.value;
        const label = document.createElement('span');
        label.className = 'znote-code-lang-option-label';
        label.textContent = entry.label;
        option.appendChild(label);
        if (checked) {
          const check = document.createElement('span');
          check.className = 'znote-code-lang-check';
          check.appendChild(iconSvg('check', 14));
          option.appendChild(check);
        }
        option.addEventListener('click', (event) => {
          event.preventDefault();
          chooseLanguage(entry.value);
        });
        option.addEventListener('mousedown', (event) => {
          // Keep focus in the search field until the click handler runs.
          event.preventDefault();
        });
        optionsBox.appendChild(option);
      });
    };

    const moveActive = (delta: 1 | -1): void => {
      if (entries.length === 0) return;
      activeIndex = (activeIndex + delta + entries.length) % entries.length;
      renderOptions();
      if (typeof optionsBox.querySelector('.active')?.scrollIntoView === 'function') {
        optionsBox.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
      }
    };

    const activateActive = (): void => {
      const entry = entries[activeIndex];
      if (entry) chooseLanguage(entry.value);
    };

    search.addEventListener('input', () => {
      query = search.value;
      activeIndex = 0;
      renderOptions();
      placeMenu();
    });
    search.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        moveActive(1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        moveActive(-1);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        activateActive();
      }
    });

    document.body.appendChild(panel);
    menu = panel;
    langButton.setAttribute('aria-expanded', 'true');
    renderOptions();
    placeMenu();
    search.focus();

    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panel.contains(target) || langButton.contains(target)) return;
      closeMenu(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    };
    const onScroll = (event: Event): void => {
      const target = event.target;
      if (target instanceof Node && panel.contains(target)) return;
      closeMenu(false);
    };
    const onResize = (): void => {
      closeMenu(false);
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    menuCleanup = () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }

  langButton.addEventListener('click', () => {
    if (menu) closeMenu(true);
    else openMenu();
  });
  copyButton.addEventListener('click', () => {
    void handleCopyClick();
  });
  const onHeaderMouseDown = (event: MouseEvent): void => {
    const target = event.target;
    if (target instanceof Element && target.closest('button')) event.preventDefault();
  };
  header.addEventListener('mousedown', onHeaderMouseDown);

  sync(current);

  return {
    dom,
    contentDOM,
    update(updated: PMNode): boolean {
      if (updated.type !== current.type) return false;
      current = updated;
      sync(updated);
      if (near) markNear();
      return true;
    },
    stopEvent(event: Event): boolean {
      return event.target instanceof Node && header.contains(event.target);
    },
    ignoreMutation(mutation): boolean {
      if (mutation.type === 'attributes') return true;
      return !(mutation.target instanceof Node && contentDOM.contains(mutation.target));
    },
    destroy(): void {
      destroyed = true;
      visibility.destroy();
      closeMenu(false);
      if (copyTimer !== undefined) clearTimeout(copyTimer);
      copyTimer = undefined;
      header.removeEventListener('mousedown', onHeaderMouseDown);
    },
  };
}

export default createCodeBlockNodeView;
