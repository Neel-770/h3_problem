/**
 * In-browser slide image processor and WebP compressor for LowCast.
 * Converts uploaded PNG/JPEG/PDF pages to dual-resolution WebP binaries
 * to enable instant low-quality previews followed by progressive full quality.
 */
import * as pdfjsLib from "pdfjs-dist";
import { SlideQuality, SlideDataPayload } from "@lowcast/shared";

// WHY: Configure PDF.js worker to enable asynchronous PDF page rendering in browser
pdfjsLib.GlobalWorkerOptions.workerSrc = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${pdfjsLib.version}/pdf.worker.min.mjs`;

export interface SlidePage {
  index: number;
  previewWebP: Uint8Array;
  fullWebP: Uint8Array;
  localWebP?: Uint8Array;
  aspectRatio: number;
}

/**
 * Compresses an HTMLCanvasElement to a WebP Uint8Array.
 * WHY: WebP achieves ~30% higher compression than JPEG, saving critical bandwidth.
 */
export async function canvasToWebP(
  canvas: HTMLCanvasElement,
  quality: number,
): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/webp", quality),
  );
  if (!blob) throw new Error("Failed to encode canvas to WebP");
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
  height: number,
): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  const ctx = c.getContext("2d")!;
  ctx.drawImage(source, 0, 0, width, height);
  return c;
}

/**
 * Fits and centers any source image or canvas onto a standard 1280x720 slide canvas.
 * WHY: Preserves aspect ratio so text is never vertically or horizontally distorted/squashed.
 */
export function fitImageToCanvas(
  source: HTMLImageElement | HTMLCanvasElement,
  targetWidth = 1280,
  targetHeight = 720,
): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = targetWidth;
  c.height = targetHeight;
  const ctx = c.getContext("2d")!;

  // Fill with clean whiteboard background
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, targetWidth, targetHeight);

  const sw = (source as any).naturalWidth || source.width;
  const sh = (source as any).naturalHeight || source.height;
  const scale = Math.min(targetWidth / sw, targetHeight / sh);
  const dw = Math.round(sw * scale);
  const dh = Math.round(sh * scale);
  const dx = Math.round((targetWidth - dw) / 2);
  const dy = Math.round((targetHeight - dh) / 2);

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, dx, dy, dw, dh);
  return c;
}

/**
 * Generates ultra-fast preview and high-definition WebP pairs from a slide canvas.
 * WHY: 640x360 @ 0.28 preview compresses to ~4-6 KB (arrives in <0.8s for instant rendering!);
 * 1280x720 @ 0.65 full quality compresses to ~30-35 KB for crystal-clear vector text.
 */
export async function processCanvasToSlide(
  sourceCanvas: HTMLCanvasElement,
  index: number,
): Promise<SlidePage> {
  // 1. Ultra-crisp local render for teacher (1920x1080, WebP 0.90) — never sent over wire
  const hdCanvas = fitImageToCanvas(sourceCanvas, 1920, 1080);
  const localWebP = await canvasToWebP(hdCanvas, 0.9);

  // 2. High-definition student slide (1920x1080, WebP 0.78) for sharp PDF text & formulas
  const fullWebP = await canvasToWebP(hdCanvas, 0.78);

  // 3. Fast, readable preview thumbnail (960x540, WebP 0.48) so text is legible immediately
  const previewCanvas = renderToResizedCanvas(hdCanvas, 960, 540);
  const previewWebP = await canvasToWebP(previewCanvas, 0.48);

  return {
    index,
    previewWebP,
    fullWebP,
    localWebP,
    aspectRatio: 1920 / 1080,
  };
}

/**
 * Converts an image file (PNG/JPEG) into a SlidePage.
 * WHY: Ingests teacher presentation materials and fits to 16:9 canvas cleanly.
 */
export async function processImageFile(
  file: File,
  index: number,
): Promise<SlidePage> {
  const img = new Image();
  const url = URL.createObjectURL(file);
  await new Promise((res, rej) => {
    img.onload = res;
    img.onerror = rej;
    img.src = url;
  });
  URL.revokeObjectURL(url);

  const fittedCanvas = fitImageToCanvas(img, 1920, 1080);
  return processCanvasToSlide(fittedCanvas, index);
}

/**
 * Converts a PDF file into an array of SlidePages.
 * WHY: Scale 2.0 ensures PDF text rasterizes at retina sharpness before WebP encoding.
 */
export async function processPdfFile(file: File): Promise<SlidePage[]> {
  const buffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buffer }).promise;
  const pages: SlidePage[] = [];

  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    // Scale 2.5 provides crisp retina rasterization for dense lecture PDFs
    const viewport = page.getViewport({ scale: 2.5 });

    const canvas = document.createElement("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext("2d")!;

    await (page.render as any)({ canvasContext: ctx, viewport, canvas })
      .promise;
    const fittedCanvas = fitImageToCanvas(canvas, 1920, 1080);
    pages.push(await processCanvasToSlide(fittedCanvas, i - 1));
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
  chunkSize = 1024,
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
