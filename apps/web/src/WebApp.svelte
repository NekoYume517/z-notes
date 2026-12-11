<script lang="ts">
  import { onMount } from 'svelte';
  import { markSessionRestored, flushOutbox } from './lib/bridge';

  let AppShell = $state<{ default: any } | null>(null);
  let loadError = $state('');

  function handleSessionLost(): void {
    // Return to the login gate; the bridge has already cleared the tokens.
    if (typeof location !== 'undefined') location.reload();
  }

  onMount(() => {
    markSessionRestored();
    void flushOutbox();
    window.addEventListener('znotes:session-lost', handleSessionLost);
    void (async () => {
      try {
        await import('@desktop/app.css');
        const module = await import('@desktop/lib/features/shell/AppShell.svelte');
        AppShell = module;
      } catch (error) {
        loadError = `工作区加载失败：${error instanceof Error ? error.message : String(error)}`;
      }
    })();
    return () => window.removeEventListener('znotes:session-lost', handleSessionLost);
  });
</script>

{#if AppShell}
  <AppShell.default />
{:else if loadError}
  <main class="boot boot-error">
    <p>{loadError}</p>
    <p>请刷新页面重试；如果问题持续，浏览器可能不支持当前版本。</p>
  </main>
{:else}
  <p class="boot">正在加载编辑器…</p>
{/if}