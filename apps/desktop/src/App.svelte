<script lang="ts">
  interface Folder {
    id: string;
    name: string;
    count: number;
  }

  interface NoteSummary {
    id: string;
    title: string;
    excerpt: string;
    updated: string;
  }

  const folders: Folder[] = [
    { id: 'inbox', name: '收件箱', count: 6 },
    { id: 'notes', name: '笔记', count: 18 },
    { id: 'projects', name: '项目', count: 4 },
    { id: 'archive', name: '归档', count: 32 },
  ];

  const notes: NoteSummary[] = [
    {
      id: 'welcome',
      title: '欢迎使用 Z-Notes',
      excerpt: '本地优先、数据即文件的桌面笔记应用。',
      updated: '刚刚',
    },
    {
      id: 'm0',
      title: 'M0 骨架说明',
      excerpt: 'Tauri 2 + Vite 7 + Svelte 5 + TypeScript strict 的最小工程。',
      updated: '10 分钟前',
    },
    {
      id: 'shortcuts',
      title: '快捷键草案',
      excerpt: 'Ctrl+P 快速切换、Ctrl+Shift+P 命令面板。',
      updated: '昨天',
    },
  ];

  const toolbarItems = ['H1', 'B', 'I', 'S', '`', '列表', '引用', '链接', '图片'];

  let activeNoteId = $state(notes[0].id);
  let foldersExpanded = $state(true);

  const activeNote = $derived(notes.find((note) => note.id === activeNoteId) ?? notes[0]);
</script>

<svelte:head>
  <title>{activeNote.title} · Z-Notes</title>
</svelte:head>

<div class="app">
  <header class="titlebar">
    <div class="brand">
      <span class="brand-mark" aria-hidden="true">Z</span>
      <span class="brand-name">Z-Notes</span>
    </div>
    <div class="titlebar-hints">
      <span class="hint">Ctrl+P 快速切换</span>
      <span class="hint">Ctrl+Shift+P 命令面板</span>
    </div>
  </header>

  <div class="workspace">
    <aside class="sidebar" aria-label="导航">
      <div class="sidebar-section">
        <div class="section-head">
          <span>文件夹</span>
          <button
            type="button"
            class="icon-button"
            aria-label={foldersExpanded ? '折叠文件夹' : '展开文件夹'}
            aria-expanded={foldersExpanded}
            onclick={() => (foldersExpanded = !foldersExpanded)}
          >
            {foldersExpanded ? '−' : '+'}
          </button>
        </div>

        {#if foldersExpanded}
          <ul class="folder-list">
            {#each folders as folder (folder.id)}
              <li>
                <button type="button" class="folder" class:active={folder.id === 'inbox'}>
                  <span class="folder-name">{folder.name}</span>
                  <span class="count">{folder.count}</span>
                </button>
              </li>
            {/each}
          </ul>
        {/if}
      </div>

      <div class="sidebar-section">
        <div class="section-head">
          <span>标签</span>
        </div>
        <ul class="tag-list">
          <li><span class="tag">#m0</span></li>
          <li><span class="tag">#架构</span></li>
          <li><span class="tag">#待办</span></li>
        </ul>
      </div>

      <div class="sidebar-footer">本地优先 · 数据即文件</div>
    </aside>

    <section class="note-list" aria-label="笔记列表">
      <div class="list-head">
        <h2>全部笔记</h2>
        <span class="list-count">{notes.length} 篇</span>
      </div>
      <ul>
        {#each notes as note (note.id)}
          <li>
            <button
              type="button"
              class="note-item"
              class:active={note.id === activeNoteId}
              onclick={() => (activeNoteId = note.id)}
            >
              <span class="note-title">{note.title}</span>
              <span class="note-excerpt">{note.excerpt}</span>
              <span class="note-meta">{note.updated}</span>
            </button>
          </li>
        {/each}
      </ul>
    </section>

    <main class="editor" aria-label="编辑器">
      <div class="editor-toolbar" role="toolbar" aria-label="格式工具栏">
        {#each toolbarItems as item (item)}
          <button type="button" class="tool" disabled>{item}</button>
        {/each}
      </div>

      <article class="editor-body">
        <p class="editor-kicker">占位视图 · 编辑器将在后续节点接入</p>
        <h1>{activeNote.title}</h1>
        <p>{activeNote.excerpt}</p>
        <p class="muted">
          当前节点只验证 Tauri 2 + Vite 7 + Svelte 5 + TypeScript strict 的最小构建链，启动期不发起任何网络请求。
        </p>
      </article>
    </main>
  </div>
</div>
