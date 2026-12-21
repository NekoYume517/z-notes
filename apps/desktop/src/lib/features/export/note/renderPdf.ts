/**
 * PDF export using the pure-JS `html2canvas` + `jspdf` pair.
 *
 * The note is rendered with the exact same HTML/CSS as the HTML export into a
 * fixed-width (680px) off-screen column. html2canvas rasterises it once, then
 * the tall bitmap is sliced into A4 content-height pages (preferring blank
 * row gaps so lines are not cut in half) and placed into a jsPDF document.
 * Text (including Chinese) is rasterised by the browser's own font stack, so
 * no font embedding is required.
 */
import { EXPORT_BASE_CSS, renderHtmlParts } from './renderHtml';
import type { NoteExportInput, NoteExportRenderDeps } from './formats';

export const PDF_A4_WIDTH_PT = 595.28;
export const PDF_A4_HEIGHT_PT = 841.89;
/** 15 mm page margin on every side. */
export const PDF_MARGIN_PT = 42.52;
export const PDF_CONTENT_WIDTH_PT = PDF_A4_WIDTH_PT - PDF_MARGIN_PT * 2;
export const PDF_CONTENT_HEIGHT_PT = PDF_A4_HEIGHT_PT - PDF_MARGIN_PT * 2;
/** CSS pixel width of the captured column. */
export const PDF_RENDER_WIDTH_PX = 680;
export const PDF_CAPTURE_SCALE = 2;

export interface PdfPageSlice {
  top: number;
  height: number;
}

/**
 * Split a rasterised page into slices no taller than `sliceHeight`.
 *
 * `findBreak(start, maxEnd, minEnd)` may return a cleaner cut point (for
 * example a blank scanline gap); it is clamped/ignored when invalid.
 */
export function planPdfSlices(
  totalHeight: number,
  sliceHeight: number,
  findBreak?: (start: number, maxEnd: number, minEnd: number) => number | null,
): PdfPageSlice[] {
  const total = Math.max(0, Math.floor(totalHeight));
  const page = Math.max(1, Math.floor(sliceHeight));
  if (total === 0) return [];
  const slices: PdfPageSlice[] = [];
  let top = 0;
  let guard = 0;
  while (top < total && guard < 100_000) {
    guard += 1;
    const remaining = total - top;
    if (remaining <= page) {
      slices.push({ top, height: remaining });
      break;
    }
    const maxEnd = top + page;
    const minEnd = top + Math.floor(page * 0.82);
    let cut = maxEnd;
    if (findBreak) {
      try {
        const found = findBreak(top, maxEnd, minEnd);
        if (
          typeof found === 'number' &&
          Number.isFinite(found) &&
          found > top &&
          found >= minEnd &&
          found <= maxEnd
        ) {
          cut = Math.floor(found);
        }
      } catch {
        /* Keep the hard cut when the heuristic fails. */
      }
    }
    if (cut <= top) cut = maxEnd;
    slices.push({ top, height: cut - top });
    top = cut;
  }
  return slices;
}

export interface Pdf2dContextLike {
  drawImage?(
    source: unknown,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
  getImageData?(sx: number, sy: number, sw: number, sh: number): { data: ArrayLike<number> };
}

export interface PdfCanvasLike {
  width: number;
  height: number;
  getContext(type: '2d'): Pdf2dContextLike | null;
  toDataURL(type?: string, quality?: number): string;
}

export interface PdfDocLike {
  addImage(
    data: string,
    format: string,
    x: number,
    y: number,
    w: number,
    h: number,
    alias?: string,
    compression?: string,
  ): unknown;
  addPage(): unknown;
  output(type: 'arraybuffer'): ArrayBuffer;
  setProperties?(props: Record<string, unknown>): unknown;
}

export interface PdfRuntimeDeps {
  html2canvas?: (
    element: HTMLElement,
    options?: Record<string, unknown>,
  ) => Promise<PdfCanvasLike>;
  jsPDF?: new (options?: Record<string, unknown>) => PdfDocLike;
  createContainer?: (
    bodyHtml: string,
    doc: Document,
  ) => { root: HTMLElement; dispose: () => void };
  createCanvas?: (doc: Document, width: number, height: number) => PdfCanvasLike;
  waitForImages?: (root: HTMLElement) => Promise<void>;
  document?: Document;
}

function restoreInlineStyles(root: ParentNode): void {
  if (typeof (root as Element).querySelectorAll !== 'function') return;
  root.querySelectorAll('[style]').forEach((element) => {
    const raw = element.getAttribute('style');
    if (!raw) return;
    const declared = (element as HTMLElement).style;
    if (!declared || typeof declared.cssText !== 'string') return;
    declared.cssText = raw;
  });
}

function defaultCreateContainer(
  bodyHtml: string,
  doc: Document,
): { root: HTMLElement; dispose: () => void } {
  const style = doc.createElement('style');
  style.setAttribute('data-znotes-export-pdf-style', 'true');
  style.textContent = EXPORT_BASE_CSS;
  doc.head.append(style);
  const host = doc.createElement('div');
  host.setAttribute('data-znotes-export-pdf-host', 'true');
  host.style.position = 'absolute';
  host.style.left = '-10000px';
  host.style.top = '0';
  host.style.width = `${PDF_RENDER_WIDTH_PX}px`;
  host.style.setProperty('background', '#ffffff');
  host.style.setProperty('color', '#1f2328');
  host.style.setProperty('color-scheme', 'light');
  host.style.pointerEvents = 'none';
  const article = doc.createElement('article');
  article.className = 'znote-export znote-export-pdf';
  // Keep exported content light-on-dark-theme independent: the app's dark
  // theme may set light text / dark color-scheme on html/body.
  article.style.setProperty('color', '#1f2328');
  article.style.setProperty('color-scheme', 'light');
  article.style.setProperty('background', '#ffffff');
  article.innerHTML = bodyHtml;
  host.append(article);
  doc.body.append(host);
  return {
    root: article,
    dispose: () => {
      host.remove();
      style.remove();
    },
  };
}

async function defaultWaitForImages(root: HTMLElement): Promise<void> {
  const doc = root.ownerDocument;
  if (doc?.fonts && 'ready' in doc.fonts) {
    try {
      await doc.fonts.ready;
    } catch {
      /* Font loading is best-effort. */
    }
    if (root.querySelector('.katex') && typeof doc.fonts.load === 'function') {
      const families = [
        'KaTeX_Main',
        'KaTeX_Math',
        'KaTeX_AMS',
        'KaTeX_Caligraphic',
        'KaTeX_Fraktur',
        'KaTeX_SansSerif',
        'KaTeX_Script',
        'KaTeX_Size1',
        'KaTeX_Size2',
        'KaTeX_Size3',
        'KaTeX_Size4',
        'KaTeX_Typewriter',
      ];
      try {
        await Promise.all(
          families.map((family) =>
            doc.fonts.load(`1em "${family}"`).catch(() => null),
          ),
        );
        await doc.fonts.ready;
      } catch {
        /* Fall back to system fonts if the FontFaceSet rejects. */
      }
    }
  }
  const images = Array.from(root.querySelectorAll('img'));
  await Promise.all(
    images.map(async (image) => {
      const decodable = image as HTMLImageElement & { decode?: () => Promise<void> };
      if (typeof decodable.decode === 'function') {
        try {
          await decodable.decode();
          return;
        } catch {
          /* Fall back to the load/error event path below. */
        }
      }
      if (image.complete) return;
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          resolve();
        };
        image.addEventListener('load', finish, { once: true });
        image.addEventListener('error', finish, { once: true });
        setTimeout(finish, 5000);
      });
    }),
  );
}

function defaultCreateCanvas(doc: Document, width: number, height: number): PdfCanvasLike {
  const canvas = doc.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas as unknown as PdfCanvasLike;
}

function createFindBreak(
  canvas: PdfCanvasLike,
): (start: number, maxEnd: number, minEnd: number) => number | null {
  return (_start, maxEnd, minEnd) => {
    const context = canvas.getContext('2d');
    if (!context || typeof context.getImageData !== 'function') return null;
    const height = maxEnd - minEnd;
    if (height <= 0 || canvas.width <= 0) return null;
    let data: ArrayLike<number>;
    try {
      data = context.getImageData(0, minEnd, canvas.width, height).data;
    } catch {
      return null;
    }
    const stride = Math.max(1, Math.floor(canvas.width / 120));
    let lastBlankRow = -1;
    for (let row = 0; row < height; row += 1) {
      let ink = false;
      const base = row * canvas.width * 4;
      for (let x = 0; x < canvas.width; x += stride) {
        const index = base + x * 4;
        const r = data[index] ?? 255;
        const g = data[index + 1] ?? 255;
        const b = data[index + 2] ?? 255;
        const a = data[index + 3] ?? 255;
        if (a > 0 && (r < 246 || g < 246 || b < 246)) {
          ink = true;
          break;
        }
      }
      if (!ink) lastBlankRow = row;
    }
    if (lastBlankRow < 0) return null;
    return minEnd + lastBlankRow + 1;
  };
}

export async function renderPdfNote(
  input: NoteExportInput,
  deps: NoteExportRenderDeps = {},
  runtime: PdfRuntimeDeps = {},
): Promise<Uint8Array> {
  const ownerDoc = runtime.document ?? (typeof document !== 'undefined' ? document : undefined);
  if (!ownerDoc) throw new Error('当前环境不支持导出 PDF');

  const parts = await renderHtmlParts(input, deps, { forPdf: true });
  const createContainer = runtime.createContainer ?? defaultCreateContainer;
  const container = createContainer(parts.bodyHtml, ownerDoc);
  restoreInlineStyles(container.root);
  let canvas: PdfCanvasLike;
  try {
    await (runtime.waitForImages ?? defaultWaitForImages)(container.root);
    let capture = runtime.html2canvas;
    if (!capture) {
      const mod = await import('html2canvas');
      const fn =
        (mod as unknown as { default?: typeof capture }).default ??
        (mod as unknown as typeof capture);
      if (!fn) throw new Error('无法加载 PDF 渲染组件');
      capture = fn;
    }
    canvas = await capture(container.root, {
      scale: PDF_CAPTURE_SCALE,
      backgroundColor: '#ffffff',
      useCORS: true,
      logging: false,
      windowWidth: PDF_RENDER_WIDTH_PX,
    });
  } finally {
    container.dispose();
  }

  if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
    throw new Error('无法渲染笔记内容');
  }

  let PdfCtor = runtime.jsPDF;
  if (!PdfCtor) {
    const mod = (await import('jspdf')) as unknown as {
      jsPDF?: new (options?: Record<string, unknown>) => PdfDocLike;
      default?: new (options?: Record<string, unknown>) => PdfDocLike;
    };
    PdfCtor = mod.jsPDF ?? mod.default;
  }
  if (!PdfCtor) throw new Error('无法加载 PDF 生成组件');

  const sliceHeight = Math.max(
    1,
    Math.floor(canvas.width * (PDF_CONTENT_HEIGHT_PT / PDF_CONTENT_WIDTH_PT)),
  );
  const slices = planPdfSlices(canvas.height, sliceHeight, createFindBreak(canvas));
  if (slices.length === 0) throw new Error('笔记内容为空');

  const pdf = new PdfCtor({ unit: 'pt', format: 'a4', orientation: 'portrait' });
  if (typeof pdf.setProperties === 'function') {
    try {
      pdf.setProperties({ title: parts.title, creator: 'Z-Notes' });
    } catch {
      /* Metadata is optional. */
    }
  }

  const createCanvas = runtime.createCanvas ?? defaultCreateCanvas;
  const pxToPt = PDF_CONTENT_WIDTH_PT / canvas.width;

  slices.forEach((slice, index) => {
    if (index > 0) pdf.addPage();
    const pageCanvas = createCanvas(ownerDoc, canvas.width, slice.height);
    const context = pageCanvas.getContext('2d');
    if (!context || typeof context.drawImage !== 'function') {
      throw new Error('无法创建 PDF 页面画布');
    }
    context.drawImage(
      canvas,
      0,
      slice.top,
      canvas.width,
      slice.height,
      0,
      0,
      canvas.width,
      slice.height,
    );
    const dataUrl = pageCanvas.toDataURL('image/jpeg', 0.92);
    pdf.addImage(
      dataUrl,
      'JPEG',
      PDF_MARGIN_PT,
      PDF_MARGIN_PT,
      PDF_CONTENT_WIDTH_PT,
      slice.height * pxToPt,
    );
  });

  const buffer = pdf.output('arraybuffer');
  return new Uint8Array(buffer);
}
