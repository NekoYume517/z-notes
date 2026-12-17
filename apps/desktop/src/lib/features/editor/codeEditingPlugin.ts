/**
 * ProseMirror plugin for lightweight code editing inside `code_block` nodes:
 * automatic bracket/quote pairing, smart Enter/Tab/Backspace, and the
 * language-aware completion popup.
 *
 * The pure transaction builders live in `codeEditing.ts` and candidate data
 * in `codeCompletions.ts`; this module only wires keyboard/text input, manages
 * completion state and owns the fixed-position completion popup DOM.
 */
import { Plugin, PluginKey, type EditorState, type Transaction } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';

import {
  COMPLETION_KIND_LABELS,
  applyCompletion,
  completionItemsFor,
  completionTargetAt,
  type CompletionItem,
  type CompletionTarget,
} from './codeCompletions';
import {
  backspaceInCodeBlock,
  codeBlockContext,
  codeTextInput,
  enterInCodeBlock,
  indentCodeBlockLines,
} from './codeEditing';
import './CodeEditing.css';

interface CompletionState {
  target: CompletionTarget | null;
  items: readonly CompletionItem[];
  active: number;
  /** Prefix start dismissed with Esc or just accepted; hide until it changes. */
  suppressedFrom: number | null;
}

const EMPTY_STATE: CompletionState = {
  target: null,
  items: [],
  active: 0,
  suppressedFrom: null,
};

type CompletionMeta =
  | { kind: 'move'; delta: number }
  | { kind: 'close' }
  | { kind: 'suppress'; from: number };

export const codeEditingKey = new PluginKey<CompletionState>('znotes-code-editing');

function acceptCompletion(view: EditorView, index: number): boolean {
  const ps = codeEditingKey.getState(view.state);
  const target = ps?.target;
  const item = ps?.items[index];
  if (!ps || !target || !item) return false;
  const tr = applyCompletion(view.state, target, item);
  tr.setMeta(codeEditingKey, { kind: 'suppress', from: target.from } satisfies CompletionMeta);
  view.dispatch(tr.scrollIntoView());
  return true;
}

function closeCompletion(view: EditorView): void {
  const ps = codeEditingKey.getState(view.state);
  if (!ps || (!ps.target && ps.items.length === 0)) return;
  view.dispatch(view.state.tr.setMeta(codeEditingKey, { kind: 'close' } satisfies CompletionMeta));
}

function moveCompletion(view: EditorView, delta: number): void {
  const ps = codeEditingKey.getState(view.state);
  if (!ps || ps.items.length === 0) return;
  view.dispatch(
    view.state.tr.setMeta(codeEditingKey, {
      kind: 'move',
      delta,
    } satisfies CompletionMeta),
  );
}

const POPUP_HINT = '↑↓ 选择 · Enter/Tab 补全 · Esc 关闭';

/** A small fixed popup anchored under the caret, clamped to the viewport. */
function createPopupController() {
  let popup: HTMLDivElement | null = null;
  let renderedKey = '';

  function hide(): void {
    popup?.remove();
    popup = null;
    renderedKey = '';
  }

  function ensurePopup(): HTMLDivElement {
    if (popup) return popup;
    popup = document.createElement('div');
    popup.className = 'znote-code-complete';
    popup.setAttribute('role', 'listbox');
    popup.setAttribute('aria-label', '代码补全');
    document.body.appendChild(popup);
    return popup;
  }

  function place(view: EditorView, target: CompletionTarget, element: HTMLDivElement): void {
    const viewportWidth = window.innerWidth || 1024;
    const viewportHeight = window.innerHeight || 768;
    const width = element.offsetWidth || 260;
    const height = element.offsetHeight || 200;
    let anchor = { left: 0, top: 0, bottom: 0 };
    try {
      const at = view.coordsAtPos(target.to);
      anchor = { left: at.left, top: at.top, bottom: at.bottom };
    } catch {
      // jsdom / detached views: keep the safe top-left fallback.
    }
    const left = Math.max(8, Math.min(anchor.left, viewportWidth - width - 8));
    let top = anchor.bottom + 4;
    if (top + height > viewportHeight - 8) {
      const above = anchor.top - height - 4;
      top = above >= 8 ? above : Math.max(8, viewportHeight - height - 8);
    }
    element.style.left = `${Math.round(left)}px`;
    element.style.top = `${Math.round(top)}px`;
  }

  function render(view: EditorView, state: CompletionState): void {
    if (!state.target || state.items.length === 0) {
      hide();
      return;
    }
    const element = ensurePopup();
    const key = `${state.target.from}:${state.target.to}:${state.active}:${state.items
      .map((item) => item.label)
      .join('\u0000')}`;
    if (key !== renderedKey) {
      renderedKey = key;
      element.textContent = '';
      const list = document.createElement('div');
      list.className = 'znote-code-complete-list';
      state.items.forEach((item, index) => {
        const option = document.createElement('button');
        option.type = 'button';
        option.className =
          'znote-code-complete-option' + (index === state.active ? ' active' : '');
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', String(index === state.active));
        option.dataset.index = String(index);
        const label = document.createElement('span');
        label.className = 'znote-code-complete-label';
        label.textContent = item.label;
        const kind = document.createElement('span');
        kind.className = 'znote-code-complete-kind';
        kind.textContent = COMPLETION_KIND_LABELS[item.kind ?? 'keyword'];
        option.append(label, kind);
        option.addEventListener('mousedown', (event) => event.preventDefault());
        option.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          acceptCompletion(view, index);
        });
        list.appendChild(option);
      });
      const hint = document.createElement('span');
      hint.className = 'znote-code-complete-hint';
      hint.textContent = POPUP_HINT;
      element.append(list, hint);
      const active = list.querySelector<HTMLElement>('.active');
      if (active && typeof active.scrollIntoView === 'function') {
        active.scrollIntoView({ block: 'nearest' });
      }
    }
    place(view, state.target, element);
  }

  return { render, hide, place };
}

function selectionInCodeBlock(state: EditorState): boolean {
  return codeBlockContext(state) !== null;
}

export const codeEditingPlugin = new Plugin<CompletionState>({
  key: codeEditingKey,
  state: {
    init: () => EMPTY_STATE,
    apply(tr: Transaction, prev: CompletionState, _old, next: EditorState): CompletionState {
      const meta = tr.getMeta(codeEditingKey) as CompletionMeta | undefined;
      if (meta) {
        if (meta.kind === 'move') {
          if (!prev.target || prev.items.length === 0) return prev;
          const active = ((prev.active + meta.delta) % prev.items.length + prev.items.length) % prev.items.length;
          return active === prev.active ? prev : { ...prev, active };
        }
        if (meta.kind === 'close') {
          if (!prev.target) return prev;
          return { target: null, items: [], active: 0, suppressedFrom: prev.target.from };
        }
        if (meta.kind === 'suppress') {
          return { target: null, items: [], active: 0, suppressedFrom: meta.from };
        }
      }
      if (!tr.docChanged && !tr.selectionSet) return prev;

      const target = completionTargetAt(next);
      if (!target) {
        if (prev.target === null && prev.items.length === 0 && prev.suppressedFrom === null) {
          return prev;
        }
        return EMPTY_STATE;
      }
      if (prev.suppressedFrom === target.from) {
        if (
          prev.target &&
          prev.target.from === target.from &&
          prev.target.prefix === target.prefix &&
          prev.target.language === target.language &&
          prev.items.length === 0
        ) {
          return prev;
        }
        return { target, items: [], active: 0, suppressedFrom: prev.suppressedFrom };
      }
      const items = completionItemsFor(target.language, target.prefix);
      if (items.length === 0) {
        if (prev.target === null && prev.items.length === 0 && prev.suppressedFrom === null) {
          return prev;
        }
        return EMPTY_STATE;
      }
      const sameTarget =
        prev.target !== null &&
        prev.target.from === target.from &&
        prev.target.to === target.to &&
        prev.target.prefix === target.prefix &&
        prev.target.language === target.language;
      const sameItems =
        sameTarget &&
        prev.items.length === items.length &&
        prev.items.every((item, index) => item === items[index]);
      if (sameItems) {
        const active = Math.min(prev.active, items.length - 1);
        return active === prev.active ? prev : { ...prev, active };
      }
      return { target, items, active: 0, suppressedFrom: null };
    },
  },
  props: {
    handleTextInput(view: EditorView, from: number, to: number, text: string): boolean {
      if (view.composing) return false;
      const tr = codeTextInput(view.state, from, to, text);
      if (!tr) return false;
      view.dispatch(tr.scrollIntoView());
      return true;
    },
    handleKeyDown(view: EditorView, event: KeyboardEvent): boolean {
      if (view.composing || event.isComposing || event.keyCode === 229) return false;
      const ps = codeEditingKey.getState(view.state);
      const completionOpen = Boolean(ps && ps.target && ps.items.length > 0);

      if (completionOpen) {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          if (event.ctrlKey || event.metaKey || event.altKey) return false;
          event.preventDefault();
          moveCompletion(view, event.key === 'ArrowDown' ? 1 : -1);
          return true;
        }
        if (event.key === 'Enter') {
          if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
          event.preventDefault();
          return acceptCompletion(view, ps!.active);
        }
        if (event.key === 'Tab') {
          if (event.ctrlKey || event.metaKey || event.altKey) return false;
          if (event.shiftKey) {
            closeCompletion(view);
          } else {
            event.preventDefault();
            return acceptCompletion(view, ps!.active);
          }
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          closeCompletion(view);
          return true;
        }
      }

      if (!selectionInCodeBlock(view.state)) return false;

      if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        return enterInCodeBlock(view.state, (tr) => view.dispatch(tr));
      }
      if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        const tr = indentCodeBlockLines(view.state, event.shiftKey ? -1 : 1);
        if (tr) view.dispatch(tr.scrollIntoView());
        return true;
      }
      if ((event.ctrlKey || event.metaKey) && !event.altKey) {
        const isRight = event.key === ']' || event.code === 'BracketRight';
        const isLeft = event.key === '[' || event.code === 'BracketLeft';
        if (isRight || isLeft) {
          event.preventDefault();
          const tr = indentCodeBlockLines(view.state, isRight ? 1 : -1);
          if (tr) view.dispatch(tr.scrollIntoView());
          return true;
        }
      }
      if (
        event.key === 'Backspace' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey
      ) {
        const tr = backspaceInCodeBlock(view.state);
        if (tr) {
          event.preventDefault();
          view.dispatch(tr.scrollIntoView());
          return true;
        }
      }
      return false;
    },
  },
  view(editorView: EditorView) {
    const controller = createPopupController();
    let currentView = editorView;

    const reposition = (): void => {
      const ps = codeEditingKey.getState(currentView.state);
      if (ps?.target && ps.items.length > 0) controller.render(currentView, ps);
    };

    const sync = (view: EditorView): void => {
      currentView = view;
      const ps = codeEditingKey.getState(view.state);
      const state = ps ?? EMPTY_STATE;
      controller.render(view, state);
    };

    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    sync(editorView);

    return {
      update(view: EditorView): void {
        sync(view);
      },
      destroy(): void {
        window.removeEventListener('resize', reposition);
        window.removeEventListener('scroll', reposition, true);
        controller.hide();
      },
    };
  },
});
