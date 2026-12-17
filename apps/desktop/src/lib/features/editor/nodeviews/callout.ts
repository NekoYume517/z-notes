/**
 * Node view for Docmost `callout` blocks (`:::info … :::`).
 *
 * Renders a full-width tinted card with a clickable type button on the left
 * and the editable block content on the right. The Markdown node keeps the raw
 * type token (including unknown/custom types); `normalizeCalloutType` maps it
 * to a known visual palette so unknown types degrade gracefully to the neutral
 * `default` style instead of breaking.
 *
 * Clicking the type button opens a compact type picker anchored at the mouse
 * coordinates (fixed to the viewport so the card never clips it). The same
 * six type choices are also available from the editor context menu when the
 * caret is inside a callout.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { EditorView, NodeView } from 'prosemirror-view';

import { ICONS, type IconName } from '../../../design/icon/icons';
import {
  CALLOUT_ICONS,
  CALLOUT_LABELS,
  CALLOUT_TYPES,
  CALLOUT_TYPE_OPTIONS,
  normalizeCalloutType,
  type CalloutType,
} from '../calloutModel';
import { clampContextMenuPosition } from '../contextMenu';
import './DocmostBlocks.css';

export {
  CALLOUT_ICONS,
  CALLOUT_LABELS,
  CALLOUT_TYPES,
  normalizeCalloutType,
};
export type { CalloutType };

const SVG_NS = 'http://www.w3.org/2000/svg';
const PICKER_EDGE = 8;

function iconSvg(name: IconName, size = 18): SVGSVGElement {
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

export function createCalloutNodeView(
  node: PMNode,
  view: EditorView,
  getPos: () => number | undefined,
): NodeView {
  let current = node;
  let menu: HTMLDivElement | null = null;
  let menuCleanup: (() => void) | null = null;
  let destroyed = false;

  const dom = document.createElement('div');
  dom.className = 'znote-callout';

  const icon = document.createElement('button');
  icon.type = 'button';
  icon.className = 'znote-callout-icon';
  icon.setAttribute('contenteditable', 'false');
  icon.setAttribute('aria-haspopup', 'menu');
  icon.setAttribute('aria-expanded', 'false');

  const contentDOM = document.createElement('div');
  contentDOM.className = 'znote-callout-content';

  dom.append(icon, contentDOM);

  const currentKind = (): CalloutType =>
    normalizeCalloutType(String(current.attrs.type ?? '').trim() || 'info');

  function updatePickerSelection(): void {
    if (!menu) return;
    const kind = currentKind();
    for (const option of Array.from(
      menu.querySelectorAll<HTMLButtonElement>('.znote-callout-picker-option'),
    )) {
      const checked = option.dataset.calloutType === kind;
      option.setAttribute('aria-checked', String(checked));
      option.classList.toggle('active', checked);
    }
  }

  function closePicker(restoreFocus: boolean): void {
    if (!menu) return;
    const panel = menu;
    const cleanup = menuCleanup;
    menu = null;
    menuCleanup = null;
    cleanup?.();
    panel.remove();
    icon.setAttribute('aria-expanded', 'false');
    if (restoreFocus && !destroyed) icon.focus();
  }

  function chooseType(nextType: CalloutType): void {
    const pos = getPos();
    closePicker(false);
    if (destroyed || typeof pos !== 'number') return;
    const previous = String(current.attrs.type ?? '').trim() || 'info';
    if (previous !== nextType) {
      view.dispatch(
        view.state.tr.setNodeMarkup(pos, undefined, {
          ...current.attrs,
          type: nextType,
        }),
      );
    }
    if (!destroyed) view.focus();
  }

  function placePicker(panel: HTMLDivElement, x: number, y: number): void {
    const viewportWidth = window.innerWidth || 1024;
    const viewportHeight = window.innerHeight || 768;
    const width = panel.offsetWidth || 220;
    const height = panel.offsetHeight || 44;
    const rect = icon.getBoundingClientRect();
    const anchorX = Number.isFinite(x) && x > 0 ? x : rect.left + rect.width / 2;
    const anchorY = Number.isFinite(y) && y > 0 ? y : rect.bottom;
    let left = Math.max(PICKER_EDGE, Math.min(anchorX - 16, viewportWidth - width - PICKER_EDGE));
    let top = anchorY + 8;
    if (top + height > viewportHeight - PICKER_EDGE) {
      const above = anchorY - height - 8;
      top = above >= PICKER_EDGE ? above : Math.max(PICKER_EDGE, viewportHeight - height - PICKER_EDGE);
    }
    const clamped = clampContextMenuPosition(
      left,
      top,
      width,
      height,
      viewportWidth,
      viewportHeight,
      PICKER_EDGE,
    );
    panel.style.left = `${Math.round(clamped.left)}px`;
    panel.style.top = `${Math.round(clamped.top)}px`;
  }

  function openPicker(x: number, y: number): void {
    if (menu) closePicker(false);
    const panel = document.createElement('div');
    panel.className = 'znote-callout-picker';
    panel.setAttribute('role', 'menu');
    panel.setAttribute('aria-label', '更改提示框类型');

    const kind = currentKind();
    const buttons: HTMLButtonElement[] = [];
    for (const option of CALLOUT_TYPE_OPTIONS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'znote-callout-picker-option';
      button.setAttribute('role', 'menuitemradio');
      button.setAttribute('aria-checked', String(option.type === kind));
      button.setAttribute('aria-label', option.label);
      button.title = option.label;
      button.dataset.calloutType = option.type;
      if (option.type === kind) button.classList.add('active');
      button.appendChild(iconSvg(option.icon));
      button.addEventListener('mousedown', (event) => event.preventDefault());
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        chooseType(option.type);
      });
      buttons.push(button);
      panel.appendChild(button);
    }

    const moveFocus = (delta: 1 | -1): void => {
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = index < 0 ? 0 : (index + delta + buttons.length) % buttons.length;
      buttons[next]?.focus();
    };
    panel.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault();
        moveFocus(1);
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault();
        moveFocus(-1);
      }
    });

    document.body.appendChild(panel);
    menu = panel;
    icon.setAttribute('aria-expanded', 'true');
    placePicker(panel, x, y);

    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (panel.contains(target) || icon.contains(target)) return;
      closePicker(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      closePicker(true);
    };
    const onScroll = (event: Event): void => {
      const target = event.target;
      if (target instanceof Node && panel.contains(target)) return;
      closePicker(false);
    };
    const onResize = (): void => closePicker(false);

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

    const active = buttons.find((button) => button.classList.contains('active')) ?? buttons[0];
    active?.focus();
  }

  const onIconClick = (event: MouseEvent): void => {
    event.preventDefault();
    event.stopPropagation();
    if (menu) {
      closePicker(true);
      return;
    }
    openPicker(event.clientX, event.clientY);
  };
  icon.addEventListener('click', onIconClick);

  const sync = (next: PMNode): void => {
    const rawType = String(next.attrs.type ?? '').trim() || 'info';
    const kind = normalizeCalloutType(rawType);
    dom.dataset.calloutType = rawType;
    dom.dataset.calloutKind = kind;
    const label = CALLOUT_LABELS[kind];
    dom.setAttribute('aria-label', `提示框：${label}`);
    dom.title = `提示框：${label}`;
    icon.setAttribute('aria-label', `更改提示框类型：${label}`);
    icon.title = `更改提示框类型：${label}`;
    icon.replaceChildren(iconSvg(CALLOUT_ICONS[kind]));
    updatePickerSelection();
  };

  sync(current);

  return {
    dom,
    contentDOM,
    update(updated: PMNode): boolean {
      if (updated.type !== current.type) return false;
      current = updated;
      sync(updated);
      return true;
    },
    ignoreMutation(mutation): boolean {
      if (mutation.type === 'attributes') return true;
      return !(mutation.target instanceof Node && contentDOM.contains(mutation.target));
    },
    stopEvent(event: Event): boolean {
      // Let right-click bubble to the editor so the callout type row appears.
      if (event.type === 'contextmenu') return false;
      return event.target instanceof Node && icon.contains(event.target);
    },
    destroy(): void {
      destroyed = true;
      closePicker(false);
      icon.removeEventListener('click', onIconClick);
    },
  };
}

export default createCalloutNodeView;
