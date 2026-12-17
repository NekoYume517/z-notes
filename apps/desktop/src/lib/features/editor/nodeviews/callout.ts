/**
 * Node view for Docmost `callout` blocks (`:::info … :::`).
 *
 * Renders a full-width tinted card with a type icon on the left and the
 * editable block content on the right. The Markdown node keeps the raw type
 * token (including unknown/custom types); `normalizeCalloutType` maps it to a
 * known visual palette so unknown types degrade gracefully to the neutral
 * `default` style instead of breaking.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { NodeView } from 'prosemirror-view';

import { ICONS, type IconName } from '../../../design/icon/icons';
import './DocmostBlocks.css';

const SVG_NS = 'http://www.w3.org/2000/svg';

export const CALLOUT_TYPES = ['default', 'info', 'note', 'success', 'warning', 'danger'] as const;
export type CalloutType = (typeof CALLOUT_TYPES)[number];

export const CALLOUT_LABELS: Readonly<Record<CalloutType, string>> = {
  default: '提示',
  info: '信息',
  note: '笔记',
  success: '成功',
  warning: '警告',
  danger: '危险',
};

const CALLOUT_ICONS: Readonly<Record<CalloutType, IconName>> = {
  default: 'callout-default',
  info: 'callout-info',
  note: 'callout-note',
  success: 'callout-success',
  warning: 'callout-warning',
  danger: 'callout-danger',
};

/** Map any Docmost callout type token onto the visual palette. */
export function normalizeCalloutType(value: unknown): CalloutType {
  const raw = String(value ?? '').trim().toLowerCase();
  return (CALLOUT_TYPES as readonly string[]).includes(raw)
    ? (raw as CalloutType)
    : 'default';
}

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

export function createCalloutNodeView(node: PMNode): NodeView {
  let current = node;

  const dom = document.createElement('div');
  dom.className = 'znote-callout';

  const icon = document.createElement('span');
  icon.className = 'znote-callout-icon';
  icon.setAttribute('contenteditable', 'false');
  icon.setAttribute('aria-hidden', 'true');

  const contentDOM = document.createElement('div');
  contentDOM.className = 'znote-callout-content';

  dom.append(icon, contentDOM);

  const sync = (next: PMNode): void => {
    const rawType = String(next.attrs.type ?? '').trim() || 'info';
    const kind = normalizeCalloutType(rawType);
    dom.dataset.calloutType = rawType;
    dom.dataset.calloutKind = kind;
    const label = CALLOUT_LABELS[kind];
    dom.setAttribute('aria-label', `提示框：${label}`);
    dom.title = `提示框：${label}`;
    icon.replaceChildren(iconSvg(CALLOUT_ICONS[kind]));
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
      return event.target instanceof Node && icon.contains(event.target);
    },
  };
}

export default createCalloutNodeView;
