/**
 * Ramer-Douglas-Peucker (RDP) trajectory simplification.
 * Reduces raw stylus/mouse point density while preserving perceptual fidelity
 * to fit high-frequency drawing into the 64 kbps bandwidth budget.
 */
import { NormalizedPoint } from './types.js';

/**
 * Computes perpendicular distance from point p to line segment (p1 -> p2).
 * WHY: Measures geometric deviation so points that don't add visual curve
 * detail can be safely eliminated without altering the handwriting shape.
 */
export function perpendicularDistance(
  p: NormalizedPoint,
  p1: NormalizedPoint,
  p2: NormalizedPoint
): number {
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;

  // WHY: Guard against division by zero when pen stays in place
  const lineLengthSq = dx * dx + dy * dy;
  if (lineLengthSq === 0) {
    const distSq = (p.x - p1.x) ** 2 + (p.y - p1.y) ** 2;
    return Math.sqrt(distSq);
  }

  // Standard point-to-line perpendicular distance formula
  const numerator = Math.abs(dy * p.x - dx * p.y + p2.x * p1.y - p2.y * p1.x);
  return numerator / Math.sqrt(lineLengthSq);
}

/**
 * Simplifies an array of points using the Ramer-Douglas-Peucker algorithm.
 * WHY: Raw pointer events arrive at 60-120Hz producing ~3-5KB/sec of data.
 * RDP reduces point count by 60-80% while keeping corners sharp and curves smooth.
 */
export function simplifyRDP(points: NormalizedPoint[], epsilon: number): NormalizedPoint[] {
  // WHY: Trajectories with 2 or fewer points cannot be simplified further
  if (points.length <= 2) {
    return [...points];
  }

  const pFirst = points[0];
  const pLast = points[points.length - 1];

  let maxDistance = 0;
  let index = 0;

  // Find the point furthest from the straight line between first and last point
  for (let i = 1; i < points.length - 1; i++) {
    const d = perpendicularDistance(points[i], pFirst, pLast);
    if (d > maxDistance) {
      maxDistance = d;
      index = i;
    }
  }

  // WHY: If max deviation exceeds epsilon, keep the point and recursively split
  // otherwise, the line segment is a good enough approximation of all intermediate points
  if (maxDistance > epsilon) {
    const leftSegment = simplifyRDP(points.slice(0, index + 1), epsilon);
    const rightSegment = simplifyRDP(points.slice(index), epsilon);
    return leftSegment.slice(0, -1).concat(rightSegment);
  }

  return [pFirst, pLast];
}
