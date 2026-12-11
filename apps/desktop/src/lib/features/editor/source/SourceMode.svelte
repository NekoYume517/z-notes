<script lang="ts">
  /**
   * Rich-text / Markdown-source switch (node N15).
   *
   * The host passes the live document and a `rich` snippet (the ProseMirror
   * surface). Toggling serializes that one document with the N12/N48 rules and,
   * on the way back, parses the edited source and reports it through
   * `onDocChange` — the host applies the returned document to its editor view.
   *
   * This component is loaded through `./lazy` (`import('./SourceMode.svelte')`),
   * so neither it nor the CodeMirror runtime it reaches (via `./lazy`) enters
   * the first-paint bundle.
   */
  import { onDestroy, onMount, untrack, type Snippet } from 'svelte';
  import type { Node as PMNode } from 'prosemirror-model';

  import type { SourceIssue } from './convert';
  import { createSourceSession } from './session';
  import SourceEditor from './SourceEditor.svelte';
  import {
    SEARCH_TRUNCATION_HINT,
    dismissLargeDocNotice,
    isLargeDocNoticeDismissed,
    largeDocMessage,
    type DocSize,
  } from '../large-doc';

  interface Props {
    /** The document the rich view is currently editing. */
    doc: PMNode;
    /** Receives the document parsed from the source text on the way back. */
    onDocChange?: (doc: PMNode) => void;
    /**
     * Debounced draft notification while still in source mode.
     *
     * Autosave and crash snapshots read the host's `currentDoc`; without this
     * bridge they would keep serving the document from before source mode was
     * entered until the user leaves it. The session itself is not exited.
     */
    onDraftChange?: (doc: PMNode) => void;
    /** The rich editing surface, rendered while in rich-text mode. */
    rich?: Snippet;
    ariaLabel?: string;
    /** Start in Markdown-source mode (hosts that own the toolbar button). */
    initialSource?: boolean;
    /**
     * Raw Markdown to start source mode with (N59).
     *
     * Huge notes use this instead of `initialSource`: the host has the text
     * but never built a ProseMirror document, so the session starts from the
     * Markdown directly and parses only if the user leaves source mode.
     */
    initialMarkdown?: string;
    /**
     * The exact text the rich document was parsed from (N73).
     *
     * A normally opened note is built by the save adapter, not by the source
     * bridge, so the bridge cannot recover its original spelling on its own.
     * The host passes the stored bytes here while the document is still the
     * one it opened; entering source mode then shows those bytes, and an
     * untouched exit leaves both the document and the file unchanged instead
     * of writing a normalised spelling.
     */
    originalMarkdown?: string;
    /**
     * Large-note banner shown above the source surface (N59).
     *
     * Present only when the host opened a >5 MiB note directly in source mode;
     * the banner explains why, and can be dismissed for this session.
     */
    largeDoc?: { noteId: number; size: DocSize } | null;
    /** Reports every rich/source transition to the host. */
    onModeChange?: (source: boolean) => void;
    /**
     * Gate the component's own toolbar button before leaving source mode.
     *
     * The button is always rendered, so a host that owns autosave must get the
     * chance to save the raw draft while it is still authoritative. Returning
     * `false` (or resolving to `false`) keeps the session open — e.g. when the
     * save failed or conflicted — instead of letting the exit re-serialization
     * overwrite a formatting-only edit. Hosts that exit after their own save
     * use {@link exitSourceNow} instead, which does not call this gate.
     */
    onBeforeExit?: () => boolean | Promise<boolean>;
    /**
     * Confirmation before leaving source mode for rich text on a >5 MB note
     * (N59).
     *
     * Switching back requires parsing the whole body into ProseMirror, which
     * is the ~1 s freeze the source-only guard exists to avoid. The host (or
     * the default `window.confirm`) must ask the user; returning `false` keeps
     * the source view open. Implicit exits never call this: they never parse.
     */
    confirmRichSwitch?: () => boolean | Promise<boolean>;
  }

  let {
    doc,
    onDocChange,
    onDraftChange,
    rich,
    ariaLabel = '编辑器',
    initialSource = false,
    initialMarkdown,
    originalMarkdown,
    largeDoc = null,
    onModeChange,
    onBeforeExit,
    confirmRichSwitch,
  }: Props = $props();

  let largeDismissed = $state(false);
  const showLargeDocNotice = $derived(
    largeDoc !== null &&
      !largeDismissed &&
      !isLargeDocNoticeDismissed(largeDoc.noteId),
  );

  function ignoreLargeDocNotice(): void {
    if (largeDoc === null) return;
    largeDismissed = true;
    dismissLargeDocNotice(largeDoc.noteId);
  }

  /** Quiet period after the last source keystroke before the draft is parsed. */
  const DRAFT_DEBOUNCE_MS = 300;
  let draftTimer: ReturnType<typeof setTimeout> | undefined;

  // One session owns the mode transition. It records the serialized baseline on
  // enter, so leaving without edits returns the *same* document object instead
  // of re-parsing text the shared serializer could not spell losslessly.
  const session = createSourceSession();

  let sourceMode = $state(false);
  /**
   * True between mount and the `onMount` entry for a host that opens straight
   * in source mode (N59 >5 MB). The rich fallback must not mount the empty
   * placeholder in that window.
   */
  let initialPending = $state(untrack(() => initialSource));
  let markdown = $state('');
  let issues = $state<SourceIssue[]>([]);
  /** The text this source session first displayed, to tell "typed" from "just looked". */
  let enteredMarkdown = $state('');

  /**
   * True when the document has no known original spelling (N88): the source
   * text on screen is the serializer's spelling, not necessarily what is
   * stored. The user must be warned on the first entry and decide what an exit
   * means instead of having the note rewritten silently.
   */
  const missingOriginal = $derived(
    issues.some((issue) => issue.kind === 'missing_original'),
  );
  /** Degradations of the source view itself (the warning above covers N88). */
  const conversionIssues = $derived(
    issues.filter((issue) => issue.kind !== 'missing_original'),
  );
  /**
   * Whether the user typed something. The two choices for a no-original
   * session only make sense while the draft is untouched; once edited, the
   * text is the user's own and the ordinary exit path applies.
   */
  const draftEdited = $derived(markdown !== enteredMarkdown);

  function enterSource(): void {
    // The host's stored bytes win when it knows them (N73): showing them makes
    // an untouched round-trip a true no-op, and the session's baseline is then
    // the text the user actually sees, so `dirty` tracks real edits only.
    const result =
      originalMarkdown === undefined
        ? session.enter(doc)
        : session.enter(doc, originalMarkdown);
    markdown = result.markdown;
    issues = result.issues;
    enteredMarkdown = result.markdown;
    sourceMode = true;
    initialPending = false;
    onModeChange?.(true);
  }

  /**
   * Start source mode from raw Markdown (N59 huge notes).
   *
   * The host already has the text; serializing a ProseMirror document just to
   * get it back would mean building the 5 MB document this path avoids.
   */
  function enterSourceFromMarkdown(text: string): void {
    const result = session.enterMarkdown(text);
    markdown = result.markdown;
    issues = result.issues;
    enteredMarkdown = result.markdown;
    sourceMode = true;
    initialPending = false;
    onModeChange?.(true);
  }

  /**
   * Close the session.
   *
   * `forceParse` is the explicit "switch to rich text" decision. Without it,
   * a session seeded from raw Markdown (a >5 MB note) returns `doc: null` and
   * the host skips the document replacement — this is what keeps implicit
   * exits (note switch, window close, unmount) free of a 5 MB parse/dirty
   * flag on the placeholder document.
   */
  function exitSource(forceParse: boolean): void {
    if (draftTimer !== undefined) {
      clearTimeout(draftTimer);
      draftTimer = undefined;
    }
    if (largeDoc !== null && !forceParse) {
      // Implicit exit of a >5 MB note (note switch, window close, unmount):
      // the host already flushed the raw draft and the crash snapshot, so
      // drop the session without parsing or reporting a document. Parsing
      // here would freeze the window and would also replace the note with the
      // canonical serialization on the next save.
      session.cancel();
      markdown = session.markdown;
      issues = [];
      sourceMode = false;
      onModeChange?.(false);
      return;
    }
    const result = session.exit(forceParse);
    markdown = session.markdown;
    issues = result.issues;
    sourceMode = false;
    // `null` means "no document was produced" (untouched huge note); the
    // host must keep its original text instead of replacing it with the
    // empty placeholder document.
    if (result.doc !== null) onDocChange?.(result.doc);
    onModeChange?.(false);
  }

  /**
   * Leave a no-original session without touching the note (N88).
   *
   * The displayed text may be a normalised spelling, so "keep the original"
   * means dropping it and returning to the rich document exactly as it was.
   * Nothing is written: the session was untouched and no document changes.
   */
  function keepOriginalAndExit(): void {
    if (!sourceMode) return;
    if (draftTimer !== undefined) {
      clearTimeout(draftTimer);
      draftTimer = undefined;
    }
    session.cancel();
    markdown = session.markdown;
    issues = [];
    enteredMarkdown = markdown;
    sourceMode = false;
    initialPending = false;
    onModeChange?.(false);
  }

  /**
   * Save the text currently displayed and leave the no-original session (N88).
   *
   * The displayed spelling becomes a real change, so the host's exit gate
   * writes it once; the normal exit then parses it back into the rich view.
   */
  async function saveDisplayedAndExit(): Promise<void> {
    if (!sourceMode) return;
    session.acceptDisplayed();
    const allowed = (await onBeforeExit?.()) ?? true;
    if (!allowed || !sourceMode) return;
    exitSource(false);
  }

  function handleInput(next: string): void {
    markdown = next;
    session.update(next);
    if (!onDraftChange) return;
    if (draftTimer !== undefined) clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      draftTimer = undefined;
      if (!sourceMode) return;
      // Huge notes skip the debounced parse on purpose: parsing 5 MB on every
      // pause is the freeze this guard exists to avoid. Autosave still sees
      // the raw draft through `currentMarkdown()`, so nothing is lost; the
      // mirrored document simply is not rebuilt until the user leaves source
      // mode.
      if (largeDoc !== null) onDraftChange?.(doc);
      else onDraftChange?.(session.preview());
    }, DRAFT_DEBOUNCE_MS);
  }

  /**
   * Ask before paying for a 5 MB parse.
   *
   * Ordinary notes and hosts without a large-note guard switch immediately.
   * The default uses `window.confirm`; a host can replace it (tests, or a
   * design-system dialog).
   */
  async function confirmRichText(): Promise<boolean> {
    if (largeDoc === null) return true;
    if (confirmRichSwitch) return await confirmRichSwitch();
    if (typeof window === 'undefined' || typeof window.confirm !== 'function') {
      return false;
    }
    return window.confirm(
      `${largeDocMessage('huge', largeDoc.size)}。切换到富文本需要解析全文，可能短暂卡顿。确定切换吗？`,
    );
  }

  /**
   * Leave source mode only after the host gate allows it.
   *
   * The gate runs while the session is still open, so the host can read
   * `currentMarkdown()` and flush the raw draft. A refused exit (save failed)
   * leaves everything untouched and the user keeps their text on screen. A
   * huge note is parsed only when the user explicitly confirms rich text
   * *and* the save gate allowed the exit.
   */
  async function requestExit(): Promise<void> {
    if (!sourceMode) return;
    if (!(await confirmRichText())) return;
    const allowed = (await onBeforeExit?.()) ?? true;
    // The gate may have exited the session itself, or refused the exit.
    if (!allowed || !sourceMode) return;
    exitSource(largeDoc !== null);
  }

  async function toggle(): Promise<void> {
    if (sourceMode) await requestExit();
    else enterSource();
  }

  /** Host-facing toggle: entering is immediate, leaving runs the exit gate. */
  export function toggleSource(): Promise<void> {
    return toggle();
  }

  /**
   * Leave source mode unconditionally, without re-running the host gate.
   *
   * For hosts that already awaited their own save, and for lifecycle paths
   * (`beforeunload`, unmount) that must close the session synchronously.
   * Never parses a huge note: the raw draft is already saved, and an implicit
   * exit must not freeze on a multi-megabyte conversion.
   */
  export function exitSourceNow(): void {
    if (sourceMode) exitSource(false);
  }

  /**
   * The raw source draft, or null while in rich mode.
   *
   * The host saves this verbatim while the source view is open, so a close or
   * crash cannot lose text that has not yet passed the debounced preview.
   */
  export function currentMarkdown(): string | null {
    return sourceMode ? markdown : null;
  }

  /**
   * Whether the user actually typed something in the source view.
   *
   * `false` for an untouched session even when the entered text is not the
   * serializer's canonical spelling. The host uses it to skip a draft save on
   * exit, so viewing the source can never rewrite the note (N73).
   */
  export function sourceDirty(): boolean {
    return session.dirty;
  }

  onMount(() => {
    if (!initialSource) return;
    if (initialMarkdown !== undefined) enterSourceFromMarkdown(initialMarkdown);
    else enterSource();
  });

  onDestroy(() => {
    // Timers never outlive the component. The host exits source mode before
    // flushing on its own unmount/switch paths, so this is cleanup only.
    if (draftTimer !== undefined) {
      clearTimeout(draftTimer);
      draftTimer = undefined;
    }
  });
</script>

<div class="source-mode">
  {#if sourceMode && missingOriginal}
    <div class="original-warning" role="status" aria-live="polite">
      <span class="original-warning-text">
        这篇笔记没有可直接对照的原始内容，源码里的写法可能已被整理过（例如符号、空行），退出源码时内容也可能随之改变。请选择如何离开源码模式。
      </span>
      {#if !draftEdited}
        <button
          type="button"
          class="original-warning-action"
          data-action="keep-original"
          onclick={keepOriginalAndExit}
        >保留原文退出</button>
        <button
          type="button"
          class="original-warning-action"
          data-action="save-displayed"
          onclick={() => void saveDisplayedAndExit()}
        >按显示内容保存</button>
      {/if}
    </div>
  {/if}

  {#if showLargeDocNotice && largeDoc}
    <div class="large-doc-notice" role="status" aria-live="polite" data-level="huge">
      <span class="large-doc-text">
        {largeDocMessage('huge', largeDoc.size)}，已自动切换到源码模式。{SEARCH_TRUNCATION_HINT}
      </span>
      <button
        type="button"
        class="large-doc-dismiss"
        onclick={ignoreLargeDocNotice}
      >忽略</button>
    </div>
  {/if}

  <div class="toolbar" role="toolbar" aria-label="视图切换">
    <button
      type="button"
      class="toggle"
      aria-pressed={sourceMode}
      title={sourceMode ? '返回富文本编辑' : '查看 Markdown 源码'}
      onclick={() => void toggle()}
    >
      {sourceMode ? '富文本' : '源码'}
    </button>
    {#if sourceMode && conversionIssues.length > 0}
      <span class="hint" role="status">部分内容源码未能逐字表示</span>
    {/if}
  </div>

  <div class="surface">
    {#if sourceMode}
      <SourceEditor
        value={markdown}
        issues={conversionIssues}
        ariaLabel={`${ariaLabel} · Markdown 源码`}
        oninput={handleInput}
      />
    {:else if initialPending}
      <!-- The host opened this note directly in source mode (>5 MB). `onMount`
           enters the session; until then the rich surface must not mount the
           empty placeholder document it was given (N59). -->
      <p class="empty" role="status">正在进入源码模式…</p>
    {:else if rich}
      {@render rich()}
    {:else}
      <p class="empty">没有可显示的编辑器</p>
    {/if}
  </div>
</div>

<style>
  .source-mode {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    background: var(--color-surface);
    color: var(--color-text);
  }

  .original-warning {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-2);
    border-bottom: var(--border-width) solid var(--color-border);
    border-left: 3px solid var(--color-warning);
    background: var(--color-warning-soft, var(--color-surface-muted));
    color: var(--color-text);
    font-size: var(--text-sm);
    line-height: var(--line-normal);
  }

  .original-warning-text {
    flex: 1 1 280px;
    min-width: 0;
  }

  .original-warning-action {
    flex: none;
    min-height: var(--control-height-sm);
    padding: 0 var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font-family: var(--font-sans);
    font-size: var(--text-sm);
    cursor: pointer;
  }

  .original-warning-action:hover {
    background: var(--color-surface-raised);
  }

  .original-warning-action:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .large-doc-notice {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-2);
    border-bottom: var(--border-width) solid var(--color-border);
    border-left: 3px solid var(--color-danger);
    background: var(--color-surface-muted);
    color: var(--color-text);
    font-size: var(--text-sm);
    line-height: var(--line-normal);
  }

  .large-doc-text {
    flex: 1 1 240px;
    min-width: 0;
  }

  .large-doc-dismiss {
    flex: none;
    min-height: var(--control-height-sm);
    padding: 0 var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    color: var(--color-text);
    font-family: var(--font-sans);
    font-size: var(--text-sm);
    cursor: pointer;
  }

  .large-doc-dismiss:hover {
    background: var(--color-surface-raised);
  }

  .large-doc-dismiss:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .toolbar {
    display: none;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-2);
    border-bottom: var(--border-width) solid var(--color-border);
    background: var(--color-surface);
  }

  .toggle {
    min-height: var(--control-height-sm);
    padding: 0 var(--space-2);
    border: var(--border-width) solid var(--color-border);
    border-radius: var(--radius-control);
    background: transparent;
    color: var(--color-text-muted);
    font-family: var(--font-sans);
    font-size: var(--text-sm);
    cursor: pointer;
    transition:
      background-color var(--duration-fast) var(--ease-standard),
      color var(--duration-fast) var(--ease-standard),
      border-color var(--duration-fast) var(--ease-standard);
  }

  .toggle:hover {
    background: var(--color-surface-muted);
    color: var(--color-text);
  }

  .toggle[aria-pressed='true'] {
    border-color: var(--color-accent);
    background: var(--color-accent-soft);
    color: var(--color-accent);
  }

  .toggle:focus-visible {
    outline: var(--focus-ring-width) solid var(--color-focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  .hint {
    color: var(--color-text-muted);
    font-size: var(--text-xs);
  }

  .surface {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }

  .empty {
    margin: auto;
    color: var(--color-text-muted);
    font-size: var(--text-sm);
  }
</style>
