/**
 * Tiny external store for the AI assistant column's open state.
 *
 * Keeping this out of AppShell's mutable workspace state means toggling or
 * lazy-loading the AI panel only re-renders the two tiny subscribers
 * (`AiToggleButton` in the top bar and `AiDock` in the workspace split) — not
 * AppShell, WorkspaceEditorPane, the editor or the outline panel. That matters
 * most for large documents where an unrelated AppShell render is expensive.
 */
import { ExternalStore } from '../../stores/externalStore';

export class AiPanelStore extends ExternalStore {
  /** Whether the column is currently expanded. */
  open = false;
  /**
   * Stays true after the first open so the panel stays mounted (hidden with
   * `display: none`) and conversations survive closing/reopening. Plain field:
   * only `open` is observed, so a toggle emits one notification.
   */
  visible = false;

  constructor() {
    super();
    this.observe(['open']);
  }

  toggle = (): void => {
    this.setOpen(!this.open);
  };

  close = (): void => {
    this.setOpen(false);
  };

  setOpen = (open: boolean): void => {
    if (open) this.visible = true;
    this.open = open;
  };
}
