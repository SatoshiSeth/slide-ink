import { POINT_STRIDE } from "../contracts";
import { clamp, finiteOr, round2 } from "../util/numbers";

export interface SnappedLine {
  kind: "line";
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface SnappedCircle {
  kind: "circle";
  cx: number;
  cy: number;
  r: number;
}

export interface SnappedEllipse {
  kind: "ellipse";
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  theta: number;
}

export type RecognizedShape = SnappedLine | SnappedCircle | SnappedEllipse;

const MIN_SHAPE_SCREEN_PX = 40;
const MIN_ELLIPSE_MINOR_PX = 20;
const REST_TRIM_RADIUS_PX = 6;
const AXIS_SNAP_RAD = (7 * Math.PI) / 180;
const AXIS_SNAP_TAN = Math.tan(AXIS_SNAP_RAD);
const NEAR_CIRCLE_RATIO = 0.84;
const RESAMPLE_COUNT = 64;
const SHAPE_RING_STEPS = 72;
const LM_EPS = [1e-3, 1e-3, 1e-3, 1e-3, 1e-4];


function wrapAngle(a: number): number {
  let out = a;
  while (out > Math.PI) out -= Math.PI * 2;
  while (out < -Math.PI) out += Math.PI * 2;
  return out;
}

function wrapHalfPi(a: number): number {
  let out = wrapAngle(a);
  if (out > Math.PI * 0.5) out -= Math.PI;
  if (out < -Math.PI * 0.5) out += Math.PI;
  return out;
}

function snapAxisAngle(theta: number): number {
  if (Math.abs(theta) <= AXIS_SNAP_RAD) return 0;
  if (Math.abs(Math.abs(theta) - Math.PI * 0.5) <= AXIS_SNAP_RAD) return Math.PI * 0.5;
  return theta;
}

function straightenLineEnd(x0: number, y0: number, x1: number, y1: number): [number, number] {
  const dx = x1 - x0, dy = y1 - y0;
  if (Math.abs(dy) <= Math.abs(dx) * AXIS_SNAP_TAN) return [x1, y0];
  if (Math.abs(dx) <= Math.abs(dy) * AXIS_SNAP_TAN) return [x0, y1];
  return [x1, y1];
}

function tryRecognizeLine(
  points: ArrayLike<number>,
  pointCount: number,
  scale: number,
  pathLen: number
): SnappedLine | null {
  if (pointCount < 2) return null;
  const x0 = points[0]!, y0 = points[1]!;
  const lastBase = (pointCount - 1) * POINT_STRIDE;
  const x1 = points[lastBase]!, y1 = points[lastBase + 1]!;
  const dx = x1 - x0, dy = y1 - y0;
  const chord = Math.hypot(dx, dy);
  if (chord * scale < MIN_SHAPE_SCREEN_PX || pathLen > chord * 1.09) return null;

  const invChord = 1 / chord, invChordSq = invChord * invChord;
  let sumSq = 0, maxErr = 0, maxT = 0;

  for (let i = 0; i < pointCount; i++) {
    const b = i * POINT_STRIDE;
    const rx = points[b]! - x0, ry = points[b + 1]! - y0;
    const t = (rx * dx + ry * dy) * invChordSq;
    if (t < -0.05 || t > 1.05) return null;
    if (t > maxT) maxT = t;
    else if (maxT - t > 0.08) return null;
    const perp = Math.abs(rx * dy - ry * dx) * invChord;
    sumSq += perp * perp;
    if (perp > maxErr) maxErr = perp;
  }

  const rmsErr = Math.sqrt(sumSq / pointCount);
  if (rmsErr / chord > 0.04 || rmsErr * scale > 7.5) return null;
  if (maxErr / chord > 0.09 || maxErr * scale > 15) return null;

  const [sx1, sy1] = straightenLineEnd(x0, y0, x1, y1);
  return { kind: "line", x0: round2(x0), y0: round2(y0), x1: round2(sx1), y1: round2(sy1) };
}

function resamplePolyline(
  points: ArrayLike<number>,
  pointCount: number,
  targetCount: number
): { xs: Float64Array; ys: Float64Array; totalLen: number } {
  const cum = new Float64Array(pointCount);
  let total = 0;
  for (let i = 1; i < pointCount; i++) {
    const a = (i - 1) * POINT_STRIDE, b = i * POINT_STRIDE;
    total += Math.hypot(points[b]! - points[a]!, points[b + 1]! - points[a + 1]!);
    cum[i] = total;
  }
  const xs = new Float64Array(targetCount);
  const ys = new Float64Array(targetCount);
  if (total <= 1e-6) return { xs, ys, totalLen: 0 };

  let seg = 0;
  for (let k = 0; k < targetCount; k++) {
    const d = (k / (targetCount - 1)) * total;
    while (seg < pointCount - 2 && cum[seg + 1]! < d) seg++;
    const segStart = cum[seg]!, segLen = cum[seg + 1]! - segStart;
    const t = segLen > 1e-9 ? clamp((d - segStart) / segLen, 0, 1) : 0;
    const a = seg * POINT_STRIDE, b = (seg + 1) * POINT_STRIDE;
    xs[k] = points[a]! + (points[b]! - points[a]!) * t;
    ys[k] = points[a + 1]! + (points[b + 1]! - points[a + 1]!) * t;
  }
  return { xs, ys, totalLen: total };
}

interface AngularSweep {
  totalAngle: number;
  reverseAngle: number;
  twoPiIndex: number;
}

function analyzeAngularSweep(xs: Float64Array, ys: Float64Array, cx: number, cy: number): AngularSweep {
  const n = xs.length;
  let totalAngle = 0, posAngle = 0, negAngle = 0;
  let prevAng = Math.atan2(ys[0]! - cy, xs[0]! - cx);
  let twoPiIndex = n;

  for (let i = 1; i < n; i++) {
    const ang = Math.atan2(ys[i]! - cy, xs[i]! - cx);
    const delta = wrapAngle(ang - prevAng);
    prevAng = ang;
    totalAngle += delta;
    if (delta > 0) posAngle += delta;
    else negAngle -= delta;
    if (twoPiIndex === n && Math.abs(totalAngle) >= Math.PI * 2) twoPiIndex = i + 1;
  }
  return { totalAngle, reverseAngle: totalAngle >= 0 ? negAngle : posAngle, twoPiIndex };
}

function isValidSweep(sweep: AngularSweep, maxReverse: number): boolean {
  const abs = Math.abs(sweep.totalAngle);
  return abs >= Math.PI * 1.6 && abs <= Math.PI * 2.65 && sweep.reverseAngle <= maxReverse;
}

function sampsonEllipseDist(
  px: number, py: number, cx: number, cy: number, rx: number, ry: number, theta: number
): number {
  const c = Math.cos(theta), s = Math.sin(theta);
  const dx = px - cx, dy = py - cy;
  const irx = 1 / Math.max(0.5, rx), iry = 1 / Math.max(0.5, ry);
  const ur = (c * dx + s * dy) * irx;
  const vr = (-s * dx + c * dy) * iry;
  const gLen = Math.hypot(2 * ur * irx, 2 * vr * iry);
  return gLen > 1e-6 ? (ur * ur + vr * vr - 1) / gLen : 0;
}

function solve5x5(a: Float64Array, b: Float64Array): Float64Array | null {
  const n = 5;
  const m = new Float64Array(a);
  const rhs = new Float64Array(b);
  for (let col = 0; col < n; col++) {
    let pivot = col, maxAbs = Math.abs(m[col * n + col]!);
    for (let row = col + 1; row < n; row++) {
      const v = Math.abs(m[row * n + col]!);
      if (v > maxAbs) {
        maxAbs = v;
        pivot = row;
      }
    }
    if (maxAbs < 1e-12) return null;
    if (pivot !== col) {
      for (let k = col; k < n; k++) {
        const tmp = m[col * n + k]!;
        m[col * n + k] = m[pivot * n + k]!;
        m[pivot * n + k] = tmp;
      }
      const tr = rhs[col]!;
      rhs[col] = rhs[pivot]!;
      rhs[pivot] = tr;
    }
    const diag = m[col * n + col]!;
    for (let row = col + 1; row < n; row++) {
      const factor = m[row * n + col]! / diag;
      for (let k = col; k < n; k++) m[row * n + k] = m[row * n + k]! - factor * m[col * n + k]!;
      rhs[row] = rhs[row]! - factor * rhs[col]!;
    }
  }
  const x = new Float64Array(n);
  for (let row = n - 1; row >= 0; row--) {
    let sum = rhs[row]!;
    for (let k = row + 1; k < n; k++) sum -= m[row * n + k]! * x[k]!;
    x[row] = sum / m[row * n + row]!;
  }
  return x;
}

function fitEllipseGeometric(
  xs: Float64Array,
  ys: Float64Array,
  count: number
): { cx: number; cy: number; rx: number; ry: number; theta: number } | null {
  let mx = 0, my = 0;
  for (let i = 0; i < count; i++) {
    mx += xs[i]!;
    my += ys[i]!;
  }
  mx /= count;
  my /= count;

  let sxx = 0, sxy = 0, syy = 0;
  for (let i = 0; i < count; i++) {
    const dx = xs[i]! - mx, dy = ys[i]! - my;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  sxx /= count;
  sxy /= count;
  syy /= count;

  const trace = sxx + syy, disc = Math.hypot(sxx - syy, 2 * sxy);
  const p = new Float64Array([
    mx, my,
    Math.sqrt(2 * Math.max(1, (trace + disc) * 0.5)),
    Math.sqrt(2 * Math.max(1, (trace - disc) * 0.5)),
    0.5 * Math.atan2(2 * sxy, sxx - syy),
  ]);

  const jtj = new Float64Array(25);
  const jtr = new Float64Array(5);
  const grad = new Float64Array(5);
  const cand = new Float64Array(5);

  const evalCost = (params: Float64Array): number => {
    let sum = 0;
    for (let i = 0; i < count; i++) {
      const r = sampsonEllipseDist(
        xs[i]!, ys[i]!, params[0]!, params[1]!, params[2]!, params[3]!, params[4]!
      );
      sum += r * r;
    }
    return sum;
  };

  let curCost = evalCost(p), lambda = 1e-3;
  for (let iter = 0; iter < 8; iter++) {
    jtj.fill(0);
    jtr.fill(0);
    for (let i = 0; i < count; i++) {
      const px = xs[i]!, py = ys[i]!;
      const r0 = sampsonEllipseDist(px, py, p[0]!, p[1]!, p[2]!, p[3]!, p[4]!);
      for (let k = 0; k < 5; k++) {
        const orig = p[k]!, step = LM_EPS[k]!;
        p[k] = orig + step;
        const rp = sampsonEllipseDist(px, py, p[0]!, p[1]!, p[2]!, p[3]!, p[4]!);
        p[k] = orig;
        grad[k] = (rp - r0) / step;
      }
      for (let r = 0; r < 5; r++) {
        jtr[r] = jtr[r]! - grad[r]! * r0;
        for (let c = 0; c < 5; c++) jtj[r * 5 + c] = jtj[r * 5 + c]! + grad[r]! * grad[c]!;
      }
    }
    for (let k = 0; k < 5; k++) jtj[k * 5 + k] = jtj[k * 5 + k]! + lambda * (1 + jtj[k * 5 + k]!);
    const delta = solve5x5(jtj, jtr);
    if (!delta) break;

    for (let k = 0; k < 5; k++) cand[k] = p[k]! + delta[k]!;
    if (cand[2]! < 2 || cand[3]! < 2) {
      lambda *= 10;
      continue;
    }
    const nextCost = evalCost(cand);
    if (nextCost < curCost) {
      p.set(cand);
      const relImprove = (curCost - nextCost) / Math.max(1e-9, curCost);
      curCost = nextCost;
      lambda = Math.max(1e-6, lambda * 0.35);
      if (relImprove < 1e-5) break;
    } else {
      lambda *= 8;
    }
  }

  let rx = Math.abs(p[2]!), ry = Math.abs(p[3]!), theta = p[4]!;
  if (ry > rx) {
    const tmp = rx;
    rx = ry;
    ry = tmp;
    theta += Math.PI * 0.5;
  }
  theta = wrapHalfPi(theta);
  if (!Number.isFinite(p[0]!) || !Number.isFinite(p[1]!) || !Number.isFinite(rx) || !Number.isFinite(ry)) {
    return null;
  }
  return { cx: p[0]!, cy: p[1]!, rx, ry, theta };
}

function countSharpCorners(xs: Float64Array, ys: Float64Array): number {
  const n = xs.length, span = 4;
  let corners = 0, cooldown = 0;
  for (let i = span; i < n - span; i++) {
    if (cooldown > 0) {
      cooldown--;
      continue;
    }
    const v1x = xs[i]! - xs[i - span]!, v1y = ys[i]! - ys[i - span]!;
    const v2x = xs[i + span]! - xs[i]!, v2y = ys[i + span]! - ys[i]!;
    const l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
    if (l1 > 1e-4 && l2 > 1e-4 && (v1x * v2x + v1y * v2y) / (l1 * l2) < 0.35) {
      corners++;
      cooldown = span * 2;
    }
  }
  return corners;
}

function tryRecognizeEllipse(
  points: ArrayLike<number>,
  pointCount: number,
  scale: number,
  pathLen: number
): SnappedCircle | SnappedEllipse | null {
  if (pointCount < 8 || pathLen * scale < 95) return null;

  const { xs, ys } = resamplePolyline(points, pointCount, RESAMPLE_COUNT);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let sumX = 0, sumY = 0;
  for (let i = 0; i < RESAMPLE_COUNT; i++) {
    const x = xs[i]!, y = ys[i]!;
    sumX += x;
    sumY += y;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const bMax = Math.max(maxX - minX, maxY - minY);
  const bMin = Math.min(maxX - minX, maxY - minY);
  if (bMax * scale < MIN_SHAPE_SCREEN_PX || bMin * scale < MIN_ELLIPSE_MINOR_PX) return null;

  const initSweep = analyzeAngularSweep(xs, ys, sumX / RESAMPLE_COUNT, sumY / RESAMPLE_COUNT);
  if (!isValidSweep(initSweep, 0.38)) return null;

  const gap = Math.hypot(xs[RESAMPLE_COUNT - 1]! - xs[0]!, ys[RESAMPLE_COUNT - 1]! - ys[0]!);
  if (Math.abs(initSweep.totalAngle) < Math.PI * 1.92 && gap > bMax * 0.34) return null;

  const fitted = fitEllipseGeometric(xs, ys, clamp(initSweep.twoPiIndex, 24, RESAMPLE_COUNT));
  if (!fitted) return null;

  const { cx, cy, rx, ry } = fitted;
  if (rx * 2 * scale < MIN_SHAPE_SCREEN_PX || ry * 2 * scale < MIN_ELLIPSE_MINOR_PX || rx / ry > 5.0) {
    return null;
  }
  if (!isValidSweep(analyzeAngularSweep(xs, ys, cx, cy), 0.35)) return null;
  if (countSharpCorners(xs, ys) >= 3) return null;

  let sumSq = 0, maxErr = 0;
  for (let i = 0; i < RESAMPLE_COUNT; i++) {
    const err = Math.abs(sampsonEllipseDist(xs[i]!, ys[i]!, cx, cy, rx, ry, fitted.theta));
    sumSq += err * err;
    if (err > maxErr) maxErr = err;
  }
  const effR = Math.sqrt(rx * ry);
  if (Math.sqrt(sumSq / RESAMPLE_COUNT) / effR > 0.095 || maxErr / effR > 0.21) return null;

  if (ry / rx >= NEAR_CIRCLE_RATIO) {
    return { kind: "circle", cx: round2(cx), cy: round2(cy), r: round2((rx + ry) * 0.5) };
  }
  return {
    kind: "ellipse",
    cx: round2(cx),
    cy: round2(cy),
    rx: round2(rx),
    ry: round2(ry),
    theta: snapAxisAngle(fitted.theta),
  };
}

function trimRestingTailCount(points: ArrayLike<number>, pointCount: number, scale: number): number {
  if (pointCount <= 2) return pointCount;
  const lastBase = (pointCount - 1) * POINT_STRIDE;
  const ex = points[lastBase]!, ey = points[lastBase + 1]!;
  const radSq = (REST_TRIM_RADIUS_PX / scale) ** 2;
  let end = pointCount - 1;
  while (end > 1) {
    const prev = (end - 1) * POINT_STRIDE;
    const dx = points[prev]! - ex, dy = points[prev + 1]! - ey;
    if (dx * dx + dy * dy <= radSq) end--;
    else break;
  }
  return Math.min(pointCount, end + 1);
}

export function recognizeShape(
  points: ArrayLike<number>,
  pointCount: number,
  cssPixelsPerUnit: number
): RecognizedShape | null {
  if (pointCount < 2) return null;
  const scale = Math.max(0.05, finiteOr(cssPixelsPerUnit, 1));
  const effectiveCount = trimRestingTailCount(points, pointCount, scale);
  if (effectiveCount < 2) return null;
  let pathLen = 0;
  for (let i = 1; i < effectiveCount; i++) {
    const a = (i - 1) * POINT_STRIDE, b = i * POINT_STRIDE;
    pathLen += Math.hypot(points[b]! - points[a]!, points[b + 1]! - points[a + 1]!);
  }
  if (pathLen * scale < MIN_SHAPE_SCREEN_PX) return null;
  return (
    tryRecognizeLine(points, effectiveCount, scale, pathLen) ??
    tryRecognizeEllipse(points, effectiveCount, scale, pathLen)
  );
}

export function adjustSnappedShape(
  initial: RecognizedShape,
  snapRefX: number,
  snapRefY: number,
  curX: number,
  curY: number,
  cssPixelsPerUnit: number
): RecognizedShape {
  const scale = Math.max(0.05, finiteOr(cssPixelsPerUnit, 1));
  const minR = Math.max(4, 8 / scale);

  if (initial.kind === "line") {
    const [sx1, sy1] = straightenLineEnd(initial.x0, initial.y0, curX, curY);
    return { kind: "line", x0: initial.x0, y0: initial.y0, x1: round2(sx1), y1: round2(sy1) };
  }

  const refDist = Math.max(1, Math.hypot(snapRefX - initial.cx, snapRefY - initial.cy));
  const ratio = Math.hypot(curX - initial.cx, curY - initial.cy) / refDist;
  if (initial.kind === "circle") {
    return { kind: "circle", cx: initial.cx, cy: initial.cy, r: round2(Math.max(minR, initial.r * ratio)) };
  }

  const refAng = Math.atan2(snapRefY - initial.cy, snapRefX - initial.cx);
  const curAng = Math.atan2(curY - initial.cy, curX - initial.cx);
  const theta = snapAxisAngle(wrapHalfPi(initial.theta + wrapAngle(curAng - refAng)));
  return {
    kind: "ellipse",
    cx: initial.cx,
    cy: initial.cy,
    rx: round2(Math.max(minR, initial.rx * ratio)),
    ry: round2(Math.max(minR, initial.ry * ratio)),
    theta,
  };
}

export function generateShapePoints(shape: RecognizedShape): Float64Array {
  if (shape.kind === "line") {
    const len = Math.hypot(shape.x1 - shape.x0, shape.y1 - shape.y0);
    return Float64Array.from([
      round2(shape.x0), round2(shape.y0), 0.5, 0,
      round2(shape.x1), round2(shape.y1), 0.5, Math.max(16, Math.round(len / 0.28)),
    ]);
  }

  const rx = shape.kind === "circle" ? shape.r : shape.rx;
  const ry = shape.kind === "circle" ? shape.r : shape.ry;
  const theta = shape.kind === "circle" ? 0 : shape.theta;
  const c = Math.cos(theta), s = Math.sin(theta);
  const count = SHAPE_RING_STEPS + 1;
  const out = new Float64Array(count * POINT_STRIDE);
  const perim = Math.PI * (3 * (rx + ry) - Math.sqrt((3 * rx + ry) * (rx + 3 * ry)));
  const stepMs = Math.max(4, Math.round(perim / (0.28 * SHAPE_RING_STEPS)));

  for (let i = 0; i < count; i++) {
    const a = (i / SHAPE_RING_STEPS) * Math.PI * 2;
    const lx = Math.cos(a) * rx, ly = Math.sin(a) * ry;
    const base = i * POINT_STRIDE;
    out[base] = round2(shape.cx + lx * c - ly * s);
    out[base + 1] = round2(shape.cy + lx * s + ly * c);
    out[base + 2] = 0.5;
    out[base + 3] = i * stepMs;
  }
  return out;
}
