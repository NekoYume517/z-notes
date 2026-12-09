<script lang="ts">
  /**
   * Three-pane application shell: sidebar | note list | editor.
   *
   * Widths and collapse state live in a persisted LayoutStore. Each pane can be
   * collapsed to zero width (its width is remembered), resized by dragging the
   * separators, or resized from the keyboard. Panes are slots: pass `sidebar`,
   * `list` and `editor` snippets, or fall back to the placeholder content.
   */
  import type { Snippet } from 'svelte';
  import Splitter from './Splitter.svelte';
  import {
    LIST_MAX_WIDTH,
    LIST_MIN_WIDTH,
    LayoutStore,
    SIDEBAR_MAX_WIDTH,
    SIDEBAR_MIN_WIDTH,
  } from '../../stores/layout.svelte';

  interface Props {
    sidebar?: Snippet;
    list?: Snippet;
    editor?: Snippet;
  }

  let { sidebar, list, editor }: Props = $props();

  const layout = new LayoutStore();

  /** True while a pointer drag is in progress, disabling the width transition. */
  let dragging = $state(false);

  const sidebarWidth = $derived(layout.sidebarCollapsed ? 0 : layout.sidebarWidth);
  const listWidth = $derived(layout.listCollapsed ? 0 : layout.listWidth);

  function handleSidebarResize(width: number, commit: boolean): void {
    layout.setSidebarWidth(width, { persist: commit });
  }

  function handleListResize(width: number, commit: boolean): void {
    layout.setListWidth(width, { persist: commit });
  }

  function handleDragChange(next: boolean): void {
    dragging = next;
  }
</script>

<div class="app-shell">
  <header class="shell-toolbar">
    <div class="shell-brand">
      <span class="brand-mark" aria-hidden="true">Z</span>
      <span class="brand-name">Z-Notes</span>
    </div>

    <div class="shell-toggles">
      <button
        type="button"
        class="toggle"
        class:off={layout.sidebarCollapsed}
        aria-pressed={!layout.sidebarCollapsed}
        aria-label={layout.sidebarCollapsed ? '展开侧边栏' : '折叠侧边栏'}
        onclick={() => layout.toggleSidebar()}
      >
        {layout.sidebarCollapsed ? '显示侧边栏' : '隐藏侧边栏'}
      </button>
      <button
        type="button"
        class="toggle"
        class:off={layout.listCollapsed}
        aria-pressed={!layout.listCollapsed}
        aria-label={layout.listCollapsed ? '展开笔记列表' : '折叠笔记列表'}
        onclick={() => layout.toggleList()}
      >
        {layout.listCollapsed ? '显示列表' : '隐藏列表'}
      </button>
      <button
        type="button"
        class="toggle"
        class:off={layout.editorCollapsed}
        aria-pressed={!layout.editorCollapsed}
        aria-label={layout.editorCollapsed ? '展开编辑器' : '折叠编辑器'}
        onclick={() => layout.toggleEditor()}
      >
        {layout.editorCollapsed ? '显示编辑器' : '隐藏编辑器'}
      </button>
    </div>
  </header>

  <div class="panes" class:dragging class:editor-collapsed={layout.editorCollapsed}>
    <aside
      class="pane sidebar"
      class:collapsed={layout.sidebarCollapsed}
      style:width="{sidebarWidth}px"
      aria-label="侧边栏"
      aria-hidden={layout.sidebarCollapsed}
      inert={layout.sidebarCollapsed}
    >
      <div class="pane-inner" style:width="{layout.sidebarWidth}px">
        {#if sidebar}
          {@render sidebar()}
        {:else}
          <div class="placeholder">
            <span class="placeholder-kicker">侧边栏</span>
            <ul class="placeholder-list">
              <li>收件箱</li>
              <li>笔记</li>
              <li>项目</li>
              <li>归档</li>
            </ul>
          </div>
        {/if}
      </div>
    </aside>

    {#if !layout.sidebarCollapsed}
      <Splitter
        value={layout.sidebarWidth}
        min={SIDEBAR_MIN_WIDTH}
        max={SIDEBAR_MAX_WIDTH}
        label="调整侧边栏宽度"
        onresize={handleSidebarResize}
        ondragchange={handleDragChange}
      />
    {/if}

    <section
      class="pane list"
      class:collapsed={layout.listCollapsed}
      class:fill={layout.editorCollapsed && !layout.listCollapsed}
      style:width="{listWidth}px"
      aria-label="笔记列表"
      aria-hidden={layout.listCollapsed}
      inert={layout.listCollapsed}
    >
      <div class="pane-inner" style:width="{layout.listWidth}px">
        {#if list}
          {@render list()}
        {:else}
          <div class="placeholder">
            <span class="placeholder-kicker">笔记列表</span>
            <ul class="placeholder-list">
              <li>欢迎使用 Z-Notes</li>
              <li>M0 骨架说明</li>
              <li>快捷键草案</li>
            </ul>
          </div>
        {/if}
      </div>
    </section>

    {#if !layout.listCollapsed}
      <Splitter
        value={layout.listWidth}
        min={LIST_MIN_WIDTH}
        max={LIST_MAX_WIDTH}
        label="调整笔记列表宽度"
        onresize={handleListResize}
        ondragchange={handleDragChange}
      />
    {/if}

    <main
      class="pane editor"
      class:collapsed={layout.editorCollapsed}
      aria-label="编辑器"
      aria-hidden={layout.editorCollapsed}
      inert={layout.editorCollapsed}
    >
      <div class="pane-inner">
        {#if editor}
          {@render editor()}
        {:else}
          <div class="placeholder">
            <span class="placeholder-kicker">编辑器</span>
            <p>三栏外壳已就绪：拖动分隔条调整栏宽，或用工具栏按钮折叠各栏。布局会自动保存。</p>
          </div>
        {/if}
      </div>
    </main>
  </div>
</div>

<style>
  .app-shell {
    display: flex;
    height: 100%;
    flex-direction: column;
    min-height: 0;
    background: var(--color-bg);
    color: var(--color-text);
  }

  .shell-toolbar {
    display: flex;
    flex: 0 0 auto;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-4);
    height: 44px;
    padding: 0 var(--space-4);
    border-bottom: 1px solid var(--color-border);
    background: var(--color-surface);
  }

  .shell-brand {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    font-weight: var(--weight-semibold);
  }

  .brand-mark {
    display: grid;
    width: 24px;
    height: 24px;
    place-items: center;
    border-radius: var(--radius-sm);
    background: var(--color-accent);
    color: var(--color-accent-contrast);
    font-size: var(--text-md);
    font-weight: 700;
  }

  .brand-name {
    font-size: var(--text-md);
  }

  .shell-toggles {
    display: flex;
    gap: var(--space-2);
  }

  .toggle {
    height: var(--control-height-md);
    padding: 0 var(--space-3);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-sm);
    background: var(--color-surface);
    color: var(--color-text-muted);
    font-size: var(--text-sm);
    transition:
      background-color var(--duration-fast) var(--ease-standard),
      border-color var(--duration-fast) var(--ease-standard),
      color var(--duration-fast) var(--ease-standard);
  }

  .toggle:hover {
    border-color: var(--color-border-strong);
    background: var(--color-surface-muted);
    color: var(--color-text);
  }

  .toggle.off {
    border-color: transparent;
    background: var(--color-accent-soft);
    color: var(--color-accent-strong);
  }

  .panes {
    display: flex;
    flex: 1 1 auto;
    min-height: 0;
    min-width: 0;
    overflow: hidden;
  }

  .pane {
    flex: 0 0 auto;
    min-width: 0;
    height: 100%;
    overflow: hidden;
    transition:
      width var(--duration-base) var(--ease-standard),
      flex-grow var(--duration-base) var(--ease-standard),
      opacity var(--duration-base) var(--ease-standard);
    will-change: width, flex-grow;
  }

  /* No width animation while the pointer is actively dragging a separator. */
  .panes.dragging .pane {
    transition: none;
  }

  .sidebar {
    background: var(--color-surface-muted);
  }

  /*
   * The legacy global stylesheet (src/app.css, imported from main.ts) still
   * ships a bare `.sidebar { padding: 16px 12px; border-right: 1px solid }`
   * rule that also matches this pane's `aside.sidebar`. With border-box sizing
   * a zero width is still floored at padding (12 + 12) + border (1) = 25px, so
   * the collapsed sidebar left a 25px sliver instead of vanishing. These
   * longhands — more specific than the single-class global rule thanks to the
   * extra `.pane` / `.collapsed` classes and Svelte's scoping attribute — zero
   * out every box contributor so the collapsed pane truly measures 0 width.
   */
  .pane.sidebar.collapsed {
    width: 0;
    min-width: 0;
    padding-inline: 0;
    padding-block: 0;
    border-right-width: 0;
    opacity: 0;
  }

  .list {
    background: var(--color-surface);
  }

  .editor {
    flex: 1 1 0%;
    width: auto;
    background: var(--color-bg);
  }

  /*
   * When the editor is collapsed its grow factor drops to 0 (basis is already
   * 0%), so it animates down to zero width and is clipped out of the layout.
   * The note list takes over the leftover space so no dead gap is left behind.
   */
  .panes.editor-collapsed .editor {
    flex-grow: 0;
    opacity: 0;
  }

  .list.fill {
    flex-grow: 1;
  }

  .pane-inner {
    display: flex;
    height: 100%;
    flex-direction: column;
    min-height: 0;
    overflow: hidden;
  }

  .placeholder {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    padding: var(--space-4);
    color: var(--color-text-muted);
    font-size: var(--text-md);
  }

  .placeholder-kicker {
    color: var(--color-text-subtle);
    font-size: var(--text-xs);
    font-weight: var(--weight-semibold);
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }

  .placeholder-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }

  .placeholder-list li {
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius-sm);
    background: var(--color-surface);
  }

  .placeholder p {
    margin: 0;
    line-height: var(--line-relaxed);
  }
</style>
