<script lang="ts">
  // `[[…]]` autocomplete popup (N17).
  //
  // A textarea that watches for an open `[[` fragment at the caret, asks the
  // backend for fuzzy title matches, and inserts the chosen `[[Title]]`. The
  // editor node can reuse the same pure helpers (`findLinkTrigger` /
  // `applyCompletion`) when wiring this into ProseMirror.
  import { tick } from 'svelte';

  import type { LinkCompletionDto } from '../../ipc/bindings';
  import { applyCompletion, findLinkTrigger } from './linkLogic';
  import type { LinkTrigger } from './linkLogic';
  import { linksApi } from './linksApi';
  import type { LinksApi } from './linksApi';

  interface Props {
    dbPath: string;
    api?: LinksApi;
    placeholder?: string;
    onselect?: (completion: LinkCompletionDto) => void;
  }

  let {
    dbPath,
    api = linksApi,
    placeholder = '输入 [[ 触发标题补全…',
    onselect,
  }: Props = $props();

  let text = $state('');
  let trigger = $state<LinkTrigger | null>(null);
  let candidates = $state<LinkCompletionDto[]>([]);
  let active = $state(0);
  let open = $state(false);
  let textarea = $state<HTMLTextAreaElement | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;

  function schedule(query: string): void {
    if (timer) {
      clearTimeout(timer);
    }
    if (!query.trim() && query !== '') {
      candidates = [];
      open = false;
      return;
    }
    timer = setTimeout(() => {
      void api
        .completeLinks(dbPath, query, 8)
        .then((items) => {
          candidates = items;
          active = 0;
          open = items.length > 0;
        })
        .catch(() => {
          candidates = [];
          open = false;
        });
    }, 110);
  }

  function handleInput(event: Event): void {
    const element = event.currentTarget as HTMLTextAreaElement;
    text = element.value;
    const caret = element.selectionStart ?? text.length;
    trigger = findLinkTrigger(text, caret);
    if (trigger) {
      schedule(trigger.query);
    } else {
      open = false;
      candidates = [];
    }
  }

  async function choose(index: number): Promise<void> {
    const item = candidates[index];
    if (!item || !trigger) {
      return;
    }
    const caret = textarea?.selectionStart ?? text.length;
    const result = applyCompletion(text, caret, trigger, item.title);
    text = result.text;
    open = false;
    candidates = [];
    trigger = null;
    onselect?.(item);
    await tick();
    if (textarea) {
      textarea.focus();
      textarea.setSelectionRange(result.caret, result.caret);
    }
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (!open) {
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      active = (active + 1) % candidates.length;
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      active = (active - 1 + candidates.length) % candidates.length;
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      void choose(active);
    } else if (event.key === 'Escape') {
      open = false;
    }
  }
</script>

<div class="completer">
  <textarea
    bind:this={textarea}
    bind:value={text}
    {placeholder}
    rows="4"
    aria-label="笔记编辑器（支持 [[ 补全）"
    aria-autocomplete="list"
    oninput={handleInput}
    onkeydown={handleKeydown}
  ></textarea>

  {#if open}
    <ul class="popup" role="listbox">
      {#each candidates as item, index (item.note_id)}
        <li
          role="option"
          aria-selected={index === active}
          class:active={index === active}
        >
          <button type="button" onclick={() => void choose(index)}>
            {item.title}
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .completer {
    position: relative;
    display: flex;
    flex-direction: column;
    width: 100%;
  }

  textarea {
    width: 100%;
    box-sizing: border-box;
    padding: var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font: inherit;
    resize: vertical;
  }

  .popup {
    position: absolute;
    top: 100%;
    left: 0;
    z-index: 20;
    width: 100%;
    max-height: 220px;
    margin: 0;
    padding: var(--space-1) 0;
    overflow-y: auto;
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    box-shadow: var(--shadow-popover, 0 6px 20px rgb(0 0 0 / 12%));
    list-style: none;
  }

  .popup li button {
    display: block;
    width: 100%;
    padding: var(--space-1) var(--space-2);
    border: 0;
    background: transparent;
    color: var(--color-text);
    font-size: var(--text-sm);
    text-align: left;
    cursor: pointer;
  }

  .popup li.active button,
  .popup li button:hover {
    background: var(--color-accent-soft);
    color: var(--color-accent);
  }
</style>
