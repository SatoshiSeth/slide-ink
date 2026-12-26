import type { SlideInk, Stroke } from "../contracts";
import { orderSlideItemsForDraw } from "../ink/strokeOrder";
import { averagePencilCoverage, getCachedStrokeShape, resolveStrokeOpacity } from "../ink/strokeShape";
import { clamp } from "../util/numbers";
import { escapeXmlAttr, xfrmXml } from "./exportPptxPackage";

export const EMU_PER_PT = 12700;
export const PATH_GRID_EMU = 127;
export const SIMPLIFY_TOLERANCE_PT = 0.05;
export const SLIDE_INK_SHAPE_NAME_PREFIX = "Slide Ink";

const MIN_STROKE_LENGTH_PT = 1e-3;
const EPS = 1e-6;

export interface SlideBoxEmu {
  x: number;
  y: number;
  cx: number;
  cy: number;
}

export interface GridPoint {
  x: number;
  y: number;
}

interface ShapeBase extends SlideBoxEmu {
  colorHex: string;
  alpha: number | null;
}

export interface OpenPathShapeSpec extends ShapeBase {
  kind: "open-path";
  pathW: number;
  pathH: number;
  lineWidthEmu: number;
  points: GridPoint[];
}

export interface FilledPathsShapeSpec extends ShapeBase {
  kind: "filled-paths";
  pathW: number;
  pathH: number;
  paths: GridPoint[][];
}

export interface DotShapeSpec extends ShapeBase {
  kind: "dot";
}

export type InkShapeSpec = OpenPathShapeSpec | FilledPathsShapeSpec | DotShapeSpec;

export interface DiskSample {
  x: number;
  y: number;
  r: number;
}

type Pt2 = readonly [number, number];

export function parseColorToHex(color: string): string {
  const trimmed = color.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(trimmed)?.[1];
  if (hex) return (hex.length === 3 ? hex.replace(/./g, "$&$&") : hex).toUpperCase();
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(trimmed);
  if (!rgb) return "000000";
  return rgb
    .slice(1, 4)
    .map((s) => clamp(Number.parseInt(s, 10), 0, 255).toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

export const toOoxmlAlpha = (opacity: number): number | null =>
  opacity < 0.9995 ? Math.round(opacity * 100000) : null;

export const srgbClrXml = (colorHex: string, alpha: number | null): string =>
  alpha === null
    ? `<a:srgbClr val="${colorHex}"/>`
    : `<a:srgbClr val="${colorHex}"><a:alpha val="${alpha}"/></a:srgbClr>`;

export function computeSlideScale(
  slideInk: SlideInk,
  box: SlideBoxEmu,
): { scaleX: number; scaleY: number } {
  const srcW = slideInk.size.width > 0 ? slideInk.size.width : box.cx / EMU_PER_PT;
  const srcH = slideInk.size.height > 0 ? slideInk.size.height : box.cy / EMU_PER_PT;
  return { scaleX: box.cx / srcW, scaleY: box.cy / srcH };
}

function rdpFilter<T>(
  items: ReadonlyArray<T>,
  tolerance: number,
  errorOf: (item: T, a: T, b: T) => number,
): T[] {
  const n = items.length;
  if (n <= 2) return items.slice();
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [0, n - 1];
  while (stack.length >= 2) {
    const end = stack.pop()!;
    const start = stack.pop()!;
    let maxErr = -1;
    let maxIdx = -1;
    for (let i = start + 1; i < end; i++) {
      const err = errorOf(items[i]!, items[start]!, items[end]!);
      if (err > maxErr) {
        maxErr = err;
        maxIdx = i;
      }
    }
    if (maxErr > tolerance && maxIdx !== -1) {
      keep[maxIdx] = 1;
      stack.push(start, maxIdx, maxIdx, end);
    }
  }
  return items.filter((_, i) => keep[i] === 1);
}

function segT(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  fallback: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  return lenSq <= 1e-12 ? fallback : clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1);
}

export function simplifyPolyline2D(points: ReadonlyArray<Pt2>, tolerance: number): [number, number][] {
  return rdpFilter(points, tolerance, (p, a, b) => {
    const t = segT(p[0], p[1], a[0], a[1], b[0], b[1], 0);
    return Math.hypot(p[0] - (a[0] + (b[0] - a[0]) * t), p[1] - (a[1] + (b[1] - a[1]) * t));
  }).map(([x, y]) => [x, y]);
}

export function simplifyDisks(disks: ReadonlyArray<DiskSample>, tolerance: number): DiskSample[] {
  return rdpFilter(disks, tolerance, (p, a, b) => {
    const t = segT(p.x, p.y, a.x, a.y, b.x, b.y, 0.5);
    return (
      Math.hypot(p.x - (a.x + (b.x - a.x) * t), p.y - (a.y + (b.y - a.y) * t)) +
      Math.abs(p.r - (a.r + (b.r - a.r) * t))
    );
  }).map(({ x, y, r }) => ({ x, y, r }));
}

export function filterContainedDisks(disks: ReadonlyArray<DiskSample>): DiskSample[] {
  const kept: DiskSample[] = [];
  for (const d of disks) {
    let skip = false;
    while (kept.length > 0) {
      const top = kept.at(-1)!;
      const dist = Math.hypot(d.x - top.x, d.y - top.y);
      if (top.r >= d.r + dist - 1e-4) {
        skip = true;
        break;
      }
      if (d.r >= top.r + dist - 1e-4) kept.pop();
      else break;
    }
    if (!skip) kept.push(d);
  }
  return kept;
}

const arcStep = (r: number, tol: number): number =>
  r <= tol * 1.1
    ? Math.PI / 4
    : clamp(2 * Math.acos(clamp(1 - tol / r, -1, 1)), Math.PI / 18, Math.PI / 4);

const diskPt = (d: DiskSample, ang: number): [number, number] => [
  d.x + Math.cos(ang) * d.r,
  d.y + Math.sin(ang) * d.r,
];

function pushArc(
  out: [number, number][],
  d: DiskSample,
  start: number,
  end: number,
  includeEnd: boolean,
  tol: number,
): void {
  const span = start - end;
  if (span <= 1e-5) {
    if (includeEnd) out.push(diskPt(d, end));
    return;
  }
  const steps = Math.max(1, Math.ceil(span / arcStep(d.r, tol)));
  for (let s = 1, last = includeEnd ? steps : steps - 1; s <= last; s++) {
    out.push(diskPt(d, start - (span * s) / steps));
  }
}

function pushJoin(
  out: [number, number][],
  d: DiskSample,
  aIn: number,
  aOut: number,
  tol: number,
): void {
  let dAng = aOut - aIn;
  while (dAng <= -Math.PI) dAng += Math.PI * 2;
  while (dAng > Math.PI) dAng -= Math.PI * 2;
  if (dAng < -1e-3) pushArc(out, d, aIn, aIn + dAng, true, tol);
  else out.push(diskPt(d, aOut));
}

export function buildDisksOutline(
  kept: ReadonlyArray<DiskSample>,
  chordTol = SIMPLIFY_TOLERANCE_PT,
): [number, number][] {
  const m = kept.length;
  if (m === 0) return [];
  if (m === 1) {
    const count = Math.max(8, Math.ceil((Math.PI * 2) / arcStep(kept[0]!.r, chordTol)));
    return Array.from({ length: count }, (_, i) => diskPt(kept[0]!, -(Math.PI * 2 * i) / count));
  }

  const segs = m - 1;
  const t0 = new Float64Array(segs);
  const left = new Float64Array(segs);
  const right = new Float64Array(segs);
  for (let k = 0; k < segs; k++) {
    const a = kept[k]!;
    const b = kept[k + 1]!;
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    const tk = Math.acos(clamp(dist > 1e-9 ? (a.r - b.r) / dist : 0, -1, 1));
    const ang = Math.atan2(b.y - a.y, b.x - a.x);
    t0[k] = tk;
    left[k] = ang + tk;
    right[k] = ang - tk;
  }

  const raw: [number, number][] = [diskPt(kept[0]!, left[0]!), diskPt(kept[1]!, left[0]!)];
  for (let i = 1; i < segs; i++) {
    pushJoin(raw, kept[i]!, left[i - 1]!, left[i]!, chordTol);
    raw.push(diskPt(kept[i + 1]!, left[i]!));
  }
  pushArc(raw, kept[m - 1]!, left[segs - 1]!, left[segs - 1]! - 2 * t0[segs - 1]!, true, chordTol);
  raw.push(diskPt(kept[m - 2]!, right[segs - 1]!));
  for (let i = segs - 1; i >= 1; i--) {
    pushJoin(raw, kept[i]!, right[i]!, right[i - 1]!, chordTol);
    raw.push(diskPt(kept[i - 1]!, right[i - 1]!));
  }
  pushArc(raw, kept[0]!, right[0]!, right[0]! - (Math.PI * 2 - 2 * t0[0]!), false, chordTol);

  const out: [number, number][] = [];
  for (const pt of raw) {
    const prev = out.at(-1);
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-4) out.push(pt);
  }
  while (
    out.length > 2 &&
    Math.hypot(out[0]![0] - out.at(-1)![0], out[0]![1] - out.at(-1)![1]) <= 1e-4
  ) {
    out.pop();
  }
  return out;
}

const orient = (a: Pt2, b: Pt2, c: Pt2): number =>
  (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

const onSeg = (a: Pt2, b: Pt2, p: Pt2): boolean =>
  p[0] >= Math.min(a[0], b[0]) - EPS &&
  p[0] <= Math.max(a[0], b[0]) + EPS &&
  p[1] >= Math.min(a[1], b[1]) - EPS &&
  p[1] <= Math.max(a[1], b[1]) + EPS;

function segsIntersect(a: Pt2, b: Pt2, c: Pt2, d: Pt2): boolean {
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  return (
    (((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS)) &&
      ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS))) ||
    (Math.abs(o1) <= EPS && onSeg(a, b, c)) ||
    (Math.abs(o2) <= EPS && onSeg(a, b, d)) ||
    (Math.abs(o3) <= EPS && onSeg(c, d, a)) ||
    (Math.abs(o4) <= EPS && onSeg(c, d, b))
  );
}

export function isSimplePolygon(poly: ReadonlyArray<Pt2>): boolean {
  const n = poly.length;
  if (n < 3) return false;
  for (let i = 0; i < n; i++) {
    const a = poly[(i - 1 + n) % n]!;
    const b = poly[i]!;
    const c = poly[(i + 1) % n]!;
    const v1x = b[0] - a[0];
    const v1y = b[1] - a[1];
    const v2x = c[0] - b[0];
    const v2y = c[1] - b[1];
    const prod = Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y);
    if (
      prod > EPS * EPS &&
      Math.abs((v1x * v2y - v1y * v2x) / prod) < 1e-4 &&
      (v1x * v2x + v1y * v2y) / prod < -0.999
    ) {
      return false;
    }
  }
  const edges = poly
    .map((a, idx) => {
      const b = poly[(idx + 1) % n]!;
      return [
        idx,
        a,
        b,
        Math.min(a[0], b[0]),
        Math.max(a[0], b[0]),
        Math.min(a[1], b[1]),
        Math.max(a[1], b[1]),
      ] as const;
    })
    .sort((e1, e2) => e1[3] - e2[3]);

  for (let i = 0; i < n; i++) {
    const e1 = edges[i]!;
    for (let j = i + 1; j < n; j++) {
      const e2 = edges[j]!;
      if (e2[3] > e1[4] + EPS) break;
      if (e2[5] > e1[6] + EPS || e1[5] > e2[6] + EPS) continue;
      const diff = Math.abs(e1[0] - e2[0]);
      if (diff > 1 && diff !== n - 1 && segsIntersect(e1[1], e1[2], e2[1], e2[2])) return false;
    }
  }
  return true;
}

export function splitDisksIntoSimpleOutlines(
  kept: ReadonlyArray<DiskSample>,
  chordTol = SIMPLIFY_TOLERANCE_PT,
): [number, number][][] {
  const m = kept.length;
  if (m === 0) return [];
  const full = buildDisksOutline(kept, chordTol);
  if (m === 1 || (full.length >= 3 && isSimplePolygon(full))) return [full];

  const pieces: [number, number][][] = [];
  for (let start = 0; start < m - 1; ) {
    const remaining = kept.slice(start);
    const rest = buildDisksOutline(remaining, chordTol);
    if (remaining.length <= 2 || (rest.length >= 3 && isSimplePolygon(rest))) {
      if (rest.length >= 3) pieces.push(rest);
      break;
    }
    let lo = start + 1;
    let hi = m - 1;
    let best = buildDisksOutline(kept.slice(start, lo + 1), chordTol);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const candidate = buildDisksOutline(kept.slice(start, mid + 1), chordTol);
      if (candidate.length >= 3 && isSimplePolygon(candidate)) {
        lo = mid;
        best = candidate;
      } else {
        hi = mid - 1;
      }
    }
    if (best.length >= 3) pieces.push(best);
    start = lo;
  }
  return pieces;
}

function snapPolysToGrid(
  polys: ReadonlyArray<ReadonlyArray<Pt2>>,
  box: SlideBoxEmu,
  scaleX: number,
  scaleY: number,
  closed: boolean,
): { x: number; y: number; pathW: number; pathH: number; paths: GridPoint[][] } | null {
  let minGx = Infinity;
  let minGy = Infinity;
  let maxGx = -Infinity;
  let maxGy = -Infinity;
  const absPaths: GridPoint[][] = [];

  for (const poly of polys) {
    const snapped: GridPoint[] = [];
    for (const [px, py] of poly) {
      const gx = Math.round((box.x + px * scaleX) / PATH_GRID_EMU);
      const gy = Math.round((box.y + py * scaleY) / PATH_GRID_EMU);
      const prev = snapped.at(-1);
      if (!prev || prev.x !== gx || prev.y !== gy) snapped.push({ x: gx, y: gy });
    }
    if (closed) {
      while (
        snapped.length > 2 &&
        snapped[0]!.x === snapped.at(-1)!.x &&
        snapped[0]!.y === snapped.at(-1)!.y
      ) {
        snapped.pop();
      }
    }
    if (snapped.length < (closed ? 3 : 2)) continue;
    for (const p of snapped) {
      minGx = Math.min(minGx, p.x);
      maxGx = Math.max(maxGx, p.x);
      minGy = Math.min(minGy, p.y);
      maxGy = Math.max(maxGy, p.y);
    }
    absPaths.push(snapped);
  }
  if (absPaths.length === 0) return null;

  return {
    x: minGx * PATH_GRID_EMU,
    y: minGy * PATH_GRID_EMU,
    pathW: Math.max(PATH_GRID_EMU, (maxGx - minGx) * PATH_GRID_EMU),
    pathH: Math.max(PATH_GRID_EMU, (maxGy - minGy) * PATH_GRID_EMU),
    paths: absPaths.map((poly) =>
      poly.map((p) => ({ x: (p.x - minGx) * PATH_GRID_EMU, y: (p.y - minGy) * PATH_GRID_EMU })),
    ),
  };
}

export function buildStrokeShapeSpec(
  stroke: Stroke,
  box: SlideBoxEmu,
  scaleX: number,
  scaleY: number,
): InkShapeSpec | null {
  const { shaped } = getCachedStrokeShape(stroke);
  const count = Math.floor(shaped.length / 3);
  if (count <= 0) return null;
  const colorHex = parseColorToHex(stroke.color);
  const coverage = stroke.tool === "pencil" ? averagePencilCoverage(stroke) : 1;
  const alpha = toOoxmlAlpha(resolveStrokeOpacity(stroke) * coverage);

  const dot = (cxPt: number, cyPt: number, rPt: number): DotShapeSpec => {
    const rx = Math.max(PATH_GRID_EMU, Math.round(rPt * scaleX));
    const ry = Math.max(PATH_GRID_EMU, Math.round(rPt * scaleY));
    return {
      kind: "dot",
      x: Math.round(box.x + cxPt * scaleX) - rx,
      y: Math.round(box.y + cyPt * scaleY) - ry,
      cx: rx * 2,
      cy: ry * 2,
      colorHex,
      alpha,
    };
  };

  const openPath = (radiusPt: number): InkShapeSpec => {
    const rawPts: [number, number][] = [];
    let totalLen = 0;
    for (let i = 0; i < count; i++) {
      const x = shaped[i * 3]!;
      const y = shaped[i * 3 + 1]!;
      if (i > 0) totalLen += Math.hypot(x - rawPts[i - 1]![0], y - rawPts[i - 1]![1]);
      rawPts.push([x, y]);
    }
    if (count === 1 || totalLen <= MIN_STROKE_LENGTH_PT) {
      return dot(rawPts[0]![0], rawPts[0]![1], radiusPt);
    }
    const grid = snapPolysToGrid(
      [simplifyPolyline2D(rawPts, SIMPLIFY_TOLERANCE_PT)],
      box,
      scaleX,
      scaleY,
      false,
    );
    if (!grid) return dot(rawPts[0]![0], rawPts[0]![1], radiusPt);
    return {
      kind: "open-path",
      x: grid.x,
      y: grid.y,
      cx: grid.pathW,
      cy: grid.pathH,
      pathW: grid.pathW,
      pathH: grid.pathH,
      lineWidthEmu: Math.max(PATH_GRID_EMU, Math.round(radiusPt * (scaleX + scaleY))),
      colorHex,
      alpha,
      points: grid.paths[0]!,
    };
  };

  if (stroke.tool === "highlighter" || !stroke.pressure) return openPath(shaped[2]!);

  const rawDisks = Array.from({ length: count }, (_, i) => ({
    x: shaped[i * 3]!,
    y: shaped[i * 3 + 1]!,
    r: shaped[i * 3 + 2]!,
  }));
  const kept = filterContainedDisks(simplifyDisks(rawDisks, SIMPLIFY_TOLERANCE_PT));
  if (kept.length === 0) return null;
  if (kept.length === 1) return dot(kept[0]!.x, kept[0]!.y, kept[0]!.r);
  const outlines = splitDisksIntoSimpleOutlines(kept, SIMPLIFY_TOLERANCE_PT);
  if (outlines.length === 0) return null;

  if (alpha !== null && outlines.length > 1) {
    let weighted = 0;
    let totalLen = 0;
    let sum = 0;
    for (let i = 0; i < count; i++) {
      sum += shaped[i * 3 + 2]!;
      if (i < count - 1) {
        const seg = Math.hypot(
          shaped[(i + 1) * 3]! - shaped[i * 3]!,
          shaped[(i + 1) * 3 + 1]! - shaped[i * 3 + 1]!,
        );
        weighted += 0.5 * (shaped[i * 3 + 2]! + shaped[(i + 1) * 3 + 2]!) * seg;
        totalLen += seg;
      }
    }
    return openPath(totalLen > 1e-6 ? weighted / totalLen : sum / count);
  }

  const grid = snapPolysToGrid(outlines, box, scaleX, scaleY, true);
  if (!grid) return dot(kept[0]!.x, kept[0]!.y, kept[0]!.r);
  return {
    kind: "filled-paths",
    x: grid.x,
    y: grid.y,
    cx: grid.pathW,
    cy: grid.pathH,
    pathW: grid.pathW,
    pathH: grid.pathH,
    colorHex,
    alpha,
    paths: grid.paths,
  };
}

export function buildSlideInkShapeSpecs(slideInk: SlideInk, targetBox: SlideBoxEmu): InkShapeSpec[] {
  if (!slideInk.strokes.length) return [];
  const { scaleX, scaleY } = computeSlideScale(slideInk, targetBox);
  const shapes: InkShapeSpec[] = [];
  for (const item of orderSlideItemsForDraw(slideInk.strokes, slideInk.objects)) {
    if (item.kind === "stroke") {
      const spec = buildStrokeShapeSpec(item.stroke, targetBox, scaleX, scaleY);
      if (spec) shapes.push(spec);
    }
  }
  return shapes;
}

export function serializeInkShapeXml(spec: InkShapeSpec, id: number, name: string): string {
  const head =
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${escapeXmlAttr(name)}"/>` +
    `<p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrmXml(spec.x, spec.y, spec.cx, spec.cy)}`;
  const color = srgbClrXml(spec.colorHex, spec.alpha);
  const fillEnd = `<a:solidFill>${color}</a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`;
  if (spec.kind === "dot") return `${head}<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>${fillEnd}`;

  const cmds = (pts: ReadonlyArray<GridPoint>, close: boolean) =>
    pts
      .map((pt, i) => {
        const tag = i ? "lnTo" : "moveTo";
        return `<a:${tag}><a:pt x="${pt.x}" y="${pt.y}"/></a:${tag}>`;
      })
      .join("") + (close ? "<a:close/>" : "");
  const geomHead =
    `<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/>` +
    `<a:rect l="l" t="t" r="r" b="b"/><a:pathLst>`;

  if (spec.kind === "open-path") {
    return (
      `${head}${geomHead}<a:path w="${spec.pathW}" h="${spec.pathH}" fill="none" stroke="1">` +
      `${cmds(spec.points, false)}</a:path></a:pathLst></a:custGeom><a:noFill/>` +
      `<a:ln w="${spec.lineWidthEmu}" cap="rnd"><a:solidFill>${color}</a:solidFill>` +
      `<a:round/></a:ln></p:spPr></p:sp>`
    );
  }
  const paths = spec.paths
    .map((poly) => `<a:path w="${spec.pathW}" h="${spec.pathH}" stroke="0">${cmds(poly, true)}</a:path>`)
    .join("");
  return `${head}${geomHead}${paths}</a:pathLst></a:custGeom>${fillEnd}`;
}
