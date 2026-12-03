/**
 * In-browser slide image processor and WebP compressor for LowCast.
 * Converts uploaded PNG/JPEG/PDF pages to dual-resolution WebP binaries
 * to enable instant low-quality previews followed by progressive full quality.
 */
import * as pdfjsLib from "pdfjs-dist";
import { SlideQuality, SlideDataPayload } from "@lowcast/shared";

// WHY: Self-hosted PDF.js worker eliminates external CDN/CORS failures on localhost and Vercel
pdfjsLib.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";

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
  // Exact 1:1 2560x1440 QHD canvas for razor-sharp PDF text & formulas
  const qhdCanvas =
    sourceCanvas.width === 2560 && sourceCanvas.height === 1440
      ? sourceCanvas
      : fitImageToCanvas(sourceCanvas, 2560, 1440);

  // 1. Lossless PNG render for teacher (never sent over wire) — native 1440p clarity
  const localWebP = await canvasToPng(qhdCanvas);

  // 2. Crisp-fast adaptive student full-res targeting <= 38 KB (~5s max at 58 kbps):
  //    Try 1440p @ 0.80 -> 1080p @ 0.74 -> 900p @ 0.64 for heavy photo PDFs
  let fullWebP = await canvasToWebP(qhdCanvas, 0.8);
  const fhdCanvas = fitImageToCanvas(qhdCanvas, 1920, 1080);
  if (fullWebP.byteLength > 38_000) {
    fullWebP = await canvasToWebP(fhdCanvas, 0.74);
  }
  if (fullWebP.byteLength > 45_000) {
    const midCanvas = fitImageToCanvas(fhdCanvas, 1600, 900);
    fullWebP = await canvasToWebP(midCanvas, 0.64);
  }

  // 3. Sharp 1080p fast preview (1920x1080 @ 0.34 WebP, ~8-11 KB) so text edges stay crisp on preview
  const previewWebP = await canvasToWebP(fhdCanvas, 0.34);

  return {
    index,
    previewWebP,
    fullWebP,
    localWebP,
    aspectRatio: 2560 / 1440,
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
  try {
    await new Promise((res, rej) => {
      img.onload = res;
      img.onerror = rej;
      img.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }

  const fittedCanvas = fitImageToCanvas(img, 2560, 1440);
  return processCanvasToSlide(fittedCanvas, index);
}

/**
 * Converts a PDF file into an array of SlidePages.
 * WHY: Renders PDF.js onto an exact viewport-sized canvas (avoiding pdf.js transform overrides),
 * then places it 1:1 centered onto 1920x1080 without any resampling blur.
 */
export async function processPdfFile(
  file: File,
  onProgress?: (current: number, total: number) => void,
  startIndex = 0,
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

    // Render PDF page into its own exact viewport canvas so PDF.js setTransform never shifts/clips
    const pageCanvas = document.createElement("canvas");
    pageCanvas.width = Math.max(1, Math.round(viewport.width));
    pageCanvas.height = Math.max(1, Math.round(viewport.height));
    const pageCtx = pageCanvas.getContext("2d")!;
    pageCtx.fillStyle = "#ffffff";
    pageCtx.fillRect(0, 0, pageCanvas.width, pageCanvas.height);

    await (page.render as any)({
      canvas: pageCanvas,
      viewport,
    }).promise;

    // Composite 1:1 centered onto 1920x1080 without scaling
    const stageCanvas = document.createElement("canvas");
    stageCanvas.width = targetW;
    stageCanvas.height = targetH;
    const stageCtx = stageCanvas.getContext("2d")!;
    stageCtx.fillStyle = "#ffffff";
    stageCtx.fillRect(0, 0, targetW, targetH);

    const dx = Math.round((targetW - pageCanvas.width) / 2);
    const dy = Math.round((targetH - pageCanvas.height) / 2);
    stageCtx.drawImage(pageCanvas, dx, dy);

    pages.push(await processCanvasToSlide(stageCanvas, startIndex + i - 1));
    // Yield to browser event loop between PDF pages so UI stays responsive
    await new Promise((r) => setTimeout(r, 0));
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
