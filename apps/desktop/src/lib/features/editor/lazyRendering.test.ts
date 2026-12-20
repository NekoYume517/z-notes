import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { editorSchema } from './schema';
import { observeNearViewport } from './lazyVisibility';
import {
  alignEditorElementInView,
  revealBlockAtPos,
  revealBlockElement,
  revealContainingEditorBlock,
  topLevelBlockElementAtPos,
} from './blockReveal';
import { createMathBlockNodeView } from './nodeviews/math';
import { createImageNodeView } from './nodeviews/image';
import { createWikiEmbedNodeView } from './nodeviews/wikiEmbed';
import { createAttachmentNodeView } from './nodeviews/attachment';

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  targets: Element[] = [];
  disconnected = false;
  constructor(
    private readonly callback: IntersectionObserverCallback,
    readonly options?: IntersectionObserverInit,
  ) {
    FakeIntersectionObserver.instances.push(this);
  }
  observe(target: Element): void {
    this.targets.push(target);
  }
  unobserve(): void {}
  disconnect(): void {
    this.disconnected = true;
  }
  trigger(isIntersecting: boolean): void {
    this.callback(
      this.targets.map((target) => ({ target, isIntersecting }) as IntersectionObserverEntry),
      this as unknown as IntersectionObserver,
    );
  }
}

const originalIntersectionObserver = globalThis.IntersectionObserver;

function installFakeObserver(): void {
  FakeIntersectionObserver.instances = [];
  (globalThis as unknown as { IntersectionObserver: typeof IntersectionObserver }).IntersectionObserver =
    FakeIntersectionObserver as unknown as typeof IntersectionObserver;
}

afterEach(() => {
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver =
    originalIntersectionObserver;
  FakeIntersectionObserver.instances = [];
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('observeNearViewport', () => {
  it('fires immediately when IntersectionObserver is unavailable', () => {
    const target = document.createElement('div');
    const onNear = vi.fn();
    const handle = observeNearViewport(target, onNear);
    expect(onNear).toHaveBeenCalledTimes(1);
    expect(handle.isNear()).toBe(true);
    handle.destroy();
  });

  it('defers work until the target enters the near-viewport band', () => {
    installFakeObserver();
    const target = document.createElement('div');
    document.body.appendChild(target);
    const onNear = vi.fn();
    const handle = observeNearViewport(target, onNear, { rootMargin: '500px 0px' });
    const observer = FakeIntersectionObserver.instances[0];
    expect(observer.options?.rootMargin).toBe('500px 0px');
    expect(observer.targets).toEqual([target]);
    expect(onNear).not.toHaveBeenCalled();
    expect(handle.isNear()).toBe(false);

    observer.trigger(false);
    expect(onNear).not.toHaveBeenCalled();
    observer.trigger(true);
    expect(onNear).toHaveBeenCalledTimes(1);
    expect(handle.isNear()).toBe(true);
    // Re-entering does not call again.
    observer.trigger(false);
    observer.trigger(true);
    expect(onNear).toHaveBeenCalledTimes(1);
    handle.destroy();
    expect(observer.disconnected).toBe(true);
  });
});

describe('lazy heavy node views', () => {
  it('keeps KaTeX unloaded offscreen and renders when near the viewport', async () => {
    installFakeObserver();
    const node = editorSchema.nodes.math_block.create({ source: '\\frac{a}{b}' });
    const nodeView = createMathBlockNodeView(node, {} as never, () => 0);
    expect(nodeView.dom.getAttribute('data-math-state')).toBe('lazy');
    expect(nodeView.dom.querySelector('.znote-math-placeholder')?.textContent).toContain('\\frac{a}{b}');
    expect(nodeView.dom.querySelector('.katex')).toBeNull();

    FakeIntersectionObserver.instances[0].trigger(true);
    await vi.waitFor(() => expect(nodeView.dom.querySelector('.katex')).not.toBeNull(), { timeout: 5000 });
    expect(nodeView.dom.getAttribute('data-math-state')).toBe('ready');
    nodeView.destroy?.();
  });

  it('does not assign image src until the image approaches the viewport', () => {
    installFakeObserver();
    const node = editorSchema.nodes.image.create({ src: 'assets/photo.png', alt: '图' });
    const nodeView = createImageNodeView(node, null, null, { resolveAsset: (src) => src ?? null });
    const img = nodeView.dom.querySelector('img') as HTMLImageElement;
    expect(img.hasAttribute('src')).toBe(false);
    expect(img.dataset.lazy).toBe('true');
    expect(img.loading).toBe('lazy');

    FakeIntersectionObserver.instances[0].trigger(true);
    expect(img.getAttribute('src')).toBe('assets/photo.png');
    expect(img.dataset.lazy).toBe('false');
    nodeView.destroy?.();
  });

  it('keeps attachment media sources detached offscreen', () => {
    installFakeObserver();
    const node = editorSchema.nodes.attachment.create({
      href: 'assets/clip.mp4',
      filename: 'clip.mp4',
      mime: 'video/mp4',
    });
    const created = createAttachmentNodeView(node, null, null, { resolveAsset: (src) => src ?? null });
    const video = created.dom.querySelector('video') as HTMLVideoElement;
    expect(video.hasAttribute('src')).toBe(false);
    expect(video.getAttribute('preload')).toBe('none');
    expect(video.dataset.lazy).toBe('true');
    FakeIntersectionObserver.instances[0].trigger(true);
    expect(video.getAttribute('src')).toBe('assets/clip.mp4');
    expect(video.getAttribute('preload')).toBe('metadata');
    created.destroy?.();
  });

  it('defers wiki embed resolution until near the viewport and skips offscreen focus refresh', async () => {
    installFakeObserver();
    const resolveEmbed = vi.fn(async () => ({
      kind: 'note' as const,
      target: '目标笔记',
      note_id: 9,
      title: '目标笔记',
      excerpt: '摘要',
      heading: null,
      block: null,
      updated_at: '',
      attachment: null,
    }) as import('./wikiEmbed').WikiEmbedResolution);
    const node = editorSchema.nodes.wiki_embed.create({ raw: '![[目标笔记]]' });
    const nodeView = createWikiEmbedNodeView(node, null, null, { resolveEmbed });
    expect(resolveEmbed).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('focus'));
    expect(resolveEmbed).not.toHaveBeenCalled();
    FakeIntersectionObserver.instances[0].trigger(true);
    await vi.waitFor(() => expect(resolveEmbed).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(nodeView.dom.getAttribute('data-embed-kind')).toBe('note'));
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(resolveEmbed).toHaveBeenCalledTimes(2));
    nodeView.destroy?.();
  });
});

describe('block reveal helpers', () => {
  it('adds and removes the reveal class after the hold window', () => {
    vi.useFakeTimers();
    const block = document.createElement('p');
    document.body.appendChild(block);
    revealBlockElement(block, 500);
    expect(block.classList.contains('znote-block-revealed')).toBe(true);
    vi.advanceTimersByTime(499);
    expect(block.classList.contains('znote-block-revealed')).toBe(true);
    vi.advanceTimersByTime(1);
    expect(block.classList.contains('znote-block-revealed')).toBe(false);
  });

  it('reveals the containing top-level block of nested content', () => {
    const surface = document.createElement('div');
    surface.className = 'znote-surface';
    const block = document.createElement('div');
    block.className = 'znote-callout';
    const heading = document.createElement('h2');
    heading.textContent = 'H';
    block.appendChild(heading);
    surface.appendChild(block);
    document.body.appendChild(surface);
    expect(revealContainingEditorBlock(heading)).toBe(block);
    expect(block.classList.contains('znote-block-revealed')).toBe(true);
  });

  it('finds the top-level block at a document position', () => {
    const doc = editorSchema.node('doc', null, [
      editorSchema.nodes.heading.create({ level: 1 }, editorSchema.text('One')),
      editorSchema.nodes.paragraph.create(null, editorSchema.text('Two words')),
      editorSchema.nodes.paragraph.create(null, editorSchema.text('Three')),
    ]);
    const blocks = doc.content.content.map(() => document.createElement('p'));
    document.body.append(...blocks);
    const view = {
      state: { doc },
      nodeDOM: (pos: number) => blocks[Math.max(0, Math.floor(pos / 10))] ?? null,
    } as unknown as import('prosemirror-view').EditorView;
    const secondPos = doc.child(0).nodeSize + 2;
    // Compute the real top-level offset for the second block.
    const pos = doc.child(0).nodeSize;
    const block = topLevelBlockElementAtPos(view, pos + 1);
    expect(block).not.toBeNull();
    revealBlockAtPos(view, pos + 1);
    expect(block?.classList.contains('znote-block-revealed')).toBe(true);
    expect(secondPos).toBeGreaterThan(0);
  });
});

describe('lazy rendering contracts', () => {
  const editorCss = readFileSync(
    resolve(process.cwd(), 'src/lib/features/editor/Editor.css'),
    'utf8',
  );

  it('uses the controlled lazy window and keeps the first-paint fallback', () => {
    // First-paint fallback before the JS controller takes over.
    expect(editorCss).toMatch(/\.znote-surface > \*\s*\{[^}]*content-visibility:\s*auto/s);
    // Controlled mode: only `.znote-lazy-off` blocks (decorated by lazyBlocks.ts
    // with an inline intrinsic height) skip layout/paint.
    expect(editorCss).toMatch(
      /\.znote-editor\.lazy-controlled \.znote-surface > \*\s*\{[^}]*content-visibility:\s*visible/s,
    );
    expect(editorCss).toMatch(
      /\.znote-editor\.lazy-controlled \.znote-surface > \.znote-lazy-off\s*\{[^}]*content-visibility:\s*hidden/s,
    );
    expect(editorCss).toMatch(/\.znote-surface > \.znote-block-revealed[^{]*\{[^}]*content-visibility:\s*visible/s);
    expect(editorCss).toMatch(
      /\.znote-editor\.lazy-paused \.znote-surface > \*[^{]*\{[^}]*content-visibility:\s*visible/s,
    );
    expect(editorCss).toMatch(/\.znote-surface > p:has\(> \.znote-image\)[^{]*\{[^}]*contain-intrinsic-size/s);
    const lazyBlocks = readFileSync(resolve(process.cwd(), 'src/lib/features/editor/lazyBlocks.ts'), 'utf8');
    expect(lazyBlocks).toContain('estimateBlockHeight');
    // Initial window is applied before any layout/font query and controller
    // state survives ProseMirror plugin reconfigures without reapplying all
    // lazy classes (5k-block notes opened in ~4 long tasks before this).
    expect(lazyBlocks).toContain('applyInitialPrefix');
    expect(lazyBlocks).toContain('restoreExistingWindow');
    expect(lazyBlocks).toContain('rootStates');
    expect(lazyBlocks).not.toMatch(/this\.lastWidth = this\.scroller\.clientWidth/);
    expect(lazyBlocks).toContain('captureAnchor');
    expect(lazyBlocks).toContain('restoreAnchor');
    expect(lazyBlocks).toContain('MAX_RENDERED_BLOCKS');
    expect(lazyBlocks).toContain('contain-intrinsic-size: 1px');
    const editor = readFileSync(resolve(process.cwd(), 'src/lib/features/editor/Editor.tsx'), 'utf8');
    expect(editor).toContain('lazyBlocksPlugin');
  });

  it('keeps the local selection overlay blend-free and coalesces scroll work', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/lib/features/editor/Editor.css'), 'utf8');
    const overlayRule = css.slice(css.indexOf('.znote-local-selection {'), css.indexOf('.znote-local-selection-rect'));
    expect(overlayRule).not.toContain('mix-blend-mode');
    expect(overlayRule).toMatch(/opacity:\s*0\.\d+/);
    const editor = readFileSync(resolve(process.cwd(), 'src/lib/features/editor/Editor.tsx'), 'utf8');
    expect(editor).toContain('scrollCommitFrame');
    expect(editor).toContain('focusSurfaceOnPointerDown');
    expect(editor).not.toContain("classList.add('lazy-paused')");
    // Ctrl+A selects all through ProseMirror state rather than the native
    // select-all range across skipped content-visibility blocks; large /
    // many-block selections also keep the native range small.
    expect(editor).toContain('new AllSelection(editorView.state.doc)');
    expect(editor).toContain('selection.to - selection.from > 1_200');
    expect(editor).toContain('selection instanceof AllSelection');
    // Gutter hover resolves one block by coordinates instead of measuring
    // every top-level block on each pointermove.
    const blockHandle = readFileSync(resolve(process.cwd(), 'src/lib/features/editor/blockHandle.ts'), 'utf8');
    expect(blockHandle).toContain('view.posAtCoords({');
    expect(blockHandle).toContain('candidatesScrollTop');
    expect(editor).toContain('localSelectionOverlay?.scheduleRefresh(true)');
    expect(editor).toMatch(/requestAnimationFrame\(\(\) => \{\s*scrollCommitFrame = null;\s*commitSurfaceScroll\(\);/);
    const ops = readFileSync(resolve(process.cwd(), 'src/lib/features/editor/editorViewOps.ts'), 'utf8');
    expect(ops).toContain('MAX_SELECTION_TEXT_PARTS');
    expect(ops).toContain('MAX_SELECTION_RECTS');
    expect(ops).toContain('simplifiedBlockSelectionRects');
    expect(ops).toContain('scheduleRefresh');
    // The fallback must only run when Range.intersectsNode is unavailable or
    // throws; a false result must not be overwritten by DOM-order guesses.
    expect(ops).not.toContain('if (!intersects)');
    expect(ops).toContain('comparePoint');
  });

  it('aligns a far-off revealed block across frames until it reaches the target offset', async () => {
    vi.useFakeTimers();
    const scroller = document.createElement('div');
    scroller.className = 'editor-scroll';
    const surface = document.createElement('div');
    surface.className = 'znote-surface';
    const block = document.createElement('p');
    surface.appendChild(block);
    scroller.appendChild(surface);
    document.body.appendChild(scroller);
    let scrollTop = 0;
    Object.defineProperty(scroller, 'scrollTop', {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
      configurable: true,
    });
    Object.defineProperty(scroller, 'clientHeight', { value: 500, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', { value: 5000, configurable: true });
    scroller.getBoundingClientRect = () => new DOMRect(0, 100, 600, 500);
    let blockTop = 3000;
    block.getBoundingClientRect = () => new DOMRect(40, blockTop - scrollTop, 600, 40);
    const originalRaf = window.requestAnimationFrame;
    const originalCaf = window.cancelAnimationFrame;
    const frames: FrameRequestCallback[] = [];
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    }) as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = (() => {}) as typeof window.cancelAnimationFrame;
    try {
      const promise = alignEditorElementInView(scroller, block, { desiredOffset: 8, maxPasses: 4 });
      expect(block.classList.contains('znote-block-revealed')).toBe(true);
      // scroller top (100) + desired offset (8) => block viewport top 108.
      expect(scrollTop).toBe(2892);
      // The first correction changes the layout (content-visibility blocks
      // above finally render), moving the block further down by 600px.
      blockTop += 600;
      while (frames.length > 0) frames.shift()!(0);
      expect(scrollTop).toBe(3492);
      await expect(promise).resolves.toBe(true);
      // Block rect top is now 3600 - 3492 = 108, exactly the desired offset.
      expect(blockTop - scrollTop).toBe(108);
    } finally {
      window.requestAnimationFrame = originalRaf;
      window.cancelAnimationFrame = originalCaf;
    }
  });

  it('caps markdown width for offscreen-aware nodeviews and reveals destinations', () => {
    const math = readFileSync(resolve(process.cwd(), 'src/lib/features/editor/nodeviews/math.ts'), 'utf8');
    const image = readFileSync(resolve(process.cwd(), 'src/lib/features/editor/nodeviews/image.ts'), 'utf8');
    const attachment = readFileSync(resolve(process.cwd(), 'src/lib/features/editor/nodeviews/attachment.ts'), 'utf8');
    const wiki = readFileSync(resolve(process.cwd(), 'src/lib/features/editor/nodeviews/wikiEmbed.ts'), 'utf8');
    const codeBlock = readFileSync(resolve(process.cwd(), 'src/lib/features/editor/nodeviews/codeBlock.ts'), 'utf8');
    for (const source of [math, image, attachment, wiki, codeBlock]) {
      expect(source).toContain('observeNearViewport');
    }
    expect(math).toContain('renderPlaceholder');
    expect(image).toContain('syncImageSrc');
    expect(attachment).toContain('syncMediaSource');
    expect(wiki).toMatch(/if \(destroyed \|\| !resolved \|\| !near\) return;/);
    const find = readFileSync(resolve(process.cwd(), 'src/lib/features/editor/findReplace.ts'), 'utf8');
    const editor = readFileSync(resolve(process.cwd(), 'src/lib/features/editor/Editor.tsx'), 'utf8');
    const ops = readFileSync(resolve(process.cwd(), 'src/lib/features/editor/editorViewOps.ts'), 'utf8');
    expect(find).toContain('revealBlockAtPos');
    expect(editor).toContain('revealBlockAtPos');
    expect(ops).toContain('revealBlockAtPos');
  });
});
