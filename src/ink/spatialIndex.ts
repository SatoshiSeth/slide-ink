import { POINT_STRIDE, type Stroke } from "../contracts";
import { compareStrokeDrawOrder, type LayerOrderInfo } from "./strokeOrder";
import { computeStrokeBounds, isDrawableInkTool, type StrokeBounds } from "./strokeShape";

interface IndexedStroke {
  stroke: Stroke;
  bounds: StrokeBounds;
  stamp: number;
  cellKeys: number[];
}

function pointToSegmentDistSq(
  px: number, py: number, ax: number, ay: number, bx: number, by: number
): number {
  const dx = bx - ax, dy = by - ay, lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return (px - ax) ** 2 + (py - ay) ** 2;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return (px - (ax + t * dx)) ** 2 + (py - (ay + t * dy)) ** 2;
}

const ccw = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number =>
  (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);

function segmentToSegmentDistSq(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number
): number {
  const d1 = ccw(ax, ay, bx, by, cx, cy), d2 = ccw(ax, ay, bx, by, dx, dy);
  const d3 = ccw(cx, cy, dx, dy, ax, ay), d4 = ccw(cx, cy, dx, dy, bx, by);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return 0;
  return Math.min(
    pointToSegmentDistSq(ax, ay, cx, cy, dx, dy),
    pointToSegmentDistSq(bx, by, cx, cy, dx, dy),
    pointToSegmentDistSq(cx, cy, ax, ay, bx, by),
    pointToSegmentDistSq(dx, dy, ax, ay, bx, by)
  );
}

function strokeMinDistSqToPoint(stroke: Stroke, px: number, py: number): number {
  const pts = stroke.points, count = Math.floor(pts.length / POINT_STRIDE);
  if (count <= 0) return Infinity;
  if (count === 1) return (px - pts[0]!) ** 2 + (py - pts[1]!) ** 2;
  let best = Infinity;
  for (let i = 1; i < count; i++) {
    const a = (i - 1) * POINT_STRIDE, b = i * POINT_STRIDE;
    const d = pointToSegmentDistSq(px, py, pts[a]!, pts[a + 1]!, pts[b]!, pts[b + 1]!);
    if (d < best) best = d;
  }
  return best;
}

function strokeHitsSegment(
  stroke: Stroke, x0: number, y0: number, x1: number, y1: number, eraserRadius: number
): boolean {
  const pts = stroke.points, count = Math.floor(pts.length / POINT_STRIDE);
  if (count <= 0) return false;
  const hitRadiusSq = (eraserRadius + stroke.width * 0.5) ** 2;
  if (count === 1) return pointToSegmentDistSq(pts[0]!, pts[1]!, x0, y0, x1, y1) <= hitRadiusSq;
  for (let i = 1; i < count; i++) {
    const a = (i - 1) * POINT_STRIDE, b = i * POINT_STRIDE;
    if (segmentToSegmentDistSq(x0, y0, x1, y1, pts[a]!, pts[a + 1]!, pts[b]!, pts[b + 1]!) <= hitRadiusSq) {
      return true;
    }
  }
  return false;
}

export class StrokeSpatialIndex {
  private readonly cellSize: number;
  private readonly cells = new Map<number, IndexedStroke[]>();
  private readonly entries = new Map<string, IndexedStroke>();
  private queryStamp = 0;

  constructor(cellSize = 36) {
    this.cellSize = Math.max(8, cellSize);
  }

  private cellKey(cx: number, cy: number): number {
    return ((cx + 32768) << 16) | ((cy + 32768) & 0xffff);
  }

  clear(): void {
    this.cells.clear();
    this.entries.clear();
  }

  rebuild(strokes: readonly Stroke[]): void {
    this.clear();
    for (const s of strokes) this.insert(s);
  }

  insert(stroke: Stroke): StrokeBounds {
    if (!isDrawableInkTool(stroke.tool)) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    if (this.entries.has(stroke.id)) this.remove(stroke.id);
    const bounds = computeStrokeBounds(stroke);
    const minCx = Math.floor(bounds.minX / this.cellSize), maxCx = Math.floor(bounds.maxX / this.cellSize);
    const minCy = Math.floor(bounds.minY / this.cellSize), maxCy = Math.floor(bounds.maxY / this.cellSize);
    const cellKeys: number[] = [];
    const entry: IndexedStroke = { stroke, bounds, stamp: 0, cellKeys };
    for (let cy = minCy; cy <= maxCy; cy++) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        const key = this.cellKey(cx, cy);
        cellKeys.push(key);
        let bucket = this.cells.get(key);
        if (!bucket) {
          bucket = [];
          this.cells.set(key, bucket);
        }
        bucket.push(entry);
      }
    }
    this.entries.set(stroke.id, entry);
    return bounds;
  }

  remove(strokeId: string): StrokeBounds | null {
    const entry = this.entries.get(strokeId);
    if (!entry) return null;
    this.entries.delete(strokeId);
    for (const key of entry.cellKeys) {
      const bucket = this.cells.get(key);
      if (!bucket) continue;
      const idx = bucket.indexOf(entry);
      if (idx !== -1) {
        const last = bucket.pop()!;
        if (idx < bucket.length) bucket[idx] = last;
        if (bucket.length === 0) this.cells.delete(key);
      }
    }
    return entry.bounds;
  }

  getBounds(strokeId: string): StrokeBounds | null {
    return this.entries.get(strokeId)?.bounds ?? null;
  }

  private collectOverlapping(minX: number, minY: number, maxX: number, maxY: number): IndexedStroke[] {
    const stamp = ++this.queryStamp;
    const minCx = Math.floor(minX / this.cellSize), maxCx = Math.floor(maxX / this.cellSize);
    const minCy = Math.floor(minY / this.cellSize), maxCy = Math.floor(maxY / this.cellSize);
    const hits: IndexedStroke[] = [];
    for (let cy = minCy; cy <= maxCy; cy++) {
      for (let cx = minCx; cx <= maxCx; cx++) {
        const bucket = this.cells.get(this.cellKey(cx, cy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const entry = bucket[i]!;
          if (entry.stamp === stamp) continue;
          entry.stamp = stamp;
          const b = entry.bounds;
          if (b.maxX >= minX && b.minX <= maxX && b.maxY >= minY && b.minY <= maxY) hits.push(entry);
        }
      }
    }
    return hits;
  }

  queryBounds(bounds: StrokeBounds): Stroke[] {
    const hits = this.collectOverlapping(bounds.minX, bounds.minY, bounds.maxX, bounds.maxY);
    hits.sort((a, b) => (a.stroke.id < b.stroke.id ? -1 : a.stroke.id > b.stroke.id ? 1 : 0));
    return hits.map((h) => h.stroke);
  }

  queryEraseHits(
    x0: number, y0: number, x1: number, y1: number,
    eraserRadius: number, filter?: (stroke: Stroke) => boolean
  ): Stroke[] {
    const candidates = this.collectOverlapping(
      Math.min(x0, x1) - eraserRadius, Math.min(y0, y1) - eraserRadius,
      Math.max(x0, x1) + eraserRadius, Math.max(y0, y1) + eraserRadius
    );
    const out: Stroke[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const s = candidates[i]!.stroke;
      if ((!filter || filter(s)) && strokeHitsSegment(s, x0, y0, x1, y1, eraserRadius)) out.push(s);
    }
    return out;
  }

  queryPointHit(
    x: number, y: number, radius: number,
    filter?: (stroke: Stroke) => boolean, layerInfo?: LayerOrderInfo
  ): Stroke | null {
    const candidates = this.collectOverlapping(x - radius, y - radius, x + radius, y + radius);
    let bestStroke: Stroke | null = null;
    let bestEdgeDist = Infinity;
    for (let i = 0; i < candidates.length; i++) {
      const s = candidates[i]!.stroke;
      if (filter && !filter(s)) continue;
      const halfW = s.width * 0.5;
      const distSq = strokeMinDistSqToPoint(s, x, y);
      const maxD = radius + halfW;
      if (distSq > maxD * maxD) continue;
      const edgeDist = Math.sqrt(distSq) - halfW;
      if (edgeDist > radius) continue;
      const effectiveDist = Math.max(0, edgeDist);
      if (
        !bestStroke ||
        effectiveDist < bestEdgeDist - 0.5 ||
        (Math.abs(effectiveDist - bestEdgeDist) <= 0.5 &&
          compareStrokeDrawOrder(s, bestStroke, layerInfo) > 0)
      ) {
        bestStroke = s;
        bestEdgeDist = effectiveDist;
      }
    }
    return bestStroke;
  }
}
