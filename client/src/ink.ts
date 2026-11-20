/**
 * Vector ink capture, coordinate normalization, and canvas rendering engine.
 * Renders vector strokes smoothly and scales seamlessly across device resolutions.
 */
import { NormalizedPoint, ToolType, simplifyRDP } from '@lowcast/shared';

export interface ActiveStroke {
  id: number;
  color: string;
  width: number;
  tool: ToolType;
  points: NormalizedPoint[];
}

/**
 * Normalizes raw canvas client coordinates into a 0..65535 integer grid.
 * WHY: Resolution independence ensures handwriting aligns with slides on any student screen.
 */
export function normalizePoint(canvas: HTMLCanvasElement, clientX: number, clientY: number): NormalizedPoint {
  const rect = canvas.getBoundingClientRect();
  const scaleX = 65535 / rect.width;
  const scaleY = 65535 / rect.height;

  const nx = Math.min(65535, Math.max(0, Math.round((clientX - rect.left) * scaleX)));
  const ny = Math.min(65535, Math.max(0, Math.round((clientY - rect.top) * scaleY)));
  return { x: nx, y: ny };
}

/**
 * Converts a normalized 0..65535 point to canvas pixel coordinates.
 * WHY: Reconstructs the exact vector position scaled to the student's canvas dimensions.
 */
export function denormalizePoint(canvas: HTMLCanvasElement, pt: NormalizedPoint): { x: number; y: number } {
  return {
    x: (pt.x / 65535) * canvas.width,
    y: (pt.y / 65535) * canvas.height,
  };
}

/**
 * Converts RGB channels and tool type into a CSS color string.
 * WHY: Highlighters need alpha transparency, whereas pens need full opacity.
 */
export function formatStrokeColor(r: number, g: number, b: number, tool: ToolType): string {
  if (tool === ToolType.HIGHLIGHTER) {
    return `rgba(${r}, ${g}, ${b}, 0.35)`;
  }
  return `rgb(${r}, ${g}, ${b})`;
}

/**
 * Draws a single line segment between two normalized points on a canvas.
 * WHY: Incremental rendering during live drawing prevents redrawing the entire canvas.
 */
export function drawSegment(
  ctx: CanvasRenderingContext2D,
  p1: NormalizedPoint,
  p2: NormalizedPoint,
  stroke: ActiveStroke
): void {
  ctx.save();
  if (stroke.tool === ToolType.ERASER) {
    ctx.globalCompositeOperation = 'destination-out';
    ctx.lineWidth = stroke.width * 2.5;
  } else {
    ctx.globalCompositeOperation = stroke.tool === ToolType.HIGHLIGHTER ? 'multiply' : 'source-over';
    ctx.strokeStyle = stroke.color;
    ctx.lineWidth = stroke.width;
  }

  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const s1 = denormalizePoint(ctx.canvas, p1);
  const s2 = denormalizePoint(ctx.canvas, p2);

  ctx.beginPath();
  ctx.moveTo(s1.x, s1.y);
  ctx.lineTo(s2.x, s2.y);
  ctx.stroke();
  ctx.restore();
}

/**
 * Redraws a complete stroke from start to finish.
 * WHY: Used when repainting after slide flips or rendering late-join snapshots.
 */
export function renderFullStroke(ctx: CanvasRenderingContext2D, stroke: ActiveStroke): void {
  if (stroke.points.length < 2) return;
  for (let i = 0; i < stroke.points.length - 1; i++) {
    drawSegment(ctx, stroke.points[i], stroke.points[i + 1], stroke);
  }
}

/**
 * Simplifies accumulated raw pointer events using RDP before batch dispatch.
 * WHY: Strips redundant points from rapid stylus movements before delta encoding.
 */
export function processRawPoints(rawPoints: NormalizedPoint[], tolerance: number): NormalizedPoint[] {
  if (rawPoints.length <= 2) return rawPoints;
  return simplifyRDP(rawPoints, tolerance);
}
