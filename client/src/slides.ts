/**
 * In-browser slide image processor and WebP compressor for LowCast.
 * Converts uploaded PNG/JPEG/PDF pages to dual-resolution WebP binaries
 * to enable instant low-quality previews followed by progressive full quality.
 */
import * as pdfjsLib from 'pdfjs-dist';
import { SlideQuality, SlideDataPayload } from '@lowcast/shared';

// WHY: Configure PDF.js worker to enable asynchronous PDF page rendering in browser
pdfjsLib.GlobalWorkerOptions.workerSrc = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${pdfjsLib.version}/pdf.worker.min.mjs`;

export interface SlidePage {
  index: number;
  previewWebP: Uint8Array;
  fullWebP: Uint8Array;
  aspectRatio: number;
}

/**
 * Compresses an HTMLCanvasElement to a WebP Uint8Array.
 * WHY: WebP achieves ~30% higher compression than JPEG, saving critical bandwidth.
 */
export async function canvasToWebP(canvas: HTMLCanvasElement, quality: number): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/webp', quality));
  if (!blob) throw new Error('Failed to encode canvas to WebP');
  const buffer = await blob.arrayBuffer();
  return new Uint8Array(buffer);
}

/**
 * Resizes an image to target dimensions on an off-screen canvas.
 * WHY: Downsampling before WebP encoding produces small ~2KB preview thumbnails.
 */
export function renderToResizedCanvas(
  source: HTMLImageElement | HTMLCanvasElement,
  width: number,
  height: number
): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  const ctx = c.getContext('2d')!;
  ctx.drawImage(source, 0, 0, width, height);
  return c;
}

/**
 * Generates low-quality preview and full-quality WebP pairs from an image canvas.
 * WHY: Previews download in <1s over 64k; full-res trickles progressively in background.
 */
export async function processCanvasToSlide(sourceCanvas: HTMLCanvasElement, index: number): Promise<SlidePage> {
  const fullWebP = await canvasToWebP(sourceCanvas, 0.75);

  // Downsample to 480px width for preview thumbnail
  const previewWidth = 480;
  const previewHeight = Math.round((sourceCanvas.height / sourceCanvas.width) * previewWidth);
  const previewCanvas = renderToResizedCanvas(sourceCanvas, previewWidth, previewHeight);
  const previewWebP = await canvasToWebP(previewCanvas, 0.2);

  return {
    index,
    previewWebP,
    fullWebP,
    aspectRatio: sourceCanvas.width / sourceCanvas.height,
  };
}

/**
 * Converts an image file (PNG/JPEG) into a SlidePage.
 * WHY: Teachers frequently use PNG exports of their PowerPoint/Keynote slides.
 */
export async function processImageFile(file: File, index: number): Promise<SlidePage> {
  const img = new Image();
  const url = URL.createObjectURL(file);
  await new Promise((res, rej) => {
    img.onload = res;
    img.onerror = rej;
    img.src = url;
  });
  URL.revokeObjectURL(url);

  const canvas = renderToResizedCanvas(img, 1280, Math.round((img.height / img.width) * 1280));
  return processCanvasToSlide(canvas, index);
}

/**
 * Converts a PDF file into an array of SlidePages.
 * WHY: PDF is the academic standard format for lecture presentations.
 */
export async function processPdfFile(file: File): Promise<SlidePage[]> {
  const buffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buffer }).promise;
  const pages: SlidePage[] = [];

  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const viewport = page.getViewport({ scale: 1.5 });

    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext('2d')!;

    await (page.render as any)({ canvasContext: ctx, viewport, canvas }).promise;
    pages.push(await processCanvasToSlide(canvas, i - 1));
  }
  return pages;
}

/**
 * Slices a WebP binary into chunk payloads.
 * WHY: Chunking prevents single large frames from delaying high-priority audio packets.
 */
export function chunkSlideData(
  slideIndex: number,
  quality: SlideQuality,
  data: Uint8Array,
  chunkSize = 1024
): SlideDataPayload[] {
  const totalChunks = Math.ceil(data.byteLength / chunkSize) || 1;
  const chunks: SlideDataPayload[] = [];

  for (let i = 0; i < totalChunks; i++) {
    const start = i * chunkSize;
    const end = Math.min(start + chunkSize, data.byteLength);
    chunks.push({
      slideIndex,
      quality,
      chunkIndex: i,
      totalChunks,
      data: data.slice(start, end),
    });
  }
  return chunks;
}
