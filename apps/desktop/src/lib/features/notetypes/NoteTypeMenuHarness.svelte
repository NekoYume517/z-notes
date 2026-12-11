<script lang="ts">
  /**
   * Test harness for the note-type menu wiring (node N84).
   *
   * Mounts the real `NoteTypeMenu` against a real `NoteTypeApi` and keeps the
   * same three pieces of state the shell keeps: the current type, the note's
   * blocks, and the last warning. A menu choice goes through the API seam and
   * its committed result is written back into the state the menu renders, so a
   * DOM test can prove the whole path "click → command → type and content
   * update" without a WebView. Production never imports this component.
   */
  import type { NoteBlockDto } from '../../ipc/bindings';
  import type { NoteTypeApi } from './api';
  import NoteTypeMenu from './NoteTypeMenu.svelte';
  import type { SwitchWarning } from './switchPlan';
  import type { NoteType } from './types';

  interface Props {
    api: NoteTypeApi;
    dbPath: string;
    noteId: number;
    initialType: NoteType;
    initialBlocks: NoteBlockDto[];
  }

  let { api, dbPath, noteId, initialType, initialBlocks }: Props = $props();

  // The harness instances are mounted once per test; the initial props are the
  // starting state (later prop changes are not part of the contract).
  // svelte-ignore state_referenced_locally
  let type = $state<NoteType>(initialType);
  // svelte-ignore state_referenced_locally
  let blocks = $state<NoteBlockDto[]>([...initialBlocks]);
  let warning = $state<string | null>(null);

  async function change(to: NoteType, switchWarning: SwitchWarning | null): Promise<void> {
    const result = await api.setNoteType(dbPath, noteId, to);
    // The committed response is authoritative: badge type, migrated body and
    // warnings all come from the command, exactly as the shell applies them.
    type = result.to;
    blocks = result.note.blocks;
    warning = result.warnings[0]?.message ?? switchWarning?.message ?? null;
  }
</script>

<div class="note-type-harness">
  <NoteTypeMenu {type} {blocks} onchange={(to, switchWarning) => void change(to, switchWarning)} />
  <span data-testid="content">{blocks.map((block) => block.content).join('|')}</span>
  <span data-testid="warning">{warning ?? ''}</span>
</div>