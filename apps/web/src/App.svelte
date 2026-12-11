<script lang="ts">
  import { onMount } from 'svelte';
  import Login from './Login.svelte';
  import { currentSession } from './lib/bridge';
  import type { Session } from './lib/auth';

  const shareMode =
    typeof location !== 'undefined' &&
    (location.pathname === '/share' ||
      location.pathname.startsWith('/share/') ||
      location.pathname === '/api/shared/doc');

  let session = $state<Session | null>(shareMode ? null : currentSession());
  let AppShell = $state<{ default: any } | null>(null);
  let SharePage = $state<{ default: any } | null>(null);
  let bootError = $state('');

  async function loadShell(): Promise<void> {
    try {
      AppShell = await import('./WebApp.svelte');
    } catch (error) {
      bootError = `工作区加载失败：${error instanceof Error ? error.message : String(error)}`;
    }
  }

  onMount(() => {
    if (shareMode) {
      void import('./ShareView.svelte')
        .then((module) => {
          SharePage = module;
        })
        .catch((error: unknown) => {
          bootError = `分享页加载失败：${error instanceof Error ? error.message : String(error)}`;
        });
    } else if (session) {
      void loadShell();
    }
  });

  function handleLogin(next: Session): void {
    session = next;
    void loadShell();
  }
</script>

{#if shareMode}
  {#if SharePage}
    <SharePage.default />
  {:else if bootError}
    <p class="boot boot-error">{bootError}</p>
  {:else}
    <p class="boot">正在打开分享…</p>
  {/if}
{:else if session}
  {#if AppShell}
    <AppShell.default />
  {:else if bootError}
    <p class="boot boot-error">{bootError}</p>
  {:else}
    <p class="boot">正在加载工作区…</p>
  {/if}
{:else}
  <Login serverUrl={typeof location !== 'undefined' ? location.origin : ''} onlogin={handleLogin} />
{/if}