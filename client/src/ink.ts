/**
 * Vector ink capture, coordinate normalization, and canvas rendering engine.
 * Renders vector strokes smoothly and scales seamlessly across device resolutions.
 */
import { NormalizedPoint, ToolType, simplifyRDP } from "@lowcast/shared";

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
export function normalizePoint(
  canvas: HTMLCanvasElement,
  clientX: number,
  clientY: number,
): NormalizedPoint {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return { x: 0, y: 0 };
  }
  const scaleX = 65535 / rect.width;
  const scaleY = 65535 / rect.height;

  const nx = Math.min(
    65535,
    Math.max(0, Math.round((clientX - rect.left) * scaleX)),
  );
  const ny = Math.min(
    65535,
    Math.max(0, Math.round((clientY - rect.top) * scaleY)),
  );
  return { x: nx, y: ny };
}

/**
 * Converts a normalized 0..65535 point to canvas pixel coordinates.
 * WHY: Reconstructs the exact vector position scaled to the student's canvas dimensions.
 */
export function denormalizePoint(
  canvas: HTMLCanvasElement,
  pt: NormalizedPoint,
): { x: number; y: number } {
  return {
    x: (pt.x / 65535) * canvas.width,
    y: (pt.y / 65535) * canvas.height,
  };
}

/**
 * Converts RGB channels and tool type into a CSS color string.
 * WHY: Highlighters need alpha transparency, whereas pens need full opacity.
 */
export function formatStrokeColor(
  r: number,
  g: number,
  b: number,
  tool: ToolType,
): string {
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
  stroke: ActiveStroke,
): void {
  ctx.save();
  if (stroke.tool === ToolType.ERASER) {
    ctx.globalCompositeOperation = "destination-out";
    ctx.lineWidth = stroke.width * 2.5;
  } else {
    ctx.globalCompositeOperation =
      stroke.tool === ToolType.HIGHLIGHTER ? "multiply" : "source-over";
    ctx.strokeStyle = stroke.color;
    ctx.lineWidth = stroke.width;
  }

  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const s1 = denormalizePoint(ctx.canvas, p1);
  const s2 = denormalizePoint(ctx.canvas, p2);

  ctx.beginPath();
  ctx.moveTo(s1.x, s1.y);
  ctx.lineTo(s2.x, s2.y);
  ctx.stroke();
  ctx.restore();
}

/**
 * Draws a smooth quadratic Bezier segment through the midpoint of (p1, p2) using p1 as control point.
 */
export function drawSmoothSegment(
  ctx: CanvasRenderingContext2D,
  p0: NormalizedPoint,
  p1: NormalizedPoint,
  p2: NormalizedPoint,
  stroke: ActiveStroke,
): void {
  ctx.save();
  if (stroke.tool === ToolType.ERASER) {
    ctx.globalCompositeOperation = "destination-out";
    ctx.lineWidth = stroke.width * 2.5;
  } else {
    ctx.globalCompositeOperation =
      stroke.tool === ToolType.HIGHLIGHTER ? "multiply" : "source-over";
    ctx.strokeStyle = stroke.color;
    ctx.lineWidth = stroke.width;
  }

  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const s0 = denormalizePoint(ctx.canvas, p0);
  const s1 = denormalizePoint(ctx.canvas, p1);
  const s2 = denormalizePoint(ctx.canvas, p2);

  const mid1X = (s0.x + s1.x) / 2;
  const mid1Y = (s0.y + s1.y) / 2;
  const mid2X = (s1.x + s2.x) / 2;
  const mid2Y = (s1.y + s2.y) / 2;

  ctx.beginPath();
  ctx.moveTo(mid1X, mid1Y);
  ctx.quadraticCurveTo(s1.x, s1.y, mid2X, mid2Y);
  ctx.stroke();
  ctx.restore();
}

/**
 * Redraws a complete stroke from start to finish with quadratic Bezier midpoint smoothing.
 * WHY: Restores natural handwriting curves even under aggressive RDP simplification (32 kbps mode).
 */
export function renderFullStroke(
  ctx: CanvasRenderingContext2D,
  stroke: ActiveStroke,
): void {
  if (stroke.points.length < 2) return;
  if (stroke.points.length === 2) {
    drawSegment(ctx, stroke.points[0], stroke.points[1], stroke);
    return;
  }

  ctx.save();
  if (stroke.tool === ToolType.ERASER) {
    ctx.globalCompositeOperation = "destination-out";
    ctx.lineWidth = stroke.width * 2.5;
  } else {
    ctx.globalCompositeOperation =
      stroke.tool === ToolType.HIGHLIGHTER ? "multiply" : "source-over";
    ctx.strokeStyle = stroke.color;
    ctx.lineWidth = stroke.width;
  }
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const pts = stroke.points.map((pt) => denormalizePoint(ctx.canvas, pt));
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length - 1; i++) {
    const midX = (pts[i].x + pts[i + 1].x) / 2;
    const midY = (pts[i].y + pts[i + 1].y) / 2;
    ctx.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY);
  }
  const last = pts[pts.length - 1];
  ctx.lineTo(last.x, last.y);
  ctx.stroke();
  ctx.restore();
}

/**
 * Simplifies accumulated raw pointer events using RDP before batch dispatch.
 * WHY: Strips redundant points from rapid stylus movements before delta encoding.
 */
export function processRawPoints(
  rawPoints: NormalizedPoint[],
  tolerance: number,
): NormalizedPoint[] {
  if (rawPoints.length <= 2) return rawPoints;
  return simplifyRDP(rawPoints, tolerance);
}
