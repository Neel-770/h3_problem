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

export async function canvasToPng(
  canvas: HTMLCanvasElement,
): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/png"),
  );
  if (!blob) throw new Error("Failed to encode canvas to PNG");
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
  // 1. Lossless PNG render for teacher (never sent over wire) — zero compression blur
  const localCanvas =
    sourceCanvas.width >= 1920
      ? sourceCanvas
      : fitImageToCanvas(sourceCanvas, 1920, 1080);
  const localWebP = await canvasToPng(localCanvas);

  // 2. High-definition student slide (1920x1080, WebP 0.86) for crisp PDF text & formulas
  const hdCanvas =
    sourceCanvas.width === 1920 && sourceCanvas.height === 1080
      ? sourceCanvas
      : fitImageToCanvas(sourceCanvas, 1920, 1080);
  const fullWebP = await canvasToWebP(hdCanvas, 0.86);

  // 3. Readable 720p preview thumbnail (1280x720, WebP 0.55) so text is legible immediately
  const previewCanvas = renderToResizedCanvas(hdCanvas, 1280, 720);
  const previewWebP = await canvasToWebP(previewCanvas, 0.55);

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
 * WHY: Renders PDF vector glyphs at exact 1:1 target pixels on 1920x1080 (zero raster downscale blur).
 */
export async function processPdfFile(
  file: File,
  onProgress?: (current: number, total: number) => void,
): Promise<SlidePage[]> {
  const buffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buffer }).promise;
  const pages: SlidePage[] = [];
  const targetW = 2560;
  const targetH = 1440;

  for (let i = 1; i <= pdf.numPages; i++) {
    onProgress?.(i, pdf.numPages);
    const page = await pdf.getPage(i);
    const unscaled = page.getViewport({ scale: 1.0 });
    const exactScale = Math.min(
      targetW / unscaled.width,
      targetH / unscaled.height,
    );
    const viewport = page.getViewport({ scale: exactScale });

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, targetW, targetH);

    const dx = Math.round((targetW - viewport.width) / 2);
    const dy = Math.round((targetH - viewport.height) / 2);
    ctx.save();
    ctx.translate(dx, dy);
    await (page.render as any)({ canvasContext: ctx, viewport, canvas })
      .promise;
    ctx.restore();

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
