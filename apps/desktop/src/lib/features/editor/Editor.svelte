<script lang="ts">
  /**
   * Z-Notes ProseMirror editor core (N13).
   *
   * Mounts an EditorState/EditorView over the independent `editorSchema`, with a
   * token-styled toolbar and the keyboard map from `./commands/keymap`.
   *
   * This component is meant to be loaded on demand (dynamic `import()`), never
   * statically from `main.ts`/`index.html`, so its ProseMirror runtime stays out
   * of the first-paint bundle. Nothing here imports it eagerly.
   */
  import { onMount } from 'svelte';
  import { EditorState, type Command } from 'prosemirror-state';
  import { EditorView } from 'prosemirror-view';
  import { history, undo, redo } from 'prosemirror-history';
  import { keymap } from 'prosemirror-keymap';
  import type { Node as PMNode } from 'prosemirror-model';

  import { createEmptyDoc, editorSchema } from './schema';
  import { buildKeymap } from './commands/keymap';
  import { toggleBold, toggleItalic, toggleStrike, toggleInlineCode, applyLink, removeLink, isSelectionInLink } from './commands/marks';
  import { setHeading, toggleBlockquote, toggleCodeBlock, insertHr, insertTable } from './commands/block';
  import { toggleBulletList, toggleOrderedList, toggleTaskList } from './commands/lists';
  import { nodeViews } from './nodeviews';

  interface Props {
    /** Optional starting document; the editor defaults to one empty paragraph. */
    initialDoc?: PMNode;
    /** Accessible label for the editing surface. */
    ariaLabel?: string;
  }

  let { initialDoc, ariaLabel = '笔记正文' }: Props = $props();

  let mountEl: HTMLElement | undefined;
  let view: EditorView | null = null;

  let active = $state<Record<string, boolean>>({});

  interface ToolbarItem {
    key: string;
    glyph: string;
    label: string;
    run: () => void;
    active?: () => boolean;
  }

  function exec(command: Command): void {
    const v = view;
    if (!v) return;
    command(v.state, (tr) => v.dispatch(tr), v);
    v.focus();
  }

  function markActive(state: EditorState, name: 'strong' | 'em' | 'strike' | 'code'): boolean {
    const selection = state.selection;
    const type = editorSchema.marks[name];
    if (selection.empty) {
      return type.isInSet(state.storedMarks ?? selection.$from.marks()) != null;
    }
    return state.doc.rangeHasMark(selection.from, selection.to, type);
  }

  function inNode(state: EditorState, name: string): boolean {
    const from = state.selection.$from;
    for (let depth = from.depth; depth > 0; depth -= 1) {
      if (from.node(depth).type === editorSchema.nodes[name]) return true;
    }
    return false;
  }

  function headingActive(state: EditorState, level: number): boolean {
    const from = state.selection.$from;
    return (
      from.parent.type === editorSchema.nodes.heading &&
      Number(from.parent.attrs.level) === level
    );
  }

  function refresh(state: EditorState): void {
    active = {
      bold: markActive(state, 'strong'),
      italic: markActive(state, 'em'),
      strike: markActive(state, 'strike'),
      code: markActive(state, 'code'),
      link: isSelectionInLink(state, editorSchema),
      h1: headingActive(state, 1),
      h2: headingActive(state, 2),
      h3: headingActive(state, 3),
      blockquote: inNode(state, 'blockquote'),
      bullet: inNode(state, 'bullet_list'),
      ordered: inNode(state, 'ordered_list'),
      task: inNode(state, 'task_list'),
      codeblock: inNode(state, 'code_block'),
    };
  }

  function runLink(): void {
    const v = view;
    if (!v) return;
    if (isSelectionInLink(v.state, editorSchema)) {
      exec(removeLink(editorSchema));
      return;
    }
    const href = typeof window === 'undefined' ? null : window.prompt('链接地址', 'https://');
    if (href) exec(applyLink(editorSchema, href));
  }

  function insertAttachment(): void {
    const v = view;
    if (!v) return;
    const node = editorSchema.nodes.attachment.create({
      href: '',
      filename: '附件',
      mime: '',
      size: null,
    });
    v.dispatch(v.state.tr.replaceSelectionWith(node));
    v.focus();
  }

  const toolbarGroups: ToolbarItem[][] = [
    [
      { key: 'undo', glyph: '↶', label: '撤销 (Ctrl+Z)', run: () => exec(undo) },
      { key: 'redo', glyph: '↷', label: '重做 (Ctrl+Shift+Z)', run: () => exec(redo) },
    ],
    [
      { key: 'h1', glyph: 'H1', label: '标题 1', run: () => exec(setHeading(editorSchema, 1)), active: () => active.h1 === true },
      { key: 'h2', glyph: 'H2', label: '标题 2', run: () => exec(setHeading(editorSchema, 2)), active: () => active.h2 === true },
      { key: 'h3', glyph: 'H3', label: '标题 3', run: () => exec(setHeading(editorSchema, 3)), active: () => active.h3 === true },
    ],
    [
      { key: 'bold', glyph: 'B', label: '粗体 (Ctrl+B)', run: () => exec(toggleBold(editorSchema)), active: () => active.bold === true },
      { key: 'italic', glyph: 'I', label: '斜体 (Ctrl+I)', run: () => exec(toggleItalic(editorSchema)), active: () => active.italic === true },
      { key: 'strike', glyph: 'S', label: '删除线 (Ctrl+U)', run: () => exec(toggleStrike(editorSchema)), active: () => active.strike === true },
      { key: 'inlinecode', glyph: '`', label: '行内代码', run: () => exec(toggleInlineCode(editorSchema)), active: () => active.code === true },
    ],
    [
      { key: 'codeblock', glyph: '</>', label: '代码块', run: () => exec(toggleCodeBlock(editorSchema)), active: () => active.codeblock === true },
      { key: 'quote', glyph: '❝', label: '引用', run: () => exec(toggleBlockquote(editorSchema)), active: () => active.blockquote === true },
    ],
    [
      { key: 'ordered', glyph: '1.', label: '有序列表', run: () => exec(toggleOrderedList(editorSchema)), active: () => active.ordered === true },
      { key: 'bullet', glyph: '•', label: '无序列表', run: () => exec(toggleBulletList(editorSchema)), active: () => active.bullet === true },
      { key: 'task', glyph: '☑', label: '任务列表', run: () => exec(toggleTaskList(editorSchema)), active: () => active.task === true },
    ],
    [
      { key: 'table', glyph: '▦', label: '表格', run: () => exec(insertTable(editorSchema)) },
      { key: 'hr', glyph: '—', label: '分割线', run: () => exec(insertHr(editorSchema)) },
      { key: 'link', glyph: '🔗', label: '链接 (Ctrl+K)', run: runLink, active: () => active.link === true },
      { key: 'attachment', glyph: '📎', label: '附件', run: insertAttachment },
    ],
  ];

  onMount(() => {
    if (!mountEl) return;
    const startState = EditorState.create({
      schema: editorSchema,
      doc: initialDoc ?? createEmptyDoc(),
      plugins: [history(), keymap(buildKeymap(editorSchema))],
    });

    let editorView: EditorView | null = null;
    editorView = new EditorView(
      { mount: mountEl },
      {
        state: startState,
        nodeViews,
        dispatchTransaction(tr) {
          const v = editorView;
          if (!v) return;
          const next = v.state.apply(tr);
          v.updateState(next);
          refresh(next);
        },
      },
    );

    view = editorView;
    refresh(startState);

    return () => {
      editorView?.destroy();
      view = null;
    };
  });
</script>

<div class="znote-editor">
  <div class="znote-toolbar" role="toolbar" aria-label="格式工具栏">
    {#each toolbarGroups as group, groupIndex}
      {#if groupIndex > 0}
        <span class="znote-toolbar-divider" aria-hidden="true"></span>
      {/if}
      {#each group as item (item.key)}
        <button
          type="button"
          class="znote-tool"
          class:pressed={item.active?.() === true}
          data-role={item.key}
          aria-label={item.label}
          aria-pressed={item.active ? item.active() === true : undefined}
          title={item.label}
          onclick={item.run}
        >{item.glyph}</button>
      {/each}
    {/each}
  </div>

  <section class="znote-surface" bind:this={mountEl} aria-label={ariaLabel}></section>
</div>

<style>
  .znote-editor {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    background: var(--color-bg);
    color: var(--color-text);
    font-family: var(--font-sans);
  }

  .znote-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-1);
    padding: var(--space-1) var(--space-2);
    border-bottom: var(--border-width) solid var(--color-border);
    background: var(--color-surface);
  }

  .znote-toolbar-divider {
    width: var(--border-width);
    align-self: stretch;
    margin: var(--space-1) var(--space-1);
    background: var(--color-border);
  }

  .znote-tool {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: var(--control-height-md);
    height: var(--control-height-md);
    padding: 0 var(--space-1);
    border: var(--border-width) solid transparent;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--color-text-muted);
    font-family: var(--font-sans);
    font-size: var(--text-sm);
    line-height: 1;
    cursor: pointer;
    transition:
      background-color var(--duration-fast) var(--ease-standard),
      color var(--duration-fast) var(--ease-standard),
      border-color var(--duration-fast) var(--ease-standard);
  }

  .znote-tool:hover {
    background: var(--color-surface-muted);
    color: var(--color-text);
  }

  .znote-tool:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .znote-tool.pressed {
    background: var(--color-accent-soft);
    border-color: var(--color-accent);
    color: var(--color-accent);
  }

  .znote-tool[data-role='bold'] {
    font-weight: var(--weight-semibold);
  }

  .znote-tool[data-role='italic'] {
    font-style: italic;
  }

  .znote-tool[data-role='strike'] {
    text-decoration: line-through;
  }

  .znote-tool[data-role='inlinecode'],
  .znote-tool[data-role='codeblock'] {
    font-family: var(--font-mono);
  }

  .znote-surface {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    padding: var(--space-5) var(--space-6);
  }

  .znote-surface :global(.ProseMirror) {
    min-height: 100%;
    outline: none;
    caret-color: var(--color-accent);
    color: var(--color-text);
    font-family: var(--font-sans);
    font-size: var(--text-md);
    line-height: var(--line-relaxed);
  }

  .znote-surface :global(.ProseMirror > * + *) {
    margin-top: var(--space-3);
  }

  .znote-surface :global(.ProseMirror h1) {
    font-size: var(--text-2xl);
    font-weight: var(--weight-semibold);
    line-height: var(--line-tight);
  }

  .znote-surface :global(.ProseMirror h2) {
    font-size: var(--text-xl);
    font-weight: var(--weight-semibold);
    line-height: var(--line-tight);
  }

  .znote-surface :global(.ProseMirror h3) {
    font-size: var(--text-lg);
    font-weight: var(--weight-semibold);
    line-height: var(--line-tight);
  }

  .znote-surface :global(.ProseMirror p) {
    margin: 0;
  }

  .znote-surface :global(.ProseMirror a) {
    color: var(--color-accent);
    text-decoration: underline;
  }

  .znote-surface :global(.ProseMirror code) {
    padding: 0 var(--space-1);
    border-radius: var(--radius-sm);
    background: var(--color-surface-muted);
    color: var(--color-text);
    font-family: var(--font-mono);
    font-size: var(--text-sm);
  }

  .znote-surface :global(.ProseMirror pre) {
    overflow-x: auto;
    padding: var(--space-3);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-card);
    background: var(--color-surface);
    font-family: var(--font-mono);
    font-size: var(--text-sm);
  }

  .znote-surface :global(.ProseMirror pre code) {
    padding: 0;
    background: transparent;
    font-size: inherit;
  }

  .znote-surface :global(.ProseMirror blockquote) {
    margin: 0;
    padding-left: var(--space-3);
    border-left: var(--border-width) solid var(--color-border-strong);
    color: var(--color-text-muted);
  }

  .znote-surface :global(.ProseMirror ul),
  .znote-surface :global(.ProseMirror ol) {
    margin: 0;
    padding-left: var(--space-5);
  }

  .znote-surface :global(.ProseMirror hr) {
    border: 0;
    border-top: var(--border-width) solid var(--color-border);
  }

  .znote-surface :global(.ProseMirror img) {
    max-width: 100%;
    border-radius: var(--radius-card);
  }

  .znote-surface :global(.ProseMirror table) {
    width: 100%;
    border-collapse: collapse;
  }

  .znote-surface :global(.ProseMirror th),
  .znote-surface :global(.ProseMirror td) {
    padding: var(--space-1) var(--space-2);
    border: var(--border-width) solid var(--color-border);
    text-align: left;
  }

  .znote-surface :global(.ProseMirror th) {
    background: var(--color-surface-muted);
    font-weight: var(--weight-semibold);
  }

  .znote-surface :global(.znote-task-list) {
    padding-left: var(--space-1);
    list-style: none;
  }

  .znote-surface :global(.znote-task-item) {
    display: flex;
    align-items: flex-start;
    gap: var(--space-2);
    list-style: none;
  }

  .znote-surface :global(.znote-task-checkbox) {
    flex: 0 0 auto;
    width: var(--space-4);
    height: var(--space-4);
    margin-top: calc(var(--space-1) + 2px);
    accent-color: var(--color-accent);
    cursor: pointer;
  }

  .znote-surface :global(.znote-task-content) {
    flex: 1 1 auto;
    min-width: 0;
  }

  .znote-surface :global(.znote-task-item[data-checked='true'] .znote-task-content) {
    color: var(--color-text-muted);
    text-decoration: line-through;
  }

  .znote-surface :global(.znote-attachment) {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    height: var(--control-height-sm);
    padding: 0 var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-pill);
    background: var(--color-surface-muted);
    color: var(--color-accent);
    font-size: var(--text-sm);
    line-height: 1;
  }

  .znote-surface :global(.znote-attachment-icon) {
    font-size: var(--text-sm);
  }
</style>
