import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(here, 'styles/workspace.css'), 'utf8');
const source = readFileSync(resolve(here, 'WorkspaceNav.tsx'), 'utf8');

function ruleBody(pattern: string): string {
  const match = new RegExp(`${pattern}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match) throw new Error(`missing CSS rule matching: ${pattern}`);
  return match[1].replace(/\s+/g, ' ').trim();
}

describe('WorkspaceNav dual-form rail styles', () => {
  it('keeps the compact rail at 88px and animates its width when expanded', () => {
    const rail = ruleBody(String.raw`\.workspace-rail`);
    expect(rail).toContain('width: 88px');
    expect(rail).toContain('overflow: hidden');
    expect(rail).toContain('transition: width var(--duration-slow) var(--ease-standard)');

    const expanded = ruleBody(String.raw`\.workspace-rail\.expanded`);
    expect(expanded).toContain('width: 240px');
    // The adjacent Splitter draws the right-hand edge line (and hover accent).
    expect(expanded).toContain('border-right: 0');

    // Dragging the edge splitter disables the width transition for live tracking.
    expect(ruleBody(String.raw`\.workspace-rail\.dragging`)).toContain('transition: none');
  });

  it('hides labels in the compact rail and reveals them to the right of the icon', () => {
    const tab = ruleBody(String.raw`\.rail-tab`);
    expect(tab).toContain('height: 58px');
    expect(tab).toContain('flex-direction: row');
    expect(tab).toContain('justify-content: center');
    expect(tab).toContain('height var(--duration-slow) var(--ease-standard)');

    const label = ruleBody(
      String.raw`\.rail-tab\s*>\s*span,\s*\.rail-toggle\s*>\s*span`,
    );
    expect(label).toContain('max-width: 0');
    expect(label).toContain('opacity: 0');
    expect(label).toContain('overflow: hidden');
    expect(label).toContain('white-space: nowrap');
    expect(label).toContain('transition: max-width var(--duration-slow) var(--ease-standard)');

    const expandedRow = ruleBody(
      String.raw`\.workspace-rail\.expanded\s+\.rail-tab,\s*\.workspace-rail\.expanded\s+\.rail-toggle`,
    );
    expect(expandedRow).toContain('height: 46px');
    expect(expandedRow).toContain('justify-content: flex-start');
    expect(expandedRow).toContain('padding: 0 12px 0 26px');
    expect(expandedRow).toContain('font-size: 13px');

    const expandedLabel = ruleBody(
      String.raw`\.workspace-rail\.expanded\s+\.rail-tab\s*>\s*span,\s*\.workspace-rail\.expanded\s+\.rail-toggle\s*>\s*span`,
    );
    expect(expandedLabel).toContain('max-width: 150px');
    expect(expandedLabel).toContain('margin-left: 12px');
    expect(expandedLabel).toContain('opacity: 1');
    expect(expandedLabel).toContain('transform: translateX(0)');
  });

  it('keeps the icon column fixed while the rail expands', () => {
    const rail = ruleBody(String.raw`\.workspace-rail`);
    const railPaddingLeft = /padding:\s*12px\s+(\d+)px/.exec(rail)?.[1];
    expect(railPaddingLeft).toBe('8');

    const expandedRow = ruleBody(
      String.raw`\.workspace-rail\.expanded\s+\.rail-tab,\s*\.workspace-rail\.expanded\s+\.rail-toggle`,
    );
    const rowPaddingLeft = /padding:\s*0\s+12px\s+0\s+(\d+)px/.exec(expandedRow)?.[1];
    expect(rowPaddingLeft).toBe('26');

    // 20px icon half-width: 8 + 26 + 10 = 44 = 88 / 2, matching the compact
    // rail's centred icon column so both the tabs and the "收起文字" toggle row
    // stay aligned when the rail expands.
    expect(Number(railPaddingLeft) + Number(rowPaddingLeft) + 10).toBe(44);
    expect(44).toBe(88 / 2);
  });

  it('styles the hamburger toggle exactly like a normal nav button in compact form', () => {
    // The header owns no fixed height or padding: the toggle itself is the row,
    // sitting one 4px gap above 快速新建 in both forms.
    const header = ruleBody(String.raw`\.rail-header`);
    expect(header).toContain('display: flex');
    expect(header).toContain('flex: none');
    expect(header).toContain('margin-bottom: 4px');
    expect(header).toContain('padding: 0');
    expect(header).toContain('align-items: center');
    expect(header).not.toContain('height:');
    expect(ruleBody(String.raw`\.rail-tabs`)).toContain('gap: 4px');

    const tab = ruleBody(String.raw`\.rail-tab`);
    const toggle = ruleBody(String.raw`\.rail-toggle`);
    expect(toggle).toContain('width: 100%');
    // Same geometry, typography and surfaces as every normal nav button.
    for (const rule of [tab, toggle]) {
      expect(rule).toContain('height: 58px');
      expect(rule).toContain('padding: 0 4px');
      expect(rule).toContain('border-radius: 10px');
      expect(rule).toContain('align-items: center');
      expect(rule).toContain('justify-content: center');
      expect(rule).toContain('gap: 0');
      expect(rule).toContain('overflow: hidden');
      expect(rule).toContain('border: 0');
      expect(rule).toContain('background: transparent');
      expect(rule).toContain('color: var(--color-text-muted)');
      expect(rule).toContain('font-family: var(--font-sans)');
      expect(rule).toContain('font-size: 11.5px');
      expect(rule).toContain('font-weight: 500');
      expect(rule).toContain('line-height: 1');
      expect(rule).toContain('cursor: pointer');
      expect(rule).toContain('height var(--duration-slow) var(--ease-standard)');
    }
    // The toggle is always full-width, so it never transitions its width.
    expect(toggle).not.toContain('width var(--duration-slow)');
    // Identical hover surface and focus ring to normal nav buttons.
    expect(ruleBody(String.raw`\.rail-toggle:hover`)).toBe(
      ruleBody(String.raw`\.rail-tab:hover`),
    );
    expect(ruleBody(String.raw`\.rail-toggle:focus-visible`)).toBe(
      ruleBody(String.raw`\.rail-tab:focus-visible`),
    );
  });

  it('styles the tooltip with design tokens and no hard-coded colors', () => {
    const tooltip = ruleBody(String.raw`\.rail-tooltip`);
    expect(tooltip).toContain('position: fixed');
    expect(tooltip).toContain('z-index: var(--z-overlay)');
    expect(tooltip).toContain('border: var(--border-width) solid var(--color-border)');
    expect(tooltip).toContain('background: var(--color-surface)');
    expect(tooltip).toContain('box-shadow: var(--shadow-popover)');
    expect(tooltip).toContain('pointer-events: none');
    expect(tooltip).toContain('white-space: nowrap');
    expect(tooltip).toContain('animation: rail-tooltip-in var(--duration-fast) var(--ease-standard)');
    expect(css).toContain('@keyframes rail-tooltip-in');

    const railSection = css.slice(css.indexOf('.workspace-rail {'), css.indexOf('.workspace-tab-panel {'));
    expect(railSection).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgb\(/);
  });

  it('shares the exact splitter properties between the rail edge and the content/editor divider', () => {
    const splitter = ruleBody(
      String.raw`\.workspace-split\s+\.splitter,\s*\.workspace-main\s*>\s*\.splitter`,
    );
    expect(splitter).toContain('position: relative');
    expect(splitter).toContain('flex: 0 0 6px');
    expect(splitter).toContain('display: grid');
    expect(splitter).toContain('justify-content: center');
    expect(splitter).toContain('background: var(--color-bg-sidebar)');
    expect(splitter).toContain('cursor: col-resize');
    expect(splitter).toContain('touch-action: none');
    expect(splitter).toContain('user-select: none');

    const hitZone = ruleBody(
      String.raw`\.workspace-split\s+\.splitter::after,\s*\.workspace-main\s*>\s*\.splitter::after`,
    );
    expect(hitZone).toContain('position: absolute');
    expect(hitZone).toContain('inset: 0 -9px');
    expect(hitZone).toContain('cursor: col-resize');

    const line = ruleBody(
      String.raw`\.workspace-split\s+\.splitter::before,\s*\.workspace-main\s*>\s*\.splitter::before`,
    );
    expect(line).toContain('width: 1px');
    expect(line).toContain('background: var(--color-border)');

    const hover = ruleBody(
      String.raw`\.workspace-split\s+\.splitter:is\(:hover,\s*:focus-visible,\s*:active\)::before,\s*\.workspace-main\s*>\s*\.splitter:is\(:hover,\s*:focus-visible,\s*:active\)::before`,
    );
    expect(hover).toContain('width: 3px');
    expect(hover).toContain('background: var(--color-accent)');
  });

  it('aligns the expanded rail at narrow breakpoints without hiding labels', () => {
    const media900Start = css.indexOf('@media (max-width: 900px)');
    const media640Start = css.indexOf('@media (max-width: 640px)');
    const stageStart = css.indexOf('/* Full-page tab stage');
    expect(media900Start).toBeGreaterThan(-1);
    expect(media640Start).toBeGreaterThan(media900Start);
    expect(stageStart).toBeGreaterThan(media640Start);

    const media900 = css.slice(media900Start, media640Start);
    expect(media900).toContain('.workspace-rail { width: 72px; padding: 10px 6px; }');
    // Compact tabs and the toggle share the same height and font-size.
    expect(media900).toMatch(/\.rail-tab,\s*\.rail-toggle \{ height: 52px; font-size: 10\.5px; \}/);
    expect(media900).toMatch(
      /\.workspace-rail\.expanded \.rail-tab,\s*\.workspace-rail\.expanded \.rail-toggle \{ height: 44px; padding-left: 20px; \}/,
    );
    expect(media900).not.toContain('.rail-header');
    // 6px rail padding + 20px row padding + 10px half icon = 36 = 72 / 2.
    expect(6 + 20 + 10).toBe(72 / 2);

    const media640 = css.slice(media640Start, stageStart);
    expect(media640).toContain('.workspace-rail { width: 56px; padding: 8px 4px; }');
    expect(media640).toMatch(/\.rail-tab,\s*\.rail-toggle \{ height: 46px; \}/);
    expect(media640).toMatch(
      /\.workspace-rail\.expanded \.rail-tab,\s*\.workspace-rail\.expanded \.rail-toggle \{ height: 42px; padding-left: 14px; \}/,
    );
    expect(media640).not.toContain('.rail-header');
    // 4px rail padding + 14px row padding + 10px half icon = 28 = 56 / 2.
    expect(4 + 14 + 10).toBe(56 / 2);
    expect(media640).not.toContain('display: none');
  });

  it('disables rail transitions and the tooltip animation for reduced motion', () => {
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.workspace-rail,\s*\.rail-tab,\s*\.rail-tab > span,\s*\.rail-toggle,\s*\.rail-toggle > span \{ transition: none; \}\s*\.rail-tooltip \{ animation: none; \}\s*\}/,
    );
  });

  it('styles the account footer below 设置: expanded name + logout icon, compact logout icon only', () => {
    const account = ruleBody(String.raw`\.rail-account`);
    expect(account).toContain('height: 58px');
    expect(account).toContain('flex: none');
    expect(account).toContain('justify-content: center');
    expect(account).toContain('margin-top: 4px');
    expect(account).toContain('border-radius: 10px');
    expect(account).toContain('background: transparent');
    expect(account).toContain('color: var(--color-text-muted)');
    expect(account).toContain('font-family: var(--font-sans)');
    expect(account).toContain('font-size: 11.5px');

    const logout = ruleBody(String.raw`\.rail-account-logout`);
    expect(logout).toContain('flex: 1 1 auto');
    expect(logout).toContain('height: 58px');
    expect(logout).toContain('justify-content: center');
    expect(logout).toContain('background: transparent');
    expect(logout).toContain('color: inherit');
    expect(logout).toContain('border: 0');

    // Compact form: the name block is collapsed like the other rail labels.
    const name = ruleBody(String.raw`\.rail-account-name`);
    expect(name).toContain('max-width: 0');
    expect(name).toContain('opacity: 0');
    expect(name).toContain('overflow: hidden');
    expect(name).toContain('white-space: nowrap');
    expect(name).toContain('transition: max-width var(--duration-slow) var(--ease-standard)');

    const offlineHover = ruleBody(String.raw`\.rail-account-offline:hover`);
    expect(offlineHover).toContain('background: var(--color-surface-muted)');
    expect(offlineHover).toContain('color: var(--color-text)');
    expect(ruleBody(String.raw`\.rail-account-logout:hover`)).toBe(offlineHover);
    expect(ruleBody(String.raw`\.rail-account-offline:focus-visible`)).toContain(
      'outline: var(--focus-ring-width) solid var(--color-focus-ring)',
    );
    expect(ruleBody(String.raw`\.rail-account-logout:focus-visible`)).toContain(
      'outline: var(--focus-ring-width) solid var(--color-focus-ring)',
    );

    // Expanded form: name visible at the shared icon/text rail, logout at the right.
    const expandedAccount = ruleBody(String.raw`\.workspace-rail\.expanded \.rail-account`);
    expect(expandedAccount).toContain('height: 46px');
    expect(expandedAccount).toContain('justify-content: flex-start');
    expect(expandedAccount).toContain('padding: 0 12px 0 26px');
    expect(expandedAccount).toContain('font-size: 13px');

    const expandedName = ruleBody(String.raw`\.workspace-rail\.expanded \.rail-account-name`);
    expect(expandedName).toContain('max-width: 150px');
    expect(expandedName).toContain('opacity: 1');
    expect(expandedName).toContain('transform: translateX(0)');
    const expandedLabels = ruleBody(
      String.raw`\.workspace-rail\.expanded \.rail-account-name > span,\s*\.workspace-rail\.expanded \.rail-account-label`,
    );
    expect(expandedLabels).toContain('max-width: 150px');
    expect(expandedLabels).toContain('margin-left: 12px');
    expect(expandedLabels).toContain('opacity: 1');

    const expandedLogout = ruleBody(String.raw`\.workspace-rail\.expanded \.rail-account-logout`);
    expect(expandedLogout).toContain('flex: none');
    expect(expandedLogout).toContain('width: 28px');
    expect(expandedLogout).toContain('height: 28px');
    expect(expandedLogout).toContain('margin-left: auto');

    // 设置 keeps its bottom push so the account row sits below it.
    expect(ruleBody(String.raw`\.rail-tab\[data-tab='settings'\]`)).toContain('margin-top: auto');
  });

  it('aligns the account footer at narrow breakpoints and disables its transitions for reduced motion', () => {
    const media900 = css.slice(css.indexOf('@media (max-width: 900px)'), css.indexOf('@media (max-width: 640px)'));
    const media640 = css.slice(css.indexOf('@media (max-width: 640px)'), css.indexOf('/* Full-page tab stage'));
    expect(media900).toContain('.rail-account { height: 52px; font-size: 10.5px; }');
    expect(media900).toContain('.rail-account-logout { height: 52px; }');
    expect(media900).toContain('.workspace-rail.expanded .rail-account { height: 44px; padding-left: 20px; }');
    expect(media640).toContain('.rail-account { height: 46px; }');
    expect(media640).toContain('.rail-account-logout { height: 46px; }');
    expect(media640).toContain('.workspace-rail.expanded .rail-account { height: 42px; padding-left: 14px; }');
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.rail-account,\s*\.rail-account-name,\s*\.rail-account-name > span,\s*\.rail-account-label,\s*\.rail-account-logout \{ transition: none; \}\s*\}/,
    );
  });

  it('wires the account footer props, offline label and logout tooltip', () => {
    expect(source).toContain('accountname?: string | null');
    expect(source).toContain('accountsignedin?: boolean');
    expect(source).toContain('onlogout?: () => void');
    expect(source).toContain('onopenaccount?: () => void');
    expect(source).toContain("const accountLabel = accountsignedin ? (accountname ?? '').trim() || '已登录' : '离线使用';");
    expect(source).toContain('className="rail-account"');
    expect(source).toContain('className="rail-account-name"');
    expect(source).toContain('<Glyph name="user" size={20} />');
    expect(source).toContain('name="logout"');
    expect(source).toContain('className="rail-account-logout"');
    expect(source).toContain('data-action="logout"');
    expect(source).toContain('aria-label="退出登录"');
    expect(source).toContain('onClick={onlogout}');
    expect(source).toContain("showTip(event, '退出登录', true)");
    expect(source).toContain('className="rail-account rail-account-offline"');
    expect(source).toContain('data-action="account"');
    expect(source).toContain('aria-label="离线使用"');
    expect(source).toContain('onClick={onopenaccount}');
    expect(source).toContain('<span className="rail-account-label">离线使用</span>');
    // The account footer follows the .rail-tabs block (below 设置).
    expect(source.indexOf('</div>\n      {accountsignedin ? (')).toBeGreaterThan(source.indexOf('className="rail-tabs"'));
    expect(source).not.toContain('title=');
  });

  it('wires the controlled expanded props, "收起文字" toggle row and portal tooltip', () => {
    expect(source).toContain("import { createPortal } from 'react-dom'");
    expect(source).not.toContain('readRailExpanded');
    expect(source).not.toContain('writeRailExpanded');
    expect(source).toContain('expanded: boolean');
    expect(source).toContain('ontoggle: () => void');
    expect(source).toContain('railwidth?: number');
    expect(source).toContain('dragging?: boolean');
    expect(source).toContain("(expanded ? ' expanded' : '')");
    expect(source).toContain("(dragging ? ' dragging' : '')");
    expect(source).toContain('data-expanded={expanded ? \'true\' : \'false\'}');
    expect(source).toContain('railwidth !== undefined');
    expect(source).toContain('width: `${railwidth}px`');
    expect(source).toContain("expanded ? '收起文字' : '展开功能栏'");
    expect(source).toContain('<span>收起文字</span>');
    expect(source).toContain('data-action="rail-toggle"');
    expect(source).toContain('aria-expanded={expanded}');
    expect(source).toContain('name="menu"');
    expect(source).toContain('onClick={ontoggle}');
    expect(source).toContain('className="rail-tooltip"');
    expect(source).toContain('role="tooltip"');
    expect(source).not.toContain('title=');
  });
});
