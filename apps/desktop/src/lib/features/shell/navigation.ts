import type { LayoutStore } from '../../stores/layout';
import { ExternalStore } from '../../stores/externalStore';

type Drawer = 'directory' | 'list';

/** Transient drawers and focus mode never overwrite the user's saved pane widths. */
export class WorkspaceNavigation extends ExternalStore {
  focused = false;
  mobilePane: Drawer | null = null;

  constructor(private readonly layout: LayoutStore) {
    super();
    this.observe(['focused', 'mobilePane']);
  }

  get narrow() { return this.layout.viewportWidth < 900; }
  get editorHidden() { return !this.narrow && this.layout.editorCollapsed && !this.focused; }
  get listHidden() { return this.layout.listCollapsed || this.focused; }

  resize(width: number): void {
    this.layout.setViewportWidth(width);
    if (!this.narrow) this.mobilePane = null;
  }

  toggleMobilePane(pane: Drawer): void {
    this.mobilePane = this.mobilePane === pane ? null : pane;
  }

  revealEditor(): void {
    this.mobilePane = null;
    if (this.layout.editorCollapsed) this.layout.setEditorCollapsed(false);
  }

  toggleListPane = (): void => {
    if (this.narrow) return this.toggleMobilePane('list');
    const show = this.listHidden;
    this.focused = false;
    this.revealEditor();
    this.layout.setListCollapsed(!show);
  };

  toggleEditorPane = (): void => {
    if (this.narrow) return this.toggleMobilePane('list');
    this.focused = false;
    if (this.layout.listCollapsed) this.layout.setListCollapsed(false);
    this.layout.toggleEditor();
  };
}
