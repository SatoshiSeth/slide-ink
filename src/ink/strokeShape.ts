import { POINT_STRIDE, type InkTool, type Stroke } from "../contracts";
import { clamp, isFiniteNumber } from "../util/numbers";

export const HIGHLIGHTER_ALPHA = 0.34;
export const MIN_OPACITY = 0.05;
export const MAX_OPACITY = 1;

export function isDrawableInkTool(tool: unknown): tool is InkTool {
  return tool === "pen" || tool === "pencil" || tool === "highlighter";
}

export function defaultOpacityForTool(tool: InkTool): number {
  return tool === "highlighter" ? HIGHLIGHTER_ALPHA : MAX_OPACITY;
}

export function clampOpacity(value: number): number {
  return Number.isFinite(value) ? clamp(value, MIN_OPACITY, MAX_OPACITY) : MAX_OPACITY;
}

export function resolveStyleOpacity(tool: InkTool, opacity: number | undefined): number {
  return isFiniteNumber(opacity) ? clamp(opacity, MIN_OPACITY, MAX_OPACITY) : defaultOpacityForTool(tool);
}

export function resolveStrokeOpacity(stroke: Pick<Stroke, "tool" | "opacity">): number {
  return resolveStyleOpacity(stroke.tool, stroke.opacity);
}

export interface StrokeBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface CachedStrokeShape {
  shaped: Float32Array;
  pencilShaped?: Float32Array;
  bounds: StrokeBounds;
}

const MIN_RADIUS = 0.25;
const RADIUS_ALPHA = 0.4;
const SPEED_ALPHA = 0.28;
const DARKNESS_ALPHA = 0.45;
const CORNER_COS_SHARP = 0.1;
const CORNER_COS_SMOOTH = 0.5;
const SUBDIVIDE_ERR_LIMIT = 0.06;
const MAX_SUBDIVISIONS = 12;
const DOT_VERTICES = 24;
const ARC_STEP_RAD = Math.PI / 10;

const shapeCache = new WeakMap<Stroke, CachedStrokeShape>();

export function unionBounds(a: StrokeBounds | null, b: StrokeBounds | null): StrokeBounds | null {
  if (!a) return b;
  if (!b) return a;
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY),
  };
}

export function computePointRadius(
  pressure: number, width: number, usePressure: boolean, isHighlighter: boolean, isPencil = false
): number {
  const w = Number.isFinite(width) && width > 0 ? width : 1;
  if (isHighlighter || !usePressure) return Math.max(MIN_RADIUS, w * 0.5);
  const p = Number.isFinite(pressure) ? Math.max(0, Math.min(1, pressure)) : 0.5;
  return Math.max(MIN_RADIUS, w * (isPencil ? 0.43 + 0.14 * p : 0.2 + 0.6 * p));
}

export function computePencilDarkness(pressure: number, speed: number): number {
  const p = Number.isFinite(pressure) ? Math.max(0, Math.min(1, pressure)) : 0.5;
  const pDark = 0.22 + 0.78 * Math.pow(p, 0.65);
  const s = Number.isFinite(speed) && speed >= 0 ? speed : 0.25;
  const speedFactor = Math.max(0.84, Math.min(1.06, 1.05 - 0.16 * Math.min(1.3, s)));
  return Math.max(0.18, Math.min(1, pDark * speedFactor));
}

function cornerWeight(v1x: number, v1y: number, v2x: number, v2y: number): number {
  const l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
  if (l1 <= 1e-6 || l2 <= 1e-6) return 0;
  const c = (v1x * v2x + v1y * v2y) / (l1 * l2);
  if (c <= CORNER_COS_SHARP) return 0;
  if (c >= CORNER_COS_SMOOTH) return 1;
  return (c - CORNER_COS_SHARP) / (CORNER_COS_SMOOTH - CORNER_COS_SHARP);
}

export function smoothControls(
  points: ArrayLike<number>, pointCount: number, width: number,
  usePressure: boolean, isHighlighter: boolean, isPencil = false
): Float32Array {
  if (pointCount <= 0) return new Float32Array(0);
  const out = new Float32Array(pointCount * 3);
  let r = computePointRadius(points[2] ?? 0.5, width, usePressure, isHighlighter, isPencil);
  for (let i = 0; i < pointCount; i++) {
    const b = i * POINT_STRIDE;
    const bx = points[b] ?? 0, by = points[b + 1] ?? 0;
    const targetR = computePointRadius(points[b + 2] ?? 0.5, width, usePressure, isHighlighter, isPencil);
    r = i === 0 ? targetR : r + (targetR - r) * RADIUS_ALPHA;
    let sx = bx, sy = by;
    if (i > 0 && i < pointCount - 1) {
      const ax = points[b - POINT_STRIDE] ?? bx, ay = points[b - POINT_STRIDE + 1] ?? by;
      const cx = points[b + POINT_STRIDE] ?? bx, cy = points[b + POINT_STRIDE + 1] ?? by;
      const w = cornerWeight(bx - ax, by - ay, cx - bx, cy - by);
      if (w > 0) {
        sx = bx + w * ((ax + cx) * 0.5 - bx) * 0.5;
        sy = by + w * ((ay + cy) * 0.5 - by) * 0.5;
      }
    }
    out[i * 3] = sx;
    out[i * 3 + 1] = sy;
    out[i * 3 + 2] = r;
  }
  return out;
}

function subdivideControls(
  ctrl: Float32Array, pointCount: number, darkness: Float32Array | null
): Float32Array {
  if (pointCount <= 2) {
    if (!darkness) return ctrl;
    const short = new Float32Array(pointCount * 4);
    for (let i = 0; i < pointCount; i++) {
      short[i * 4] = ctrl[i * 3]!;
      short[i * 4 + 1] = ctrl[i * 3 + 1]!;
      short[i * 4 + 2] = ctrl[i * 3 + 2]!;
      short[i * 4 + 3] = darkness[i]!;
    }
    return short;
  }

  const tanX = new Float32Array(pointCount);
  const tanY = new Float32Array(pointCount);
  const smoothW = new Float32Array(pointCount);
  for (let i = 1; i < pointCount - 1; i++) {
    const d1x = ctrl[i * 3]! - ctrl[(i - 1) * 3]!, d1y = ctrl[i * 3 + 1]! - ctrl[(i - 1) * 3 + 1]!;
    const d2x = ctrl[(i + 1) * 3]! - ctrl[i * 3]!, d2y = ctrl[(i + 1) * 3 + 1]! - ctrl[i * 3 + 1]!;
    const w = cornerWeight(d1x, d1y, d2x, d2y);
    if (w <= 0) continue;
    const l1 = Math.hypot(d1x, d1y), l2 = Math.hypot(d2x, d2y);
    const tx = d1x / l1 + d2x / l2, ty = d1y / l1 + d2y / l2, tl = Math.hypot(tx, ty);
    if (tl <= 1e-6) continue;
    tanX[i] = tx / tl;
    tanY[i] = ty / tl;
    smoothW[i] = w;
  }
  const reflectEnd = (endIdx: number, neighborIdx: number, dirSign: number): void => {
    const nw = smoothW[neighborIdx]!;
    if (nw <= 0) return;
    const dx = (ctrl[neighborIdx * 3]! - ctrl[endIdx * 3]!) * dirSign;
    const dy = (ctrl[neighborIdx * 3 + 1]! - ctrl[endIdx * 3 + 1]!) * dirSign;
    const len = Math.hypot(dx, dy);
    if (len <= 1e-6) return;
    const ux = dx / len, uy = dy / len;
    const dot = tanX[neighborIdx]! * ux + tanY[neighborIdx]! * uy;
    tanX[endIdx] = 2 * dot * ux - tanX[neighborIdx]!;
    tanY[endIdx] = 2 * dot * uy - tanY[neighborIdx]!;
    smoothW[endIdx] = nw;
  };
  reflectEnd(0, 1, 1);
  reflectEnd(pointCount - 1, pointCount - 2, -1);

  const out: number[] = [ctrl[0]!, ctrl[1]!, ctrl[2]!];
  if (darkness) out.push(darkness[0]!);
  for (let i = 0; i < pointCount - 1; i++) {
    const x0 = ctrl[i * 3]!, y0 = ctrl[i * 3 + 1]!, r0 = ctrl[i * 3 + 2]!;
    const x1 = ctrl[(i + 1) * 3]!, y1 = ctrl[(i + 1) * 3 + 1]!, r1 = ctrl[(i + 1) * 3 + 2]!;
    const dx = x1 - x0, dy = y1 - y0, segLen = Math.hypot(dx, dy);
    const d0 = darkness ? darkness[i]! : 0, d1 = darkness ? darkness[i + 1]! : 0;
    if (segLen <= 1e-4) {
      out.push(x1, y1, r1);
      if (darkness) out.push(d1);
      continue;
    }
    const c1x = x0 + (dx + (tanX[i]! * segLen - dx) * smoothW[i]!) / 3;
    const c1y = y0 + (dy + (tanY[i]! * segLen - dy) * smoothW[i]!) / 3;
    const c2x = x1 - (dx + (tanX[i + 1]! * segLen - dx) * smoothW[i + 1]!) / 3;
    const c2y = y1 - (dy + (tanY[i + 1]! * segLen - dy) * smoothW[i + 1]!) / 3;
    const maxErr = 0.75 * Math.max(
      Math.hypot(c1x - (2 * x0 + x1) / 3, c1y - (2 * y0 + y1) / 3),
      Math.hypot(c2x - (x0 + 2 * x1) / 3, c2y - (y0 + 2 * y1) / 3)
    );
    const steps =
      maxErr <= SUBDIVIDE_ERR_LIMIT
        ? 1
        : Math.min(MAX_SUBDIVISIONS, Math.ceil(Math.sqrt(maxErr / SUBDIVIDE_ERR_LIMIT)));
    for (let s = 1; s < steps; s++) {
      const t = s / steps, u = 1 - t;
      out.push(
        u * u * u * x0 + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * x1,
        u * u * u * y0 + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * y1,
        r0 + (r1 - r0) * t
      );
      if (darkness) out.push(d0 + (d1 - d0) * t);
    }
    out.push(x1, y1, r1);
    if (darkness) out.push(d1);
  }
  return Float32Array.from(out);
}

export function shapePoints(
  points: ArrayLike<number>, pointCount: number, width: number, usePressure: boolean, isHighlighter: boolean
): Float32Array {
  return subdivideControls(
    smoothControls(points, pointCount, width, usePressure, isHighlighter),
    pointCount,
    null
  );
}

export function shapePencilPoints(
  points: ArrayLike<number>, pointCount: number, width: number, usePressure: boolean
): Float32Array {
  if (pointCount <= 0) return new Float32Array(0);
  const ctrl = smoothControls(points, pointCount, width, usePressure, false, true);
  const darks = new Float32Array(pointCount);
  let speed = 0.25;
  let dark = computePencilDarkness(points[2] ?? 0.5, speed);
  darks[0] = dark;
  for (let i = 1; i < pointCount; i++) {
    const b = i * POINT_STRIDE, prev = b - POINT_STRIDE;
    const dx = (points[b] ?? 0) - (points[prev] ?? 0);
    const dy = (points[b + 1] ?? 0) - (points[prev + 1] ?? 0);
    const dt = Math.max(1, (points[b + 3] ?? 0) - (points[prev + 3] ?? 0));
    const instSpeed = Math.hypot(dx, dy) / dt;
    speed = i === 1 ? instSpeed : speed + (instSpeed - speed) * SPEED_ALPHA;
    dark = dark + (computePencilDarkness(points[b + 2] ?? 0.5, speed) - dark) * DARKNESS_ALPHA;
    darks[i] = dark;
  }
  return subdivideControls(ctrl, pointCount, darks);
}

function dropDarkness(pencilShaped: Float32Array): Float32Array {
  const count = Math.floor(pencilShaped.length / 4);
  const out = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    out[i * 3] = pencilShaped[i * 4]!;
    out[i * 3 + 1] = pencilShaped[i * 4 + 1]!;
    out[i * 3 + 2] = pencilShaped[i * 4 + 2]!;
  }
  return out;
}

export function computeShapedBounds(shaped: Float32Array, pad = 1, stride = 3): StrokeBounds {
  const n = Math.floor(shaped.length / stride);
  if (n <= 0) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = shaped[i * stride]!, y = shaped[i * stride + 1]!, r = shaped[i * stride + 2]! + pad;
    if (x - r < minX) minX = x - r;
    if (x + r > maxX) maxX = x + r;
    if (y - r < minY) minY = y - r;
    if (y + r > maxY) maxY = y + r;
  }
  return { minX, minY, maxX, maxY };
}

export function getCachedStrokeShape(stroke: Stroke): CachedStrokeShape {
  let cached = shapeCache.get(stroke);
  if (cached) return cached;
  const ptCount = Math.floor(stroke.points.length / POINT_STRIDE);
  const pencilShaped =
    stroke.tool === "pencil"
      ? shapePencilPoints(stroke.points, ptCount, stroke.width, stroke.pressure)
      : undefined;
  const shaped = pencilShaped
    ? dropDarkness(pencilShaped)
    : shapePoints(stroke.points, ptCount, stroke.width, stroke.pressure, stroke.tool === "highlighter");
  cached = { shaped, pencilShaped, bounds: computeShapedBounds(shaped, 1) };
  shapeCache.set(stroke, cached);
  return cached;
}

export function computeAveragePencilDarkness(stroke: Stroke): number {
  const pencilShaped = getCachedStrokeShape(stroke).pencilShaped;
  if (!pencilShaped || pencilShaped.length < 4) return 0.72;
  const count = Math.floor(pencilShaped.length / 4);
  let sum = 0;
  for (let i = 0; i < count; i++) sum += pencilShaped[i * 4 + 3]!;
  return sum / count;
}

export function averagePencilCoverage(stroke: Stroke): number {
  return clamp(0.16 + 0.72 * computeAveragePencilDarkness(stroke), 0.2, 0.95);
}

export function computeStrokeBounds(stroke: Stroke): StrokeBounds {
  return getCachedStrokeShape(stroke).bounds;
}

function pushDecreasingArc(
  out: number[][], cx: number, cy: number, r: number,
  startAng: number, endAng: number, includeEnd: boolean
): void {
  const span = startAng - endAng;
  if (span <= 1e-5) {
    if (includeEnd) out.push([cx + Math.cos(endAng) * r, cy + Math.sin(endAng) * r]);
    return;
  }
  const steps = Math.max(1, Math.ceil(span / ARC_STEP_RAD));
  const last = includeEnd ? steps : steps - 1;
  for (let s = 1; s <= last; s++) {
    const a = startAng - (span * s) / steps;
    out.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
  }
}

function pushJoinPoint(
  out: number[][], cx: number, cy: number, r: number, aIn: number, aOut: number, shortestSeg: number
): void {
  let dAng = aOut - aIn;
  while (dAng < -Math.PI) dAng += Math.PI * 2;
  while (dAng >= Math.PI - 1e-6) dAng -= Math.PI * 2;
  if (dAng < -1e-3) {
    pushDecreasingArc(out, cx, cy, r, aIn, aIn + dAng, true);
    return;
  }
  if (r * dAng > shortestSeg * 0.5) out.push([cx, cy]);
  out.push([cx + Math.cos(aOut) * r, cy + Math.sin(aOut) * r]);
}

export function strokeOutline(stroke: Stroke): number[][] {
  if (!isDrawableInkTool(stroke.tool)) return [];
  const shaped = getCachedStrokeShape(stroke).shaped;
  const rawCount = Math.floor(shaped.length / 3);
  if (rawCount <= 0) return [];

  const kept: [number, number, number][] = [];
  for (let i = 0; i < rawCount; i++) {
    const x = shaped[i * 3]!, y = shaped[i * 3 + 1]!, r = shaped[i * 3 + 2]!;
    let skip = false;
    while (kept.length > 0) {
      const top = kept[kept.length - 1]!;
      const dist = Math.hypot(x - top[0], y - top[1]);
      if (top[2] >= r + dist - 1e-4) {
        skip = true;
        break;
      }
      if (r >= top[2] + dist - 1e-4) kept.pop();
      else break;
    }
    if (!skip) kept.push([x, y, r]);
  }

  const m = kept.length;
  if (m === 0) return [];
  if (m === 1) {
    const [cx, cy, r] = kept[0]!;
    return Array.from({ length: DOT_VERTICES }, (_, i) => {
      const a = -(Math.PI * 2 * i) / DOT_VERTICES;
      return [cx + Math.cos(a) * r, cy + Math.sin(a) * r];
    });
  }

  const segCount = m - 1;
  const t0 = new Float64Array(segCount);
  const leftAng = new Float64Array(segCount);
  const rightAng = new Float64Array(segCount);
  const segLen = new Float64Array(segCount);
  for (let k = 0; k < segCount; k++) {
    const dx = kept[k + 1]![0] - kept[k]![0], dy = kept[k + 1]![1] - kept[k]![1];
    segLen[k] = Math.hypot(dx, dy);
    const tk = Math.acos(Math.max(-1, Math.min(1, (kept[k]![2] - kept[k + 1]![2]) / segLen[k]!)));
    const ang = Math.atan2(dy, dx);
    t0[k] = tk;
    leftAng[k] = ang + tk;
    rightAng[k] = ang - tk;
  }

  const out: number[][] = [];
  const ptAt = (idx: number, ang: number): number[] => [
    kept[idx]![0] + Math.cos(ang) * kept[idx]![2],
    kept[idx]![1] + Math.sin(ang) * kept[idx]![2],
  ];

  out.push(ptAt(0, leftAng[0]!), ptAt(1, leftAng[0]!));
  for (let i = 1; i < segCount; i++) {
    const k = kept[i]!;
    pushJoinPoint(out, k[0], k[1], k[2], leftAng[i - 1]!, leftAng[i]!, Math.min(segLen[i - 1]!, segLen[i]!));
    out.push(ptAt(i + 1, leftAng[i]!));
  }
  const last = kept[m - 1]!;
  pushDecreasingArc(
    out, last[0], last[1], last[2],
    leftAng[segCount - 1]!, leftAng[segCount - 1]! - 2 * t0[segCount - 1]!, true
  );
  out.push(ptAt(m - 2, rightAng[segCount - 1]!));
  for (let i = segCount - 1; i >= 1; i--) {
    const k = kept[i]!;
    const minSeg = Math.min(segLen[i - 1]!, segLen[i]!);
    pushJoinPoint(out, k[0], k[1], k[2], rightAng[i]!, rightAng[i - 1]!, minSeg);
    out.push(ptAt(i - 1, rightAng[i - 1]!));
  }
  const first = kept[0]!;
  pushDecreasingArc(
    out, first[0], first[1], first[2],
    rightAng[0]!, rightAng[0]! - (Math.PI * 2 - 2 * t0[0]!), false
  );
  return out;
}
