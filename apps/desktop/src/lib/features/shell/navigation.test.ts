import { describe, expect, it } from 'vitest';
import { LayoutStore } from '../../stores/layout';
import { WorkspaceNavigation } from './navigation';

function setup(width = 1280) {
  const layout = new LayoutStore(null);
  const nav = new WorkspaceNavigation(layout);
  nav.resize(width);
  return { layout, nav };
}

describe('workspace navigation', () => {
  it('keeps a usable pane visible across shortcut sequences', () => {
    const { nav } = setup();
    nav.toggleListPane();
    nav.toggleEditorPane();
    expect(nav.editorHidden).toBe(true);
    expect(nav.listHidden).toBe(false);
    nav.toggleListPane();
    expect(nav.editorHidden).toBe(false);
    expect(nav.listHidden).toBe(true);
  });

  it('leaves stored layout untouched when leaving focus', () => {
    const { nav, layout } = setup();
    const initial = layout.snapshot();
    nav.focused = true;
    expect(nav.listHidden).toBe(true);
    nav.focused = false;
    expect(layout.snapshot()).toEqual(initial);
  });

  it('dismisses transient drawers on navigation and resize', () => {
    const { nav } = setup(390);
    nav.toggleListPane();
    expect(nav.mobilePane).toBe('list');
    nav.revealEditor();
    expect(nav.mobilePane).toBeNull();
    nav.toggleMobilePane('directory');
    nav.resize(1100);
    expect(nav.mobilePane).toBeNull();
  });

  it('always exposes the editor on mobile even after a desktop collapse', () => {
    const { nav } = setup();
    nav.toggleEditorPane();
    nav.resize(360);
    expect(nav.editorHidden).toBe(false);
    nav.revealEditor();
    nav.resize(1200);
    expect(nav.editorHidden).toBe(false);
  });
});
