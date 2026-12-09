/**
 * Node view for `attachment` (N13).
 *
 * An atom node rendered as a compact file chip (icon + filename). No content
 * hole: the node carries its metadata in attributes. Styling lives in
 * Editor.svelte behind `.znote-attachment`.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { NodeView } from 'prosemirror-view';

function render(dom: HTMLElement, icon: HTMLElement, name: HTMLElement, node: PMNode): void {
  const filename = String(node.attrs.filename ?? '') || '附件';
  const href = String(node.attrs.href ?? '');
  name.textContent = filename;
  dom.setAttribute('data-filename', filename);
  if (href) {
    dom.setAttribute('data-href', href);
  } else {
    dom.removeAttribute('data-href');
  }
  dom.title = filename;
  icon.setAttribute('aria-hidden', 'true');
}

export function createAttachmentNodeView(node: PMNode): NodeView {
  let current = node;
  const dom = document.createElement('span');
  dom.className = 'znote-attachment';

  const icon = document.createElement('span');
  icon.className = 'znote-attachment-icon';
  icon.textContent = '\u{1F4CE}';

  const name = document.createElement('span');
  name.className = 'znote-attachment-name';

  dom.appendChild(icon);
  dom.appendChild(name);
  render(dom, icon, name, current);

  return {
    dom,
    update(updated: PMNode): boolean {
      if (updated.type !== current.type) return false;
      current = updated;
      render(dom, icon, name, updated);
      return true;
    },
    ignoreMutation(): boolean {
      return true;
    },
  };
}
