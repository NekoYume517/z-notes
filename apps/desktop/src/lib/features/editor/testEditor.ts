import { createElement, createRef, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync as flush } from 'react-dom';
import type Editor from './Editor';
import type { EditorHandle } from './Editor';

const roots = new WeakMap<EditorHandle, Root>();
export function mount(
  Component: typeof Editor,
  { target, props }: { target: HTMLElement; props: ComponentProps<typeof Editor> },
) {
  const root = createRoot(target);
  const ref = createRef<EditorHandle>();
  flush(() => root.render(createElement(Component, { ...props, ref })));
  const handle = ref.current!;
  const commands: EditorHandle = {
    ...handle,
    typeText: (text) => flush(() => handle.typeText(text)),
    insertPlainText: (text) => flush(() => handle.insertPlainText(text)),
    selectRange: (a, b) => flush(() => handle.selectRange(a, b)),
    applyRemoteDocument: (doc) => flush(() => handle.applyRemoteDocument(doc)),
  };
  roots.set(commands, root);
  return commands;
}
export function unmount(handle: EditorHandle) {
  roots.get(handle)?.unmount();
  roots.delete(handle);
}
export function flushSync(fn: () => void = () => {}) {
  flush(fn);
}
export async function tick() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
