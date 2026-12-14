/**
 * Image node view — broken-image fallback and on-demand HEIC decoding.
 *
 * The node view must never leave the browser's broken-image icon on screen:
 * an `error` event turns into a compact card with an "打开" action, and HEIC
 * sources are converted to JPEG through a dynamically imported decoder. The
 * decoder module is mocked, and object URLs / fetch are stubbed so the tests
 * run without a Tauri host or a real image stack.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { DecorationSet } from 'prosemirror-view';

import { editorSchema } from '../schema';
import { createAssetResolver } from '../attachment';
import { createImageNodeView, isHeicSrc, type ImageNodeViewOptions } from './image';

const { convertMock } = vi.hoisted(() => ({ convertMock: vi.fn() }));

vi.mock('heic-decode', () => ({ default: convertMock }));

const decoded = () => ({
  width: 2,
  height: 2,
  data: new Uint8ClampedArray(16).fill(128),
});

const convertPath = (path: string): string => `asset://localhost/${path}`;
/** The real resolver, rooted at a fixed vault, so containment rules apply. */
const resolveAsset = createAssetResolver('C:/vault/.znotes/index.db', null, convertPath);

function image(attrs: Record<string, unknown>): PMNode {
  return editorSchema.nodes.image.create({ src: '', alt: '', title: null, ...attrs });
}

function view(node: PMNode, options: ImageNodeViewOptions = { resolveAsset }) {
  // The view/getPos arguments are unused by the image node view.
  return createImageNodeView(node, null, null, options);
}

const heicBlob = (): Blob => {
  const bytes = new Uint8Array([0, 0, 0, 24]);
  const blob = new Blob([bytes], { type: 'image/heic' });
  // jsdom's Blob does not always expose arrayBuffer; the decoder path needs it.
  if (typeof blob.arrayBuffer !== 'function') {
    Object.defineProperty(blob, 'arrayBuffer', {
      value: async () => bytes.buffer.slice(0),
    });
  }
  return blob;
};
const jpegBlob = (): Blob => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' });

let fetchMock: ReturnType<typeof vi.fn>;
let objectUrlSeq = 0;
let originalCreateObjectUrl: typeof URL.createObjectURL | undefined;

beforeEach(() => {
  objectUrlSeq = 0;
  convertMock.mockReset();
  convertMock.mockResolvedValue(decoded());
  fetchMock = vi.fn(async () => ({ ok: true, blob: async () => heicBlob() }));
  vi.stubGlobal('fetch', fetchMock);

  // jsdom has no canvas backend; the node view only needs these two calls.
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    writable: true,
    value: vi.fn(() => ({ putImageData: vi.fn(), drawImage: vi.fn() })),
  });
  Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
    configurable: true,
    writable: true,
    value: vi.fn((callback: BlobCallback) => callback(jpegBlob())),
  });
  vi.stubGlobal(
    'ImageData',
    class {
      constructor(
        readonly data: Uint8ClampedArray,
        readonly width: number,
        readonly height: number,
      ) {}
    },
  );

  originalCreateObjectUrl = URL.createObjectURL;
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    writable: true,
    value: vi.fn(() => `blob:znotes/${(objectUrlSeq += 1)}`),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (originalCreateObjectUrl) {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: originalCreateObjectUrl,
    });
  } else {
    Reflect.deleteProperty(URL, 'createObjectURL');
  }
});

describe('isHeicSrc', () => {
  it('recognises HEIC/HEIF sources only', () => {
    expect(isHeicSrc('assets/IMG_0001.heic')).toBe(true);
    expect(isHeicSrc('asset://localhost/C%3A/vault/photo.HEIF')).toBe(true);
    expect(isHeicSrc('assets/photo.heic?download=1')).toBe(true);
    expect(isHeicSrc('assets/photo.jpg')).toBe(false);
    expect(isHeicSrc('')).toBe(false);
    expect(isHeicSrc(null)).toBe(false);
  });
});

describe('image error fallback', () => {
  it('replaces a broken image with a compact card and an open action', () => {
    const openUrl = vi.fn();
    const { dom } = view(image({ src: 'assets/photo.jpg', alt: 'photo.jpg' }), {
      resolveAsset,
      openUrl,
    });
    const img = dom.querySelector('img')!;
    expect(img.getAttribute('src')).toBe('asset://localhost/C:/vault/assets/photo.jpg');
    expect(dom.querySelector<HTMLElement>('.znote-image-fallback')!.hidden).toBe(true);

    img.dispatchEvent(new Event('error'));

    const fallback = dom.querySelector<HTMLElement>('.znote-image-fallback')!;
    expect(fallback.hidden).toBe(false);
    expect(fallback.textContent).toContain('图片无法预览');
    expect(img.hidden).toBe(true);
    expect(dom.getAttribute('data-image-error')).toBe('true');

    const button = fallback.querySelector<HTMLButtonElement>('button.znote-image-open')!;
    expect(button.textContent).toBe('打开');
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(openUrl).toHaveBeenCalledWith('asset://localhost/C:/vault/assets/photo.jpg');
  });

  it('keeps the existing missing placeholder when the href cannot be resolved', () => {
    const openUrl = vi.fn();
    const { dom } = view(image({ src: '../outside.png', alt: 'lost.png' }), {
      resolveAsset,
      openUrl,
    });

    expect(dom.getAttribute('data-missing')).toBe('true');
    const missing = dom.querySelector<HTMLElement>('.znote-image-missing')!;
    expect(missing.hidden).toBe(false);
    expect(missing.textContent).toContain('lost.png');
    expect(dom.querySelector<HTMLElement>('.znote-image-fallback')!.hidden).toBe(true);
    expect(dom.querySelector('button.znote-image-open')).toBeNull();
    expect(openUrl).not.toHaveBeenCalled();
  });

  it('updates in place and resets the error state for a new source', () => {
    const nodeView = view(image({ src: 'assets/a.jpg', alt: 'a' }), { resolveAsset });
    const img = nodeView.dom.querySelector('img')!;
    img.dispatchEvent(new Event('error'));
    expect(nodeView.dom.getAttribute('data-image-error')).toBe('true');

    const next = image({ src: 'assets/b.png', alt: 'b' });
    expect(nodeView.update?.(next, [], DecorationSet.empty)).toBe(true);
    expect(nodeView.dom.getAttribute('data-image-error')).toBeNull();
    expect(nodeView.dom.querySelector<HTMLElement>('.znote-image-fallback')!.hidden).toBe(true);
    expect(img.getAttribute('src')).toBe('asset://localhost/C:/vault/assets/b.png');
  });
});

describe('HEIC decoding', () => {
  it('converts a HEIC asset to a JPEG blob URL on demand', async () => {
    const { dom } = view(image({ src: 'assets/IMG_0001.heic', alt: 'IMG_0001.heic' }), {
      resolveAsset,
    });
    const img = dom.querySelector('img')!;
    const fallback = dom.querySelector<HTMLElement>('.znote-image-fallback')!;

    // Before the decoder resolves, a loading card stands in for the image.
    expect(dom.getAttribute('data-heic')).toBe('true');
    expect(fallback.hidden).toBe(false);
    expect(fallback.textContent).toContain('正在加载 HEIC 图片');
    expect(img.hidden).toBe(true);

    await vi.waitFor(() => expect(img.getAttribute('src')).toBe('blob:znotes/1'));
    expect(fetchMock).toHaveBeenCalledWith('asset://localhost/C:/vault/assets/IMG_0001.heic');
    expect(convertMock).toHaveBeenCalledTimes(1);
    const conversion = convertMock.mock.calls[0]?.[0] as { buffer: Uint8Array };
    expect(conversion.buffer).toBeInstanceOf(Uint8Array);
    expect(img.hidden).toBe(false);
    expect(fallback.hidden).toBe(true);
  });

  it('reuses one decoded object URL per source across node views', async () => {
    const first = view(image({ src: 'assets/IMG_0002.heic' }), { resolveAsset });
    await vi.waitFor(() =>
      expect(first.dom.querySelector('img')!.getAttribute('src')).toBe('blob:znotes/1'),
    );

    const second = view(image({ src: 'assets/IMG_0002.heic' }), { resolveAsset });
    expect(second.dom.querySelector('img')!.getAttribute('src')).toBe('blob:znotes/1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(convertMock).toHaveBeenCalledTimes(1);
  });

  it('shows the HEIC card when the decoder rejects the file', async () => {
    convertMock.mockRejectedValue(new Error('libheif failed'));
    const openUrl = vi.fn();
    const { dom } = view(image({ src: 'assets/IMG_0003.heic', alt: 'IMG_0003.heic' }), {
      resolveAsset,
      openUrl,
    });
    const fallback = dom.querySelector<HTMLElement>('.znote-image-fallback')!;

    await vi.waitFor(() => expect(fallback.textContent).toContain('HEIC 图片无法直接预览'));
    expect(dom.getAttribute('data-image-error')).toBe('true');
    expect(dom.querySelector('img')!.hidden).toBe(true);

    const button = fallback.querySelector<HTMLButtonElement>('button.znote-image-open')!;
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(openUrl).toHaveBeenCalledWith('asset://localhost/C:/vault/assets/IMG_0003.heic');
  });

  it('shows the HEIC card when the asset bytes cannot be fetched', async () => {
    fetchMock.mockResolvedValue({ ok: false, blob: async () => heicBlob() });
    const { dom } = view(image({ src: 'assets/IMG_0004.heic' }), { resolveAsset });
    const fallback = dom.querySelector<HTMLElement>('.znote-image-fallback')!;

    await vi.waitFor(() => expect(fallback.textContent).toContain('HEIC 图片无法直接预览'));
    expect(convertMock).not.toHaveBeenCalled();
    // Without a host openUrl the action degrades to a plain anchor.
    const action = fallback.querySelector<HTMLAnchorElement>('a.znote-image-open');
    expect(action).not.toBeNull();
    expect(action?.getAttribute('href')).toBe('asset://localhost/C:/vault/assets/IMG_0004.heic');
  });

  it('ignores a late decode result after the source changed', async () => {
    let resolveConvert: ((value: ReturnType<typeof decoded>) => void) | undefined;
    convertMock.mockImplementation(
      () => new Promise<ReturnType<typeof decoded>>((resolve) => {
        resolveConvert = resolve;
      }),
    );
    const nodeView = view(image({ src: 'assets/IMG_0005.heic' }), { resolveAsset });
    const img = nodeView.dom.querySelector('img')!;

    // Wait until the decoder is actually running, then change the source while
    // its result is still pending.
    await vi.waitFor(() => expect(convertMock).toHaveBeenCalledTimes(1));
    nodeView.update?.(image({ src: 'assets/other.jpg' }), [], DecorationSet.empty);
    resolveConvert?.(decoded());
    await Promise.resolve();
    await Promise.resolve();

    expect(img.getAttribute('src')).toBe('asset://localhost/C:/vault/assets/other.jpg');
    expect(nodeView.dom.querySelector<HTMLElement>('.znote-image-fallback')!.hidden).toBe(true);
  });
});
