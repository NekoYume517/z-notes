import { describe, expect, it } from 'vitest';
import {
  AI_MAX_IMAGE_BYTES,
  clipboardImageFiles,
  dataUrlByteSize,
  droppedImageFiles,
  imageMimeFor,
  normalizeStoredImage,
  prepareImageFile,
  readBlobAsDataUrl,
} from './aiImages';

const PNG_BASE64 = 'iVBORw0KGgp6bm90ZXMtYWktaW1hZ2UtZml4dHVyZQ==';
const PNG_BYTES = Uint8Array.from(atob(PNG_BASE64), (ch) => ch.charCodeAt(0));

function pngFile(name = 'shot.png', type = 'image/png'): File {
  return new File([PNG_BYTES], name, { type });
}

describe('aiImages helpers', () => {
  it('resolves supported MIME types from File type or extension', () => {
    expect(imageMimeFor({ type: 'image/png', name: 'a.png' })).toBe('image/png');
    expect(imageMimeFor({ type: 'image/jpg', name: 'a.jpg' })).toBe('image/jpeg');
    expect(imageMimeFor({ type: '', name: 'photo.JPEG' })).toBe('image/jpeg');
    expect(imageMimeFor({ type: '', name: 'anim.gif' })).toBe('image/gif');
    expect(imageMimeFor({ type: '', name: 'pic.webp' })).toBe('image/webp');
    expect(imageMimeFor({ type: 'image/svg+xml', name: 'a.svg' })).toBeNull();
    expect(imageMimeFor({ type: '', name: 'notes.txt' })).toBeNull();
  });

  it('reads a File as a data URL and computes its byte size', async () => {
    const url = await readBlobAsDataUrl(pngFile());
    expect(url).toBe(`data:image/png;base64,${PNG_BASE64}`);
    expect(dataUrlByteSize(url)).toBe(PNG_BYTES.length);
  });

  it('prepares a small PNG without canvas processing (jsdom fallback)', async () => {
    const result = await prepareImageFile(pngFile('乘法表.png'));
    expect(result.error).toBeUndefined();
    expect(result.image).toMatchObject({
      dataUrl: `data:image/png;base64,${PNG_BASE64}`,
      mime: 'image/png',
      name: '乘法表.png',
      size: PNG_BYTES.length,
    });
  });

  it('rejects unsupported formats and files over 10 MB with clear messages', async () => {
    const svg = new File(['<svg></svg>'], 'icon.svg', { type: 'image/svg+xml' });
    const badType = await prepareImageFile(svg);
    expect(badType.image).toBeUndefined();
    expect(badType.error).toContain('只支持 PNG、JPEG、WebP、GIF');

    const huge = new File([new Uint8Array(1)], 'huge.png', { type: 'image/png' });
    Object.defineProperty(huge, 'size', { value: AI_MAX_IMAGE_BYTES + 1 });
    const tooBig = await prepareImageFile(huge);
    expect(tooBig.image).toBeUndefined();
    expect(tooBig.error).toContain('10 MB');
  });

  it('extracts image files from clipboard items and falls back to files', () => {
    const first = pngFile('a.png');
    const second = pngFile('b.png');
    const fromItems = clipboardImageFiles({
      items: [
        { kind: 'file', type: 'image/png', getAsFile: () => first },
        { kind: 'string', type: 'text/plain', getAsFile: () => null },
      ],
      files: [],
    } as unknown as DataTransfer);
    expect(fromItems).toEqual([first]);

    const fromFiles = clipboardImageFiles({
      items: [],
      files: [first, second, new File(['x'], 'notes.txt', { type: 'text/plain' })],
    } as unknown as DataTransfer);
    expect(fromFiles).toEqual([first, second]);

    expect(clipboardImageFiles(null)).toEqual([]);
    expect(clipboardImageFiles({ items: [], files: [], getData: () => 'hi' } as unknown as DataTransfer)).toEqual([]);
  });

  it('filters dropped image files and ignores non-images', () => {
    const image = pngFile();
    const text = new File(['hi'], 'a.txt', { type: 'text/plain' });
    expect(droppedImageFiles({ files: [image, text] } as unknown as DataTransfer)).toEqual([image]);
    expect(droppedImageFiles({ files: [text] } as unknown as DataTransfer)).toEqual([]);
    expect(droppedImageFiles(null)).toEqual([]);
  });

  it('normalizes stored history images and rejects invalid payloads', () => {
    const stored = normalizeStoredImage({
      dataUrl: `data:image/png;base64,${PNG_BASE64}`,
      mime: 'image/png',
      name: 'shot.png',
      width: 640,
      height: 480,
      size: 42,
    });
    expect(stored).toMatchObject({ mime: 'image/png', name: 'shot.png', width: 640, height: 480, size: 42 });
    expect(normalizeStoredImage({ dataUrl: 'https://example.com/a.png' })).toBeNull();
    expect(normalizeStoredImage({ dataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' })).toBeNull();
    expect(normalizeStoredImage({ dataUrl: 'data:image/png;base64,AAAA', mime: 'image/png' })).toMatchObject({
      mime: 'image/png',
    });
    expect(normalizeStoredImage(null)).toBeNull();
  });
});
