/**
 * Node view + keyboard/selection plugin for Docmost toggle blocks
 * (`<details markdown="1"><summary>…</summary>…</details>`).
 *
 * The DOM is a card with a rounded chevron toggle button on the left and one
 * ProseMirror content hole holding the `details_summary` (inline) and
 * `details_content` (blocks) children. The `open` attribute lives on the node
 * so toggling is undoable and persists through Markdown (`<details … open>`).
 */
import type { Node as PMNode } from 'prosemirror-model';
import { Plugin, PluginKey, TextSelection } from 'prosemirror-state';
import type { EditorView, NodeView } from 'prosemirror-view';

import { ICONS, type IconName } from '../../../design/icon/icons';
import {
  backspaceInDocmostBlock,
  exitCalloutOnEnter,
} from '../docmostBlockOps';
import './DocmostBlocks.css';

const SVG_NS = 'http://www.w3.org/2000/svg';

function iconSvg(name: IconName, size = 12): SVGSVGElement {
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

export function createDetailsNodeView(
  node: PMNode,
  view: EditorView,
  getPos: () => number | undefined,
): NodeView {
  let current = node;

  const dom = document.createElement('div');
  dom.className = 'znote-details';

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'znote-details-toggle';
  toggle.appendChild(iconSvg('chevron-right', 12));

  const contentDOM = document.createElement('div');
  contentDOM.className = 'znote-details-body';

  dom.append(toggle, contentDOM);

  const sync = (next: PMNode): void => {
    const open = next.attrs.open === true;
    dom.dataset.open = String(open);
    if (open) dom.setAttribute('open', '');
    else dom.removeAttribute('open');
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', open ? '收起详情' : '展开详情');
    toggle.title = open ? '收起详情' : '展开详情';
  };

  const onToggle = (event: MouseEvent): void => {
    event.preventDefault();
    event.stopPropagation();
    const pos = getPos();
    if (typeof pos !== 'number') return;
    const nextOpen = current.attrs.open !== true;
    const tr = view.state.tr.setNodeMarkup(pos, undefined, {
      ...current.attrs,
      open: nextOpen,
    });
    if (!nextOpen) {
      // Collapsing while the caret sits in the body would hide the cursor;
      // move it to the end of the summary first.
      const summary = current.firstChild;
      const contentNodePos = pos + 1 + (summary ? summary.nodeSize : 0);
      const selection = view.state.selection;
      if (selection.to >= contentNodePos) {
        const summaryEnd = Math.max(pos + 2, contentNodePos - 1);
        tr.setSelection(TextSelection.near(tr.doc.resolve(summaryEnd), -1));
      }
    }
    view.dispatch(tr);
  };

  const onToggleMouseDown = (event: MouseEvent): void => event.preventDefault();
  toggle.addEventListener('mousedown', onToggleMouseDown);
  toggle.addEventListener('click', onToggle);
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
    stopEvent(event: Event): boolean {
      return event.target instanceof Node && toggle.contains(event.target);
    },
    ignoreMutation(mutation): boolean {
      if (mutation.type === 'attributes') return true;
      return !(mutation.target instanceof Node && contentDOM.contains(mutation.target));
    },
    destroy(): void {
      toggle.removeEventListener('mousedown', onToggleMouseDown);
      toggle.removeEventListener('click', onToggle);
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Keyboard + selection behaviour                                              */
/* -------------------------------------------------------------------------- */

export const detailsBehaviorKey = new PluginKey('znotes-details-behavior');

function closedDetailsWithSelectionInBody(
  state: EditorView['state'],
): { pos: number; node: PMNode } | null {
  for (const $pos of [state.selection.$from, state.selection.$to]) {
    for (let depth = $pos.depth; depth >= 1; depth -= 1) {
      const node = $pos.node(depth);
      if (node.type.name !== 'details') continue;
      // Children: 0 = details_summary, 1 = details_content.
      if (node.attrs.open !== true && $pos.index(depth) >= 1) {
        return { pos: $pos.before(depth), node };
      }
      break;
    }
  }
  return null;
}

/**
 * - Enter inside a toggle's summary moves into its body (opening it if
 *   needed), matching Docmost.
 * - Enter on a callout's trailing empty paragraph exits to a new paragraph
 *   below the callout.
 * - Backspace at the start of a summary (or inside an empty callout) unwraps
 *   or removes the Docmost block instead of getting stuck.
 * - Any selection that lands in a collapsed body auto-expands the toggle, so
 *   the caret can never be hidden behind `display:none` content.
 */
export const detailsBehaviorPlugin = new Plugin({
  key: detailsBehaviorKey,
  props: {
    handleKeyDown(view: EditorView, event: KeyboardEvent): boolean {
      if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
      if (event.isComposing) return false;
      const { state } = view;
      if (event.key === 'Backspace') {
        if (!state.selection.empty) return false;
        const tr = backspaceInDocmostBlock(state);
        if (!tr) return false;
        event.preventDefault();
        view.dispatch(tr.scrollIntoView());
        return true;
      }
      if (event.key !== 'Enter') return false;
      if (!state.selection.empty) return false;
      const $from = state.selection.$from;
      if ($from.parent.type.name === 'details_summary') {
        const detailsDepth = $from.depth - 1;
        if (detailsDepth < 1) return false;
        const detailsNode = $from.node(detailsDepth);
        if (detailsNode.type.name !== 'details') return false;
        const pos = $from.before(detailsDepth);
        const summary = detailsNode.firstChild;
        const content = detailsNode.childCount > 1 ? detailsNode.child(1) : null;
        const contentNodePos = pos + 1 + (summary ? summary.nodeSize : 0);
        const tr = state.tr;
        if (detailsNode.attrs.open !== true) {
          tr.setNodeMarkup(pos, undefined, { ...detailsNode.attrs, open: true });
        }
        const first = content?.firstChild;
        const target = first?.isTextblock
          ? contentNodePos + 2
          : contentNodePos + 1;
        tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(target, tr.doc.content.size)), 1));
        event.preventDefault();
        view.dispatch(tr.scrollIntoView());
        return true;
      }
      const exit = exitCalloutOnEnter(state);
      if (!exit) return false;
      event.preventDefault();
      view.dispatch(exit.scrollIntoView());
      return true;
    },
  },
  appendTransaction(transactions, _oldState, newState) {
    if (!transactions.some((tr) => tr.docChanged || tr.selectionSet)) return null;
    const closed = closedDetailsWithSelectionInBody(newState);
    if (!closed) return null;
    return newState.tr.setNodeMarkup(closed.pos, undefined, {
      ...closed.node.attrs,
      open: true,
    });
  },
});
