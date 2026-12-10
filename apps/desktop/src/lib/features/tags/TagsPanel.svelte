<script lang="ts">
  // Hierarchical tag tree and cross-filter panel (N18).
  //
  // Selecting one or more tags runs the backend cross-filter (inheriting
  // descendants) and reports the matching note ids through `onfilter`. When a
  // `noteId` is supplied, each row can also tag the current note.
  import { onMount } from 'svelte';

  import Dialog from '../../components/Dialog.svelte';
  import {
    createPromptRequest,
    type PromptDialogConfig,
    type PromptDialogRequest,
  } from '../../components/promptDialog';
  import type { TagEntryDto } from '../../ipc/bindings';
  import {
    hasActiveSelection,
    pathsWithChildren,
    selectionLabel,
    toggleCollapsed,
    toggleSelection,
    visibleTagEntries,
  } from './tagTree';
  import { tagsApi } from './tagsApi';

  interface Props {
    dbPath: string;
    noteId?: number | null;
    onfilter?: (noteIds: number[]) => void;
  }

  let { dbPath, noteId = null, onfilter }: Props = $props();

  let entries = $state<TagEntryDto[]>([]);
  let collapsed = $state<Set<string>>(new Set());
  let selected = $state<string[]>([]);
  let matchCount = $state<number | null>(null);
  let error = $state<string | null>(null);
  let loading = $state(true);

  /**
   * Fixed palette for tag colours. These are user data (stored as #rrggbb),
   * so they are concrete values rather than theme tokens.
   */
  const TAG_COLOR_SWATCHES = [
    '#e5534b',
    '#d29922',
    '#3fb950',
    '#2f81f7',
    '#a371f7',
    '#db61a2',
    '#8b949e',
  ];

  /** The prompt currently on screen, or `null`. The caller awaits its value. */
  let promptRequest = $state<PromptDialogRequest | null>(null);

  /** Open the in-app dialog and resolve with the submitted value. */
  function askPrompt(config: PromptDialogConfig): Promise<string | null> {
    return new Promise((resolve) => {
      promptRequest = createPromptRequest(config, resolve);
    });
  }

  function settlePrompt(value: string | null): void {
    const request = promptRequest;
    promptRequest = null;
    request?.resolve(value);
  }

  const visible = $derived(visibleTagEntries(entries, collapsed));
  const collapsible = $derived(pathsWithChildren(entries));

  onMount(() => {
    void reload();
  });

  function describeError(cause: unknown): string {
    return cause instanceof Error ? cause.message : String(cause);
  }

  async function reload(): Promise<void> {
    loading = true;
    error = null;
    try {
      entries = await tagsApi.listTags(dbPath);
    } catch (cause) {
      error = describeError(cause);
    } finally {
      loading = false;
    }
  }

  async function runFilter(): Promise<void> {
    try {
      const ids = await tagsApi.crossFilterTags(dbPath, selected, null);
      matchCount = ids.length;
      onfilter?.(ids);
    } catch (cause) {
      error = describeError(cause);
    }
  }

  async function toggleSelect(path: string): Promise<void> {
    selected = toggleSelection(selected, path);
    await runFilter();
  }

  function toggleNode(path: string): void {
    collapsed = toggleCollapsed(collapsed, path);
  }

  async function clearFilter(): Promise<void> {
    selected = [];
    await runFilter();
  }

  async function createTag(): Promise<void> {
    const raw = await askPrompt({
      title: '新建标签',
      label: '标签路径',
      placeholder: 'work/projects',
      hint: '层级用 / 分隔，如 work/projects',
      confirmLabel: '下一步',
    });
    if (raw === null || raw.trim() === '') {
      return;
    }
    // Cancelling the colour step mirrors the old native prompt's result: the
    // tag is still created, just without a colour.
    const color = (await askPrompt({
      title: '设置标签颜色',
      label: '颜色',
      swatches: TAG_COLOR_SWATCHES,
      confirmLabel: '应用',
    }))?.trim() || null;
    try {
      entries = await tagsApi.createTag(dbPath, raw.trim(), color);
      error = null;
    } catch (cause) {
      error = describeError(cause);
    }
  }

  async function renameTag(path: string): Promise<void> {
    const next = await askPrompt({
      title: '重命名标签',
      label: '新的标签路径',
      initialValue: path,
      confirmLabel: '重命名',
    });
    if (next === null || next.trim() === '' || next.trim() === path) {
      return;
    }
    try {
      entries = await tagsApi.renameTag(dbPath, path, next.trim());
      selected = selected.map((item) =>
        item === path || item.startsWith(`${path}/`)
          ? `${next.trim()}${item.slice(path.length)}`
          : item,
      );
      error = null;
    } catch (cause) {
      error = describeError(cause);
    }
  }

  async function deleteTag(path: string): Promise<void> {
    if (!window.confirm(`删除标签「${path}」及其子标签？`)) {
      return;
    }
    try {
      entries = await tagsApi.deleteTag(dbPath, path);
      selected = selected.filter(
        (item) => item !== path && !item.startsWith(`${path}/`),
      );
      error = null;
    } catch (cause) {
      error = describeError(cause);
    }
  }

  async function tagCurrentNote(path: string): Promise<void> {
    if (noteId === null || noteId === undefined) {
      error = '请先选择一条笔记';
      return;
    }
    try {
      await tagsApi.assignTag(dbPath, noteId, path);
      entries = await tagsApi.listTags(dbPath);
      error = null;
    } catch (cause) {
      error = describeError(cause);
    }
  }
</script>

<div class="tags">
  <div class="toolbar">
    <button type="button" class="primary" onclick={() => void createTag()}>新建标签</button>
    {#if hasActiveSelection(selected)}
      <button type="button" onclick={() => void clearFilter()}>清除筛选</button>
    {/if}
  </div>

  <p class="summary">
    <span class="selection">{selectionLabel(selected)}</span>
    {#if matchCount !== null}
      <span class="matches">{matchCount} 条笔记</span>
    {/if}
  </p>

  {#if error}
    <p class="error" role="alert">{error}</p>
  {/if}

  {#if loading}
    <p class="empty">加载标签…</p>
  {:else if entries.length === 0}
    <p class="empty">还没有标签，点击「新建标签」创建。</p>
  {:else}
    <ul class="tree" role="tree" aria-label="标签树">
      {#each visible as entry (entry.path)}
        <li
          class="row"
          style:padding-left="{entry.depth * 16}px"
          role="treeitem"
          aria-selected={selected.includes(entry.path)}
        >
          {#if collapsible.has(entry.path)}
            <button
              type="button"
              class="toggle"
              aria-label={collapsed.has(entry.path) ? '展开' : '折叠'}
              onclick={() => toggleNode(entry.path)}
            >
              {collapsed.has(entry.path) ? '▸' : '▾'}
            </button>
          {:else}
            <span class="toggle-spacer"></span>
          {/if}

          <input
            type="checkbox"
            class="check"
            checked={selected.includes(entry.path)}
            aria-label={`按 ${entry.path} 筛选`}
            onchange={() => void toggleSelect(entry.path)}
          />

          <span
            class="dot"
            style:background={entry.color ?? 'var(--color-text-subtle)'}
            aria-hidden="true"
          ></span>

          <button
            type="button"
            class="name"
            class:selected={selected.includes(entry.path)}
            onclick={() => void toggleSelect(entry.path)}
          >
            {entry.name}
          </button>

          <span class="count">{entry.count}</span>

          <span class="actions">
            {#if noteId !== null && noteId !== undefined}
              <button type="button" onclick={() => void tagCurrentNote(entry.path)}>标记</button>
            {/if}
            <button type="button" onclick={() => void renameTag(entry.path)}>改名</button>
            <button type="button" onclick={() => void deleteTag(entry.path)}>删除</button>
          </span>
        </li>
      {/each}
    </ul>
  {/if}
</div>

{#if promptRequest}
  <Dialog
    config={promptRequest.config}
    onconfirm={(value) => settlePrompt(value)}
    oncancel={() => settlePrompt(null)}
  />
{/if}

<style>
  .tags {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    overflow: hidden;
  }

  .toolbar {
    display: flex;
    flex: none;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-2) var(--space-1);
  }

  .toolbar button {
    flex: 1 1 auto;
    padding: var(--space-1) var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font-size: var(--text-xs);
    cursor: pointer;
  }

  .toolbar button.primary {
    border-color: var(--color-accent);
    color: var(--color-accent);
  }

  .summary {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: space-between;
    margin: 0;
    padding: 0 var(--space-2) var(--space-1);
    color: var(--color-text-muted);
    font-size: var(--text-xs);
  }

  .selection {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .matches {
    flex: none;
    padding: 0 var(--space-2);
    border-radius: var(--radius-pill);
    background: var(--color-accent-soft);
    color: var(--color-accent);
  }

  .error {
    flex: none;
    margin: 0;
    padding: 0 var(--space-2) var(--space-1);
    color: var(--color-danger);
    font-size: var(--text-xs);
  }

  .empty {
    margin: 0;
    padding: var(--space-2);
    color: var(--color-text-muted);
    font-size: var(--text-sm);
  }

  .tree {
    flex: 1 1 auto;
    margin: 0;
    padding: var(--space-1) var(--space-1) var(--space-4);
    overflow-y: auto;
    list-style: none;
  }

  .row {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    min-height: var(--control-height-md);
  }

  .row:hover .actions {
    visibility: visible;
  }

  .toggle,
  .toggle-spacer {
    flex: none;
    width: 18px;
    height: 18px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    cursor: pointer;
  }

  .check {
    flex: none;
    accent-color: var(--color-accent);
    cursor: pointer;
  }

  .dot {
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: var(--radius-pill);
  }

  .name {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    padding: var(--space-1) var(--space-1);
    border: var(--border-width) solid transparent;
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--color-text);
    font-size: var(--text-sm);
    text-align: left;
    text-overflow: ellipsis;
    white-space: nowrap;
    cursor: pointer;
  }

  .name.selected {
    background: var(--color-accent-soft);
    color: var(--color-accent);
  }

  .count {
    flex: none;
    min-width: 20px;
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    text-align: right;
  }

  .actions {
    visibility: hidden;
    display: flex;
    flex: none;
    gap: var(--space-1);
  }

  .actions button {
    padding: 0 var(--space-1);
    border: 0;
    background: transparent;
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    cursor: pointer;
  }

  .actions button:hover {
    color: var(--color-text);
  }
</style>
