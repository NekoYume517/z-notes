/**
 * Node view for `task_item` (N13).
 *
 * Renders a leading checkbox plus the editable content hole. Toggling the box
 * dispatches a `setNodeMarkup` that flips the `checked` attribute, so the
 * document (not the DOM) remains the source of truth. Styling lives in
 * Editor.svelte and is driven by tokens via `.znote-task-item` / `.znote-task-checkbox`.
 */
import type { Node as PMNode } from 'prosemirror-model';
import type { EditorView, NodeView } from 'prosemirror-view';

export function createTaskItemNodeView(
  node: PMNode,
  view: EditorView,
  getPos: () => number | undefined,
): NodeView {
  let current = node;
  const dom = document.createElement('li');
  dom.className = 'znote-task-item';

  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'znote-task-checkbox';

  const contentDOM = document.createElement('div');
  contentDOM.className = 'znote-task-content';

  dom.appendChild(checkbox);
  dom.appendChild(contentDOM);

  const sync = (next: PMNode): void => {
    const checked = next.attrs.checked === true;
    checkbox.checked = checked;
    dom.dataset.checked = String(checked);
    dom.setAttribute('data-checked', String(checked));
  };

  const onChange = (): void => {
    const pos = getPos();
    if (typeof pos !== 'number') return;
    view.dispatch(
      view.state.tr.setNodeMarkup(pos, undefined, {
        ...current.attrs,
        checked: checkbox.checked,
      }),
    );
  };

  checkbox.addEventListener('change', onChange);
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
    // The checkbox owns its own pointer/keyboard events; don't let ProseMirror
    // treat them as editor input.
    stopEvent(event: Event): boolean {
      return event.target === checkbox;
    },
    destroy(): void {
      checkbox.removeEventListener('change', onChange);
    },
  };
}
