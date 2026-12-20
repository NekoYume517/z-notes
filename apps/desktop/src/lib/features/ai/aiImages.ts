/**
 * Image attachments for the AI assistant composer: clipboard / drag-and-drop
 * extraction, validation, client-side downscaling and data-URL encoding.
 *
 * The same helpers work in the desktop WebView and the browser build; when
 * image decoding / canvas is unavailable (jsdom tests, very old engines) the
 * original data URL is kept as long as it fits within the size limits.
 */

export interface AiImage {
  /** `data:image/<mime>;base64,...` */
  dataUrl: string;
  mime: string;
  name?: string;
  width?: number;
  height?: number;
  /** Encoded byte size (base64 payload). */
  size?: number;
}

export const AI_MAX_IMAGES = 4;
export const AI_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const AI_MAX_IMAGE_DATA_URL_CHARS = 4_000_000;
export const AI_MAX_IMAGE_DIMENSION = 1568;
export const AI_IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif';
export const AI_SUPPORTED_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;

const EXTENSION_MIMES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

function normalizeMime(mime: string): string | null {
  const lower = mime.trim().toLowerCase();
  if (lower === 'image/jpg') return 'image/jpeg';
  return (AI_SUPPORTED_IMAGE_MIMES as readonly string[]).includes(lower) ? lower : null;
}

/** Resolve a supported image MIME type from the File type or extension. */
export function imageMimeFor(file: { type?: string; name?: string }): string | null {
  const fromType = file.type ? normalizeMime(file.type) : null;
  if (fromType) return fromType;
  const name = file.name ?? '';
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  return EXTENSION_MIMES[ext] ?? null;
}

/** Approximate decoded byte size of a base64 data URL. */
export function dataUrlByteSize(dataUrl: string): number {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) return 0;
  const payload = dataUrl.slice(comma + 1).replace(/\s+/g, '');
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
}

function mimeFromDataUrl(dataUrl: string): string {
  const match = /^data:([^;,]+)[;,]/.exec(dataUrl);
  return match ? normalizeMime(match[1]) ?? match[1].toLowerCase() : 'image/png';
}

/** Read a Blob/File as a base64 data URL. */
export function readBlobAsDataUrl(blob: Blob): Promise<string> {
  if (typeof FileReader !== 'undefined') {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
      reader.onerror = () => reject(reader.error ?? new Error('读取图片失败'));
      reader.readAsDataURL(blob);
    });
  }
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer().then((buffer) => {
      const bytes = new Uint8Array(buffer);
      let binary = '';
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
      }
      const type = blob.type || 'image/png';
      return `data:${type};base64,${btoa(binary)}`;
    });
  }
  return Promise.reject(new Error('无法读取图片'));
}

interface OptimizedImage {
  dataUrl: string;
  mime: string;
  width?: number;
  height?: number;
}

function canvasAvailable(): boolean {
  if (typeof document === 'undefined' || typeof Image === 'undefined') return false;
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return false;
  try {
    const canvas = document.createElement('canvas');
    return !!canvas.getContext && !!canvas.getContext('2d');
  } catch {
    return false;
  }
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('无法解析图片'));
    image.src = dataUrl;
  });
}

/**
 * Downscale / re-encode large images so they stay under the data URL limit
 * (and within typical vision-model resolution limits). Returns the original
 * data URL when it is already small enough or when canvas is unavailable.
 */
async function optimizeImage(dataUrl: string, mime: string): Promise<OptimizedImage> {
  const needsShrink = dataUrl.length > AI_MAX_IMAGE_DATA_URL_CHARS;
  if (!canvasAvailable()) {
    if (needsShrink) throw new Error('图片过大（压缩后仍超过限制），请换一张较小的图片');
    return { dataUrl, mime };
  }
  let image: HTMLImageElement;
  try {
    image = await loadImage(dataUrl);
  } catch {
    if (needsShrink) throw new Error('无法解析图片，请换一张 PNG、JPEG、WebP 或 GIF 图片');
    return { dataUrl, mime };
  }
  const naturalWidth = image.naturalWidth || image.width || 0;
  const naturalHeight = image.naturalHeight || image.height || 0;
  const fitsDimensions = naturalWidth > 0 && naturalHeight > 0
    && Math.max(naturalWidth, naturalHeight) <= AI_MAX_IMAGE_DIMENSION;
  if (fitsDimensions && dataUrl.length <= 1_500_000) {
    return { dataUrl, mime, width: naturalWidth, height: naturalHeight };
  }
  if (naturalWidth === 0 || naturalHeight === 0) {
    if (needsShrink) throw new Error('图片过大（压缩后仍超过限制），请换一张较小的图片');
    return { dataUrl, mime };
  }
  const attempts: Array<{ dimension: number; quality: number }> = [
    { dimension: AI_MAX_IMAGE_DIMENSION, quality: 0.9 },
    { dimension: 1024, quality: 0.82 },
    { dimension: 768, quality: 0.72 },
  ];
  for (const attempt of attempts) {
    const scale = Math.min(1, attempt.dimension / Math.max(naturalWidth, naturalHeight));
    const width = Math.max(1, Math.round(naturalWidth * scale));
    const height = Math.max(1, Math.round(naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) break;
    // White matte for JPEG fallbacks so transparent PNG areas do not turn black.
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    context.drawImage(image, 0, 0, width, height);
    for (const outputMime of ['image/webp', 'image/jpeg']) {
      const encoded = canvas.toDataURL(outputMime, attempt.quality);
      const actualMime = encoded.startsWith(`data:${outputMime}`) ? outputMime : mimeFromDataUrl(encoded);
      if (!encoded.startsWith('data:image/')) continue;
      if (encoded.length <= AI_MAX_IMAGE_DATA_URL_CHARS) {
        return { dataUrl: encoded, mime: actualMime, width, height };
      }
    }
  }
  throw new Error('图片过大（压缩后仍超过限制），请换一张较小的图片');
}

export interface PrepareImageResult {
  image?: AiImage;
  error?: string;
}

/** Validate, read and (when needed) compress one image file. */
export async function prepareImageFile(file: File | Blob, fallbackName?: string): Promise<PrepareImageResult> {
  const name = (typeof (file as File).name === 'string' && (file as File).name) || fallbackName || '图片';
  const mime = imageMimeFor({ type: file.type, name });
  if (!mime) {
    return { error: `只支持 PNG、JPEG、WebP、GIF 图片（${name}）` };
  }
  if (file.size > AI_MAX_IMAGE_BYTES) {
    return { error: `图片「${name}」超过 10 MB，请压缩后再添加` };
  }
  let dataUrl = '';
  try {
    dataUrl = await readBlobAsDataUrl(file);
  } catch {
    return { error: `无法读取图片「${name}」` };
  }
  if (!dataUrl.startsWith('data:image/')) {
    return { error: `图片「${name}」格式无效` };
  }
  try {
    const optimized = await optimizeImage(dataUrl, mime);
    return {
      image: {
        dataUrl: optimized.dataUrl,
        mime: optimized.mime,
        name,
        width: optimized.width,
        height: optimized.height,
        size: dataUrlByteSize(optimized.dataUrl),
      },
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : '图片处理失败' };
  }
}

function filesFromList(list: ArrayLike<File> | null | undefined): File[] {
  if (!list) return [];
  const files: File[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const file = list[i];
    if (file) files.push(file);
  }
  return files;
}

/** Image files available in a clipboard paste (screenshots, copied image files). */
export function clipboardImageFiles(clipboardData: DataTransfer | null | undefined): File[] {
  if (!clipboardData) return [];
  const files: File[] = [];
  const items = clipboardData.items;
  if (items && items.length > 0) {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item || item.kind !== 'file') continue;
      const type = item.type || '';
      if (type && !type.toLowerCase().startsWith('image/')) continue;
      const file = typeof item.getAsFile === 'function' ? item.getAsFile() : null;
      if (file && imageMimeFor({ type: file.type || type, name: file.name })) {
        files.push(file);
      }
    }
  }
  if (files.length === 0) {
    for (const file of filesFromList(clipboardData.files)) {
      if (imageMimeFor({ type: file.type, name: file.name })) files.push(file);
    }
  }
  return files;
}

/** Image files from a drag-and-drop transfer. */
export function droppedImageFiles(dataTransfer: DataTransfer | null | undefined): File[] {
  if (!dataTransfer) return [];
  return filesFromList(dataTransfer.files).filter((file) =>
    imageMimeFor({ type: file.type, name: file.name }) !== null,
  );
}

/** All files from a drop (used to distinguish non-image drops). */
export function droppedFiles(dataTransfer: DataTransfer | null | undefined): File[] {
  if (!dataTransfer) return [];
  return filesFromList(dataTransfer.files);
}

/** Validate and normalize images restored from localStorage history. */
export function normalizeStoredImage(raw: unknown): AiImage | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const dataUrl = typeof record.dataUrl === 'string' ? record.dataUrl : '';
  if (!dataUrl.startsWith('data:image/') || dataUrl.length > AI_MAX_IMAGE_DATA_URL_CHARS) return null;
  const mime = typeof record.mime === 'string' && record.mime
    ? normalizeMime(record.mime) ?? mimeFromDataUrl(dataUrl)
    : mimeFromDataUrl(dataUrl);
  if (!normalizeMime(mime)) return null;
  const width = typeof record.width === 'number' && Number.isFinite(record.width) ? record.width : undefined;
  const height = typeof record.height === 'number' && Number.isFinite(record.height) ? record.height : undefined;
  const size = typeof record.size === 'number' && Number.isFinite(record.size) ? record.size : undefined;
  return {
    dataUrl,
    mime,
    name: typeof record.name === 'string' && record.name ? record.name : undefined,
    width,
    height,
    size,
  };
}
