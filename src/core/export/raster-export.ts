import { zipSync } from 'fflate';
import { ExportError, type DocumentSnapshot, type ExportArtifact, type ExportOptions } from './contracts.ts';
import { exportBackground, exportFilename, exportHtmlPage, prepareExportContent, type ExportContent } from './html-export.ts';
import type { PdfText } from './pdf-engine.ts';

const IMAGE_WIDTH = 900;
const MAX_CANVAS_SIDE = 16_384;
const MAX_CANVAS_PIXELS = 22_000_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_PDF_PAGES = 100;
const MAX_IMAGE_SEGMENTS = 100;
const IMAGE_SEGMENT_HEIGHT = 1200;
const MM_TO_PX = 96 / 25.4;
const IMAGE_MIME = { png: 'image/png', jpg: 'image/jpeg' } as const;

type RasterFormat = keyof typeof IMAGE_MIME;
type VerticalBand = Readonly<{ top: number; bottom: number }>;
type Page = Readonly<{ top: number; height: number }>;
interface RasterLayout {
  readonly pages: readonly Page[];
  readonly markup: string;
  readonly width: number;
  readonly documentHeight: number;
  readonly background: string;
}

export interface ExportProgress {
  readonly signal: AbortSignal;
  readonly onPage: (completed: number, total: number) => void;
}

function checkAborted(progress?: ExportProgress) {
  progress?.signal.throwIfAborted();
}

export function rasterDimensions(width: number, height: number, scale: number): { width: number; height: number } {
  const outputWidth = Math.ceil(width * scale);
  const outputHeight = Math.ceil(height * scale);
  if (!Number.isSafeInteger(outputWidth) || !Number.isSafeInteger(outputHeight) || outputWidth < 1 || outputHeight < 1 ||
      outputWidth > MAX_CANVAS_SIDE || outputHeight > MAX_CANVAS_SIDE || outputWidth * outputHeight > MAX_CANVAS_PIXELS) {
    throw new ExportError('document-too-large', '文档超出导出尺寸上限。请选择较低清晰度，或拆分文档后再导出。');
  }
  return { width: outputWidth, height: outputHeight };
}

export function planPdfPages(
  height: number,
  pageHeight: number,
  blockEnds: readonly number[],
  protectedBands: readonly VerticalBand[] = [],
  maxPages = MAX_PDF_PAGES,
): readonly { top: number; height: number }[] {
  const pages: { top: number; height: number }[] = [];
  const bands = mergeBands(protectedBands);
  let top = 0;
  let blockIndex = 0;
  let bandIndex = 0;
  while (top < height) {
    if (pages.length >= maxPages) {
      throw new ExportError('document-too-large', `单份文档最多导出 ${maxPages} 页或分段。请拆分文档后再导出。`);
    }
    const maxBottom = Math.min(top + pageHeight, height);
    let suggestedBottom = 0;
    while (blockIndex < blockEnds.length && blockEnds[blockIndex] <= maxBottom) {
      const end = blockEnds[blockIndex++];
      if (end > top) suggestedBottom = end;
    }
    // Prefer the end of a complete block when it leaves little unused page space.
    const candidate = maxBottom < height && suggestedBottom >= top + pageHeight * 0.72 ? suggestedBottom : maxBottom;
    while (bandIndex < bands.length && bands[bandIndex].bottom <= candidate) bandIndex++;
    const band = bands[bandIndex];
    const bottom = band && band.top < candidate && band.top > top ? band.top : candidate;
    pages.push({ top, height: bottom - top });
    top = bottom;
  }
  return pages;
}

function mergeBands(bands: readonly VerticalBand[]): readonly VerticalBand[] {
  const ordered = [...bands].sort((left, right) => left.top - right.top || left.bottom - right.bottom);
  const merged: { top: number; bottom: number }[] = [];
  for (const band of ordered) {
    const previous = merged.at(-1);
    if (previous && previous.bottom > band.top) previous.bottom = Math.max(previous.bottom, band.bottom);
    else merged.push({ top: band.top, bottom: band.bottom });
  }
  return merged;
}

function textBands(body: HTMLElement, bodyTop: number, pageHeight: number): readonly VerticalBand[] {
  const bands: VerticalBand[] = [];
  const owner = body.ownerDocument;
  const range = owner.createRange();
  const walker = owner.createTreeWalker(body.querySelector('main') ?? body, NodeFilter.SHOW_TEXT);
  const include = (bounds: DOMRect) => {
    if (bounds.height <= 0 || bounds.height >= pageHeight || bounds.width <= 0) return;
    const band = { top: Math.floor(bounds.top - bodyTop), bottom: Math.ceil(bounds.bottom - bodyTop) };
    if (band.bottom > band.top) bands.push(band);
  };
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim() || node.parentElement?.closest('math')) continue;
    range.selectNodeContents(node);
    for (const bounds of range.getClientRects()) include(bounds);
  }
  for (const item of body.querySelectorAll('img, math')) include(item.getBoundingClientRect());
  for (const heading of body.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
    const next = heading.nextElementSibling;
    if (!next) continue;
    range.selectNodeContents(next);
    const line = Array.from(range.getClientRects())
      .filter(box => box.width > 0 && box.height > 0)
      .sort((left, right) => left.top - right.top || left.bottom - right.bottom)[0];
    if (!line) continue;
    const top = Math.floor(heading.getBoundingClientRect().top - bodyTop);
    const bottom = Math.ceil(line.bottom - bodyTop);
    if (bottom > top && bottom - top < pageHeight) bands.push({ top, bottom });
  }
  return bands;
}

function pageCuts(body: HTMLElement, pageHeight: number, maxPages: number) {
  const bounds = body.getBoundingClientRect();
  const height = Math.max(1, Math.ceil(bounds.height));
  if (height > pageHeight * maxPages) {
    throw new ExportError('document-too-large', `单份文档最多导出 ${maxPages} 页或分段。请拆分文档后再导出。`);
  }
  const blockEnds = Array.from(body.querySelectorAll('main > *'), block =>
    Math.ceil(block.getBoundingClientRect().bottom - bounds.top)).sort((left, right) => left - right);
  return planPdfPages(height, pageHeight, blockEnds, textBands(body, bounds.top, pageHeight), maxPages);
}

function outputScale(options?: Readonly<ExportOptions>): number {
  const scale = options?.scale ?? 2;
  if (scale !== 1 && scale !== 2) throw new ExportError('invalid-options', '清晰度支持 1× 或 2×。');
  return scale;
}

export function pdfLayout(options?: Readonly<ExportOptions>) {
  const paper = options?.paper ?? 'a4';
  const orientation = options?.orientation ?? 'portrait';
  const margin = options?.marginMm ?? 12;
  if ((paper !== 'a4' && paper !== 'letter') || (orientation !== 'portrait' && orientation !== 'landscape') ||
      !Number.isFinite(margin) || margin < 5 || margin > 35) {
    throw new ExportError('invalid-options', '请选择有效纸张、方向和 5–35 mm 页边距。');
  }
  const [portraitWidth, portraitHeight] = paper === 'a4' ? [210, 297] : [215.9, 279.4];
  const [widthMm, heightMm] = orientation === 'portrait' ? [portraitWidth, portraitHeight] : [portraitHeight, portraitWidth];
  const contentWidthMm = widthMm - margin * 2;
  const width = Math.floor(contentWidthMm * MM_TO_PX);
  const pageHeight = Math.floor(width * (heightMm - margin * 2) / contentWidthMm);
  return { widthMm, heightMm, margin, contentWidthMm, width, pageHeight };
}

async function withExportPage<T>(
  content: ExportContent,
  width: number,
  padding: number,
  options: Readonly<ExportOptions> | undefined,
  render: (body: HTMLElement) => T | Promise<T>,
  maxImageHeight?: number,
  signal?: AbortSignal,
): Promise<T> {
  if (typeof document === 'undefined') throw new ExportError('native-host-required', '此格式需要浏览器或桌面应用的排版环境。');
  signal?.throwIfAborted();
  const frame = document.createElement('iframe');
  frame.title = '导出渲染';
  frame.tabIndex = -1;
  frame.setAttribute('aria-hidden', 'true');
  frame.setAttribute('sandbox', 'allow-same-origin');
  Object.assign(frame.style, {
    position: 'fixed', top: '0', left: '-10000px', width: `${width}px`, height: '800px', border: '0', pointerEvents: 'none',
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let abortLoad: (() => void) | undefined;
  const loaded = new Promise<void>((resolve, reject) => {
    abortLoad = () => reject(signal?.reason);
    signal?.addEventListener('abort', abortLoad, { once: true });
    frame.addEventListener('load', () => resolve(), { once: true });
    timeout = setTimeout(() => reject(new ExportError('render-failed', '等待导出排版超时。')), 15_000);
  });
  frame.srcdoc = exportHtmlPage(content, options);
  document.body.append(frame);
  try {
    await loaded;
    const childDocument = frame.contentDocument;
    if (!childDocument?.body) throw new ExportError('render-failed', '无法建立导出排版环境。');
    const body = childDocument.body;
    Object.assign(body.style, { maxWidth: 'none', width: `${width}px`, padding: `${padding}px`, margin: '0', backgroundColor: exportBackground(options) });
    childDocument.documentElement.style.overflow = 'hidden';
    await childDocument.fonts.ready;
    signal?.throwIfAborted();
    for (const image of childDocument.images) {
      try {
        await image.decode();
        if (maxImageHeight) {
          // Preserve the intrinsic proportions while fitting oversized images on one page.
          image.style.maxWidth = `min(100%, ${Math.max(1, Math.floor(maxImageHeight * image.naturalWidth / image.naturalHeight))}px)`;
        }
      } catch {
        const fallback = childDocument.createElement('span');
        fallback.textContent = `${image.alt || '图片'}（图片无法解码）`;
        image.replaceWith(fallback);
      }
      signal?.throwIfAborted();
    }
    const overflows = [...body.querySelectorAll('pre, table, math')].some(
      element => element.clientWidth > 0 && element.scrollWidth > element.clientWidth + 1,
    );
    if (body.scrollWidth > width + 1 || overflows) {
      throw new ExportError('document-too-large', '表格、代码或公式超出页面宽度。请缩短内容，或尝试横向 PDF。');
    }
    return await render(body);
  } finally {
    clearTimeout(timeout);
    if (abortLoad) signal?.removeEventListener('abort', abortLoad);
    frame.remove();
  }
}

function captureDocument(body: HTMLElement): string {
  const fragment = document.importNode(body, true);
  const stylesheet = body.ownerDocument.querySelector('style');
  if (stylesheet) fragment.prepend(document.importNode(stylesheet, true));
  return new XMLSerializer().serializeToString(fragment);
}

function rasterLayout(body: HTMLElement, width: number, pages: readonly Page[], background: string): RasterLayout {
  return { width, pages, background, markup: captureDocument(body), documentHeight: Math.ceil(body.getBoundingClientRect().height) };
}

async function capture(
  markup: string,
  width: number,
  documentHeight: number,
  height: number,
  scale: number,
  background: string,
  top = 0,
): Promise<HTMLCanvasElement> {
  const expected = rasterDimensions(width, height, scale);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${expected.width}" height="${expected.height}" viewBox="0 0 ${width} ${height}"><foreignObject width="${width}" height="${documentHeight}" y="${-top}">${markup}</foreignObject></svg>`;
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();

  const canvas = document.createElement('canvas');
  canvas.width = expected.width;
  canvas.height = expected.height;
  const context = canvas.getContext('2d');
  if (!context) throw new ExportError('render-failed', '无法建立导出画布。');
  context.fillStyle = background;
  context.fillRect(0, 0, expected.width, expected.height);
  context.drawImage(image, 0, 0);
  return canvas;
}

function encodeCanvas(canvas: HTMLCanvasElement, mime: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob?.type === mime) resolve(blob);
      else reject(new ExportError('render-failed', '无法生成所选格式的图像。'));
    }, mime, 0.94);
  });
}

async function captureImage(
  layout: RasterLayout,
  page: Page,
  format: RasterFormat,
  scale: number,
): Promise<Uint8Array> {
  const canvas = await capture(layout.markup, layout.width, layout.documentHeight, page.height, scale, layout.background, page.top);
  try {
    const image = await encodeCanvas(canvas, IMAGE_MIME[format]);
    return new Uint8Array(await image.arrayBuffer());
  } finally {
    canvas.width = 0;
  }
}

function prepareImageLayout(content: ExportContent, options?: Readonly<ExportOptions>, signal?: AbortSignal) {
  const scale = outputScale(options);
  const background = exportBackground(options);
  const split = options?.splitImages;
  return withExportPage(content, IMAGE_WIDTH, 36, options, body => {
    const height = Math.ceil(body.getBoundingClientRect().height);
    if (!split) {
      try {
        rasterDimensions(IMAGE_WIDTH, height, scale);
      } catch (error) {
        if (error instanceof ExportError && error.code === 'document-too-large') {
          throw new ExportError('document-too-large', '单张图片超出尺寸上限。请降低清晰度或选择分段图片（ZIP）。');
        }
        throw error;
      }
    }
    const pages = split ? pageCuts(body, IMAGE_SEGMENT_HEIGHT, MAX_IMAGE_SEGMENTS) : [{ top: 0, height }];
    return { ...rasterLayout(body, IMAGE_WIDTH, pages, background), kind: 'image' as const, scale };
  }, split ? IMAGE_SEGMENT_HEIGHT - 8 : undefined, signal);
}

async function renderImage(
  content: ExportContent,
  format: RasterFormat,
  options?: Readonly<ExportOptions>,
  progress?: ExportProgress,
): Promise<Uint8Array> {
  const layout = await prepareImageLayout(content, options, progress?.signal);
  checkAborted(progress);
  progress?.onPage(0, layout.pages.length);
  if (!options?.splitImages) {
    const image = await captureImage(layout, layout.pages[0], format, layout.scale);
    checkAborted(progress);
    progress?.onPage(1, 1);
    return image;
  }
  const files: Record<string, Uint8Array> = {};
  let payloadBytes = 0;
  for (const [index, page] of layout.pages.entries()) {
    checkAborted(progress);
    const image = await captureImage(layout, page, format, layout.scale);
    checkAborted(progress);
    payloadBytes += image.length;
    if (payloadBytes > MAX_OUTPUT_BYTES) {
      throw new ExportError('document-too-large', '分段图片超过 64 MiB。请选择较低清晰度，或拆分文档。');
    }
    files[`page-${String(index + 1).padStart(3, '0')}.${format}`] = image;
    progress?.onPage(index + 1, layout.pages.length);
  }
  return zipSync(files, { level: 0 });
}

function splitTextRuns(body: HTMLElement, pages: readonly Page[], layout: ReturnType<typeof pdfLayout>) {
  const owner = body.ownerDocument;
  const range = owner.createRange();
  const walker = owner.createTreeWalker(body.querySelector('main') ?? body, NodeFilter.SHOW_TEXT);
  const bodyBounds = body.getBoundingClientRect();
  const mmPerPixel = layout.contentWidthMm / layout.width;
  const pointPerPixel = mmPerPixel * 72 / 25.4;
  const margin = layout.margin * 72 / 25.4;
  const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const layers: PdfText[][] = pages.map(() => []);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement?.closest('annotation, annotation-xml')) continue;
    const text = (node as Text).data;
    const rect = (start: number, end: number) => {
      range.setStart(node, start);
      range.setEnd(node, end);
      return range.getBoundingClientRect();
    };
    range.selectNodeContents(node);
    const rectangles = Array.from(range.getClientRects()).filter(box => box.width > 0 && box.height > 0);
    if (rectangles.length === 0) continue;
    const add = (value: string, box: DOMRect) => {
      if (!value || !box.width || !box.height) return;
      const y = box.top - bodyBounds.top + box.height / 2;
      const index = pages.findIndex(page => page.top <= y && y < page.top + page.height);
      if (index < 0) return;
      layers[index].push({
        text: value, x: margin + (box.left - bodyBounds.left) * pointPerPixel,
        y: margin + (box.bottom - bodyBounds.top - pages[index].top) * pointPerPixel,
        width: box.width * pointPerPixel, height: box.height * pointPerPixel,
      });
    };
    if (rectangles.length === 1) {
      add(text, rectangles[0]);
      continue;
    }
    const segments = Array.from(graphemes.segment(text));
    let start = 0;
    while (start < segments.length) {
      const offset = segments[start].index;
      const top = rect(offset, offset + segments[start].segment.length).top;
      let left = start + 1;
      let right = segments.length;
      while (left < right) {
        const mid = Math.ceil((left + right) / 2);
        const last = segments[mid - 1];
        if (Math.abs(rect(last.index, last.index + last.segment.length).top - top) < 1) left = mid;
        else right = mid - 1;
      }
      const end = segments[left]?.index ?? text.length;
      add(text.slice(offset, end), rect(offset, end));
      start = left;
    }
  }
  return layers;
}

export async function previewRenderedLayout(
  format: 'pdf' | RasterFormat,
  content: ExportContent,
  options: Readonly<ExportOptions>,
  signal: AbortSignal,
) {
  if (format !== 'pdf') return prepareImageLayout(content, options, signal);
  const layout = pdfLayout(options);
  return withExportPage(content, layout.width, 0, options, body => {
    const pages = pageCuts(body, layout.pageHeight, MAX_PDF_PAGES);
    return { ...layout, ...rasterLayout(body, layout.width, pages, exportBackground(options)), kind: 'pdf' as const };
  }, layout.pageHeight - 8, signal);
}

export async function previewRenderedPage(layout: RasterLayout, index: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const page = layout.pages[index];
  const canvas = await capture(layout.markup, layout.width, layout.documentHeight, page.height, 1, layout.background, page.top);
  try {
    signal.throwIfAborted();
    return await encodeCanvas(canvas, IMAGE_MIME.png);
  } finally {
    canvas.width = 0;
  }
}

async function renderPdf(
  content: ExportContent,
  options?: Readonly<ExportOptions>,
  progress?: ExportProgress,
): Promise<Uint8Array> {
  const { createPdf } = await import('./pdf-engine.ts');
  const layout = pdfLayout(options);
  const scale = outputScale(options);
  return withExportPage(content, layout.width, 0, options, async body => {
    const cuts = pageCuts(body, layout.pageHeight, MAX_PDF_PAGES);
    const pdf = await createPdf(layout.widthMm, layout.heightMm, options?.title?.trim() || content.title);
    const background = exportBackground(options);
    const rgb = [1, 3, 5].map(index => Number.parseInt(background.slice(index, index + 2), 16) / 255) as [number, number, number];
    const raster = rasterLayout(body, layout.width, cuts, background);
    const text = splitTextRuns(body, cuts, layout);
    let imageBytes = 0;
    progress?.onPage(0, cuts.length);
    for (const [index, page] of cuts.entries()) {
      checkAborted(progress);
      const image = await captureImage(raster, page, 'jpg', scale);
      checkAborted(progress);
      imageBytes += image.length;
      if (imageBytes > MAX_OUTPUT_BYTES) throw new ExportError('document-too-large', 'PDF 导出超过 64 MiB。请选择较低清晰度，或拆分文档。');
      await pdf.addPage(image, layout.margin, layout.contentWidthMm, page.height * layout.contentWidthMm / layout.width,
        rgb, text[index]);
      progress?.onPage(index + 1, cuts.length);
    }
    checkAborted(progress);
    return pdf.save();
  }, layout.pageHeight - 8, progress?.signal);
}

export async function exportRendered(
  format: 'pdf' | RasterFormat,
  snapshot: Readonly<DocumentSnapshot>,
  options?: Readonly<ExportOptions>,
  prepared?: ExportContent,
  progress?: ExportProgress,
): Promise<ExportArtifact> {
  if (typeof document === 'undefined') throw new ExportError('native-host-required', '此格式需要浏览器或桌面应用的排版环境。');
  try {
    const content = prepared ?? await prepareExportContent(snapshot);
    checkAborted(progress);
    const bytes = await (format === 'pdf' ? renderPdf(content, options, progress) : renderImage(content, format, options, progress));
    checkAborted(progress);
    if (bytes.byteLength > MAX_OUTPUT_BYTES) throw new ExportError('document-too-large', '导出超过 64 MiB。请选择较低清晰度，或拆分文档。');
    const split = format !== 'pdf' && options?.splitImages;
    const filename = exportFilename(snapshot.name, format);
    return {
      format, bytes, suggestedName: split ? `${filename}.zip` : filename, revision: content.revision,
      mimeType: format === 'pdf' ? 'application/pdf' : split ? 'application/zip' : IMAGE_MIME[format],
    };
  } catch (error) {
    checkAborted(progress);
    if (error instanceof ExportError) throw error;
    throw new ExportError('render-failed', '无法渲染所选导出格式。请检查文档内容后重试。');
  }
}
