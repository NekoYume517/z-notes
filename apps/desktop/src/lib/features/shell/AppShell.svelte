<script lang="ts">
  import { onMount, type Snippet } from 'svelte';
  import IconLabel from '../../design/IconLabel.svelte';
  import type { IconName } from '../../design/icon/icons';
  import MenuButton from './MenuButton.svelte';
  import Splitter from './Splitter.svelte';
  import {
    LIST_MAX_WIDTH,
    LIST_MIN_WIDTH,
    LayoutStore,
    SIDEBAR_MAX_WIDTH,
    SIDEBAR_MIN_WIDTH,
  } from '../../stores/layout.svelte';

  interface Props {
    sidebar?: Snippet<[compact: boolean]>;
    list?: Snippet;
    editor?: Snippet;
  }

  let { sidebar, list, editor }: Props = $props();
  const shellId = $props.id();
  const navigationId = `${shellId}-navigation`;
  const layout = new LayoutStore();
  const navigation: { label: string; icon: IconName }[] = [
    { label: '收件箱', icon: 'folder' },
    { label: '笔记', icon: 'file' },
    { label: '项目', icon: 'board' },
    { label: '归档', icon: 'calendar' },
  ];
  let activeNavigation = $state('笔记');
  let dragging = $state(false);
  const listWidth = $derived(layout.listCollapsed ? 0 : layout.listWidth);

  onMount(() => {
    layout.setViewportWidth(window.innerWidth);
  });

  function handleViewportResize(): void {
    layout.setViewportWidth(window.innerWidth);
  }

  // Keep both pane-collapse actions keyboard accessible without duplicate toolbar controls.
  function handleKeydown(event: KeyboardEvent): void {
    if (!event.ctrlKey || !event.altKey || event.metaKey || event.shiftKey || event.repeat) return;
    if (event.code === 'KeyL') {
      event.preventDefault();
      layout.toggleList();
    } else if (event.code === 'KeyE') {
      event.preventDefault();
      layout.toggleEditor();
    }
  }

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

<svelte:window onresize={handleViewportResize} onkeydown={handleKeydown} />

<div class="app-shell" class:compact={layout.sidebarCompact}>
  <header class="shell-toolbar">
    <div class="shell-brand" style:width="{layout.visibleSidebarWidth}px">
      <MenuButton
        expanded={!layout.sidebarCompact}
        controls={navigationId}
        onclick={() => layout.toggleSidebar()}
      />
      {#if !layout.sidebarCompact}
        <span class="brand-name">Z-Notes</span>
      {/if}
    </div>
    <div
      class="toolbar-panel list-heading"
      class:collapsed={layout.listCollapsed}
      class:fill={layout.editorCollapsed && !layout.listCollapsed}
      style:width="{listWidth}px"
      aria-hidden={layout.listCollapsed}
    >
      <span>{activeNavigation}</span>
    </div>
    <div class="toolbar-panel editor-heading" class:collapsed={layout.editorCollapsed} aria-hidden={layout.editorCollapsed}>
      <span>编辑器</span>
    </div>
  </header>

  <div class="panes" class:dragging class:editor-collapsed={layout.editorCollapsed}>
    <aside
      id={navigationId}
      class="pane sidebar"
      class:compact={layout.sidebarCompact}
      style:width="{layout.visibleSidebarWidth}px"
      aria-label="侧边栏"
    >
      <div class="pane-inner sidebar-inner">
        {#if sidebar}
          {@render sidebar(layout.sidebarCompact)}
        {:else}
          <nav class="navigation" aria-label="主导航">
            {#each navigation as item}
              <IconLabel
                icon={item.icon}
                label={item.label}
                compact={layout.sidebarCompact}
                active={activeNavigation === item.label}
                onclick={() => (activeNavigation = item.label)}
              />
            {/each}
          </nav>
        {/if}
      </div>
    </aside>

    {#if !layout.sidebarCompact}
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
      aria-keyshortcuts="Control+Alt+L"
      aria-hidden={layout.listCollapsed}
      inert={layout.listCollapsed}
    >
      <div class="pane-inner" style:width="{layout.listWidth}px">
        {#if list}
          {@render list()}
        {:else}
          <ul class="note-list" aria-label={activeNavigation}>
            <li>欢迎使用 Z-Notes</li>
            <li>M0 骨架说明</li>
            <li>快捷键草案</li>
          </ul>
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
      aria-keyshortcuts="Control+Alt+E"
      aria-hidden={layout.editorCollapsed}
      inert={layout.editorCollapsed}
    >
      <div class="pane-inner">
        {#if editor}
          {@render editor()}
        {:else}
          <div class="editor-empty"><p>选择笔记开始编辑</p></div>
        {/if}
      </div>
    </main>
  </div>
</div>

<style>
  .app-shell {
    --shell-inset: var(--space-4);
    display: flex;
    height: 100%;
    flex-direction: column;
    min-height: 0;
    min-width: 0;
    background: var(--color-bg);
    color: var(--color-text);
    font-family: var(--font-sans);
  }

  .shell-toolbar {
    display: flex;
    flex: none;
    align-items: stretch;
    height: var(--space-8);
    min-width: 0;
    border-bottom: 1px solid var(--color-border);
    background: var(--color-surface);
  }

  .shell-brand {
    display: flex;
    flex: none;
    align-items: center;
    gap: var(--space-2);
    padding-inline: var(--shell-inset);
    box-sizing: border-box;
    background: var(--color-bg-sidebar);
  }

  .brand-name {
    overflow: hidden;
    font-size: var(--text-md);
    font-weight: var(--weight-semibold);
    white-space: nowrap;
  }

  .toolbar-panel {
    display: flex;
    flex: none;
    align-items: center;
    min-width: 0;
    box-sizing: border-box;
    padding-inline: var(--shell-inset);
    color: var(--color-text-muted);
    font-size: var(--text-sm);
    font-weight: var(--weight-medium);
    overflow: hidden;
    white-space: nowrap;
  }

  /* The 6px reserved gutter matches Splitter without changing its hit target. */
  .shell-brand,
  .list-heading:not(.collapsed) {
    margin-right: 6px;
  }

  .compact .shell-brand {
    margin-right: 0;
    border-right: 1px solid var(--color-border);
  }

  .editor-heading {
    flex: 1 1 0%;
    background: var(--color-bg);
  }

  .toolbar-panel.collapsed {
    width: 0;
    flex: 0 0 0%;
    padding-inline: 0;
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
  }

  .panes.dragging .pane {
    transition: none;
  }

  /* Reset legacy sidebar padding/border so its outer width stays exact. */
  .pane.sidebar {
    padding: 0;
    border: 0;
    background: var(--color-bg-sidebar);
    overflow: visible;
    z-index: var(--z-sticky);
  }

  .pane.sidebar.compact {
    width: 64px;
    min-width: 64px;
    box-sizing: border-box;
    border-right: 1px solid var(--color-border);
    opacity: 1;
  }

  .list {
    background: var(--color-surface);
  }

  .editor {
    flex: 1 1 0%;
    width: auto;
    padding: 0;
    background: var(--color-bg);
  }

  .panes.editor-collapsed .editor {
    flex-grow: 0;
    opacity: 0;
  }

  .list.fill,
  .list-heading.fill {
    flex-grow: 1;
  }

  .pane-inner {
    display: flex;
    height: 100%;
    flex-direction: column;
    min-height: 0;
    overflow: hidden;
  }

  .sidebar-inner {
    overflow: visible;
  }

  .navigation {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: var(--space-4) var(--space-2);
  }

  .navigation :global(.icon-label) {
    min-height: var(--control-height-lg);
    width: 100%;
    box-sizing: border-box;
    justify-content: flex-start;
    padding-inline: var(--space-2);
    gap: var(--space-2);
    border: 0;
  }

  /* Center each 20px SVG in the same 32px column as the menu control. */
  .navigation :global(.icon-label__icon) {
    margin-inline: calc((var(--control-height-md) - 20px) / 2);
  }

  .compact .navigation :global(.icon-label__icon) {
    margin-inline: 0;
  }

  .compact .navigation {
    align-items: center;
    padding-inline: var(--shell-inset);
  }

  .compact .navigation :global(.icon-label) {
    flex: none;
    width: var(--control-height-md);
    justify-content: center;
    padding: 0;
    gap: 0;
  }

  /* Open tooltips into the content pane, clear of the narrow rail's edges. */
  .compact .navigation :global(.icon-label__text) {
    left: calc(100% + var(--space-2));
    bottom: auto;
    top: 50%;
    transform: translateY(-50%);
  }

  .compact .navigation :global(.icon-label:hover .icon-label__text),
  .compact .navigation :global(.icon-label:focus-visible .icon-label__text) {
    transform: translateY(-50%);
  }

  .note-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    margin: 0;
    padding: var(--space-4) var(--shell-inset);
    list-style: none;
  }

  .note-list li {
    display: flex;
    align-items: center;
    min-height: var(--control-height-lg);
    border-bottom: 1px solid var(--color-border);
    color: var(--color-text);
    font-size: var(--text-md);
    line-height: var(--line-normal);
  }

  .editor-empty {
    padding: var(--space-4) var(--shell-inset);
    color: var(--color-text-muted);
    font-size: var(--text-md);
    line-height: var(--control-height-lg);
  }

  .editor-empty p {
    margin: 0;
  }
</style>
