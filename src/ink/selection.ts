import {
  POINT_STRIDE,
  type InkChange,
  type SlideObject,
  type SlideRect,
  type Stroke,
} from "../contracts";
import { generateStrokeId } from "../deck/id";
import { clamp, round2 } from "../util/numbers";
import { objectBoundingBox } from "./objectHandles";
import { compareStrokeDrawOrder } from "./strokeOrder";
import { computeStrokeBounds, isDrawableInkTool, type StrokeBounds } from "./strokeShape";

export interface SelectableItem {
  id: string;
  bounds: SlideRect;
  group?: string;
}

export interface LoopSelectOptions {
  getSamplePoints?: (id: string) => ArrayLike<number> | null;
  threshold?: number;
}

export interface StrokeTransformResult {
  change: InkChange;
  ids: string[];
}

const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const emptyMixedChange = (): InkChange => ({
  added: [],
  removed: [],
  addedObjects: [],
  removedObjects: [],
});
const stripObjectChange = (res: StrokeTransformResult): StrokeTransformResult => ({
  change: { added: res.change.added, removed: res.change.removed },
  ids: res.ids,
});

export function boundsToSlideRect(bounds: StrokeBounds): SlideRect {
  return {
    x: bounds.minX,
    y: bounds.minY,
    width: Math.max(0, bounds.maxX - bounds.minX),
    height: Math.max(0, bounds.maxY - bounds.minY),
  };
}

export function strokeToSelectableItem(stroke: Stroke, bounds?: StrokeBounds): SelectableItem {
  return {
    id: stroke.id,
    bounds: boundsToSlideRect(bounds ?? computeStrokeBounds(stroke)),
    group: stroke.group,
  };
}

export function objectToSelectableItem(obj: SlideObject): SelectableItem {
  return { id: obj.id, bounds: objectBoundingBox(obj), group: obj.group };
}

export function computeSelectionBounds(
  items: readonly SelectableItem[],
  selectedIds?: ReadonlySet<string>
): SlideRect | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const item of items) {
    if (selectedIds && !selectedIds.has(item.id)) continue;
    const b = item.bounds;
    if (b.x < minX) minX = b.x;
    if (b.y < minY) minY = b.y;
    if (b.x + b.width > maxX) maxX = b.x + b.width;
    if (b.y + b.height > maxY) maxY = b.y + b.height;
  }
  return minX <= maxX && minY <= maxY
    ? { x: minX, y: minY, width: Math.max(0, maxX - minX), height: Math.max(0, maxY - minY) }
    : null;
}

export function isPointInSlideRect(x: number, y: number, rect: SlideRect, pad = 0): boolean {
  return (
    x >= rect.x - pad &&
    x <= rect.x + rect.width + pad &&
    y >= rect.y - pad &&
    y <= rect.y + rect.height + pad
  );
}

export function expandGroupSelection(
  items: readonly SelectableItem[],
  seedIds: readonly string[]
): string[] {
  const seedSet = new Set(seedIds);
  const groups = new Set<string>();
  for (const item of items) {
    if (seedSet.has(item.id) && item.group) groups.add(item.group);
  }
  return items
    .filter((item) => seedSet.has(item.id) || (item.group !== undefined && groups.has(item.group)))
    .map((item) => item.id);
}

export function toggleItemSelection(
  items: readonly SelectableItem[],
  currentIds: readonly string[],
  hitId: string
): string[] {
  const targetIds = expandGroupSelection(items, [hitId]);
  if (targetIds.length === 0) return currentIds.slice();
  const currentSet = new Set(currentIds);
  const remove = targetIds.every((id) => currentSet.has(id));
  for (const id of targetIds) {
    if (remove) currentSet.delete(id);
    else currentSet.add(id);
  }
  return items.filter((item) => currentSet.has(item.id)).map((item) => item.id);
}

const rectGapX = (a: SlideRect, b: SlideRect): number =>
  Math.max(0, a.x - (b.x + b.width), b.x - (a.x + a.width));
const rectGapY = (a: SlideRect, b: SlideRect): number =>
  Math.max(0, a.y - (b.y + b.height), b.y - (a.y + a.height));
const rectOverlapY = (a: SlideRect, b: SlideRect): number =>
  Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
const isTinyMark = (rect: SlideRect, refH: number): boolean =>
  Math.max(rect.width, rect.height) <= Math.max(8, 0.45 * refH);
const isOversizedRect = (rect: SlideRect, refH: number): boolean =>
  rect.width > Math.max(260, 10 * refH) || rect.height > Math.max(160, 5 * refH);

export function clusterNearbyItems(items: readonly SelectableItem[], seedId: string): string[] {
  const seed = items.find((item) => item.id === seedId);
  if (!seed) return [];
  if (seed.group) return expandGroupSelection(items, [seed.id]);

  const ungrouped = items.filter((item) => !item.group);
  const visited = new Set<string>([seed.id]);
  const queue: Array<{ item: SelectableItem; viaDiacritic: boolean }> = [
    { item: seed, viaDiacritic: false },
  ];

  let refH = clamp(seed.bounds.height, 12, 48);
  if (seed.bounds.height < 10) {
    for (const cand of ungrouped) {
      if (cand.id === seed.id) continue;
      if (rectGapX(seed.bounds, cand.bounds) <= 8 && rectGapY(seed.bounds, cand.bounds) <= 18) {
        refH = Math.max(refH, clamp(cand.bounds.height, 12, 48));
      }
    }
  }

  for (let head = 0; head < queue.length; head++) {
    const current = queue[head]!;
    if (current.viaDiacritic) continue;
    const curRect = current.item.bounds;
    const curTiny = isTinyMark(curRect, refH);

    for (const cand of ungrouped) {
      if (visited.has(cand.id)) continue;
      const candRect = cand.bounds;
      if (!isOversizedRect(seed.bounds, refH) && isOversizedRect(candRect, refH)) continue;

      const gx = rectGapX(curRect, candRect);
      const gy = rectGapY(curRect, candRect);
      const pairH = clamp(Math.max(refH, curRect.height, candRect.height), 12, 56);
      const candTiny = isTinyMark(candRect, pairH);
      const overlapY = rectOverlapY(curRect, candRect);
      const minH = Math.max(1, Math.min(curRect.height, candRect.height));
      const sameLine = overlapY > minH * 0.15 || (overlapY >= 0 && curTiny !== candTiny);

      if ((gx <= 2 && gy <= 2) || (sameLine && gx <= clamp(0.38 * pairH, 5, 22))) {
        visited.add(cand.id);
        queue.push({ item: cand, viaDiacritic: false });
        if (!candTiny) refH = clamp(Math.max(refH, candRect.height), 12, 48);
        continue;
      }

      if (gx <= Math.max(4, 0.2 * pairH) && gy <= Math.max(6, 0.55 * pairH)) {
        if (candTiny && !curTiny) {
          visited.add(cand.id);
          queue.push({ item: cand, viaDiacritic: true });
        } else if (curTiny && !candTiny && current.item.id === seed.id) {
          visited.add(cand.id);
          queue.push({ item: cand, viaDiacritic: false });
          refH = clamp(Math.max(refH, candRect.height), 12, 48);
        }
      }
    }
  }

  return items.filter((item) => visited.has(item.id)).map((item) => item.id);
}

export function pointInPolygon(x: number, y: number, polygon: readonly number[]): boolean {
  const count = Math.floor(polygon.length / 2);
  if (count < 3) return false;
  let inside = false;
  for (let i = 0, j = count - 1; i < count; j = i++) {
    const xi = polygon[i * 2]!, yi = polygon[i * 2 + 1]!;
    const xj = polygon[j * 2]!, yj = polygon[j * 2 + 1]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function polygonBounds(polygon: readonly number[]): SlideRect | null {
  const count = Math.floor(polygon.length / 2);
  if (count < 3) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < count; i++) {
    const x = polygon[i * 2]!, y = polygon[i * 2 + 1]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function rectsOverlap(a: SlideRect, b: SlideRect): boolean {
  return (
    a.x <= b.x + b.width &&
    a.x + a.width >= b.x &&
    a.y <= b.y + b.height &&
    a.y + a.height >= b.y
  );
}

function rectFractionInPolygon(rect: SlideRect, polygon: readonly number[]): number {
  const cols = rect.width > 1e-3 ? 5 : 1;
  const rows = rect.height > 1e-3 ? 5 : 1;
  let inside = 0;
  for (let r = 0; r < rows; r++) {
    const y = rect.y + rect.height * (rows === 1 ? 0.5 : (r + 0.5) / rows);
    for (let c = 0; c < cols; c++) {
      const x = rect.x + rect.width * (cols === 1 ? 0.5 : (c + 0.5) / cols);
      if (pointInPolygon(x, y, polygon)) inside++;
    }
  }
  return inside / (rows * cols);
}

function samplePointsFractionInPolygon(
  points: ArrayLike<number>,
  polygon: readonly number[]
): number {
  const count = Math.floor(points.length / POINT_STRIDE);
  if (count <= 0) return 0;
  const step = count > 64 ? Math.ceil(count / 64) : 1;
  let inside = 0;
  let total = 0;
  for (let i = 0; i < count; i += step) {
    total++;
    if (pointInPolygon(points[i * POINT_STRIDE]!, points[i * POINT_STRIDE + 1]!, polygon)) inside++;
  }
  if ((count - 1) % step !== 0) {
    const last = (count - 1) * POINT_STRIDE;
    total++;
    if (pointInPolygon(points[last]!, points[last + 1]!, polygon)) inside++;
  }
  return total > 0 ? inside / total : 0;
}

export function selectItemsInLoop(
  items: readonly SelectableItem[],
  loopPoints: readonly number[],
  options: LoopSelectOptions = {}
): string[] {
  const polyRect = polygonBounds(loopPoints);
  if (!polyRect || (polyRect.width < 1 && polyRect.height < 1)) return [];
  const threshold = options.threshold ?? 0.5;
  const hits: string[] = [];
  for (const item of items) {
    if (!rectsOverlap(item.bounds, polyRect)) continue;
    const pts = options.getSamplePoints?.(item.id) ?? null;
    const frac =
      pts && pts.length >= POINT_STRIDE
        ? samplePointsFractionInPolygon(pts, loopPoints)
        : rectFractionInPolygon(item.bounds, loopPoints);
    if (frac >= threshold) hits.push(item.id);
  }
  return expandGroupSelection(items, hits);
}

export function clampMoveDelta(
  bounds: SlideRect,
  dx: number,
  dy: number,
  slideSize: { width: number; height: number }
): { dx: number; dy: number } {
  const sw = Math.max(1, slideSize.width);
  const sh = Math.max(1, slideSize.height);
  const minOverlapX = Math.min(24, Math.max(4, bounds.width), sw * 0.25);
  const minOverlapY = Math.min(24, Math.max(4, bounds.height), sh * 0.25);
  const minDx = minOverlapX - (bounds.x + bounds.width);
  const maxDx = sw - minOverlapX - bounds.x;
  const minDy = minOverlapY - (bounds.y + bounds.height);
  const maxDy = sh - minOverlapY - bounds.y;
  return {
    dx: minDx <= maxDx ? clamp(dx, minDx, maxDx) : 0,
    dy: minDy <= maxDy ? clamp(dy, minDy, maxDy) : 0,
  };
}

export function areItemsInOneGroup(
  items: readonly SelectableItem[],
  selectedIds: readonly string[]
): boolean {
  if (selectedIds.length === 0) return false;
  const selectedSet = new Set(selectedIds);
  let sharedGroup: string | null = null;
  let matched = 0;
  for (const item of items) {
    if (!selectedSet.has(item.id)) continue;
    matched++;
    if (!item.group) return false;
    if (sharedGroup === null) sharedGroup = item.group;
    else if (sharedGroup !== item.group) return false;
  }
  return matched > 0 && sharedGroup !== null;
}

export function hasAnyGroupedItem(
  items: readonly SelectableItem[],
  selectedIds: readonly string[]
): boolean {
  const selectedSet = new Set(selectedIds);
  return items.some((item) => selectedSet.has(item.id) && Boolean(item.group));
}

export function generateOrderedIds(
  count: number,
  idGen: () => string = generateStrokeId
): string[] {
  if (count <= 0) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (let attempts = 0; ids.length < count && attempts < count * 16 + 32; attempts++) {
    const next = idGen();
    if (!seen.has(next)) {
      seen.add(next);
      ids.push(next);
    }
  }
  return ids.sort(compareIds);
}

function sortStrokesPreservingOrder(strokes: readonly Stroke[]): Stroke[] {
  return strokes.slice().sort((a, b) =>
    isDrawableInkTool(a.tool) && isDrawableInkTool(b.tool)
      ? compareStrokeDrawOrder(a, b)
      : compareIds(a.id, b.id)
  );
}

function translatePoints(points: readonly number[], dx: number, dy: number): number[] {
  const out = new Array<number>(points.length);
  for (let i = 0; i < points.length; i += POINT_STRIDE) {
    out[i] = round2((points[i] ?? 0) + dx);
    out[i + 1] = round2((points[i + 1] ?? 0) + dy);
    out[i + 2] = points[i + 2] ?? 0.5;
    out[i + 3] = points[i + 3] ?? 0;
  }
  return out;
}

function computeMixedBounds(
  strokes: readonly Stroke[],
  objects: readonly SlideObject[]
): SlideRect | null {
  return computeSelectionBounds([
    ...strokes.map((s) => strokeToSelectableItem(s)),
    ...objects.map((o) => objectToSelectableItem(o)),
  ]);
}

function replaceMixed(
  targetStrokes: readonly Stroke[],
  targetObjects: readonly SlideObject[],
  mapStroke: (s: Stroke, id: string) => Stroke,
  mapObject: (o: SlideObject, id: string) => SlideObject,
  idGen: () => string,
  allStrokes?: readonly Stroke[],
  allObjects?: readonly SlideObject[]
): StrokeTransformResult {
  if (targetStrokes.length === 0 && targetObjects.length === 0) {
    return {
      change: emptyMixedChange(),
      ids: [...(allStrokes ?? []).map((s) => s.id), ...(allObjects ?? []).map((o) => o.id)],
    };
  }
  const orderedStrokes = sortStrokesPreservingOrder(targetStrokes);
  const orderedObjects = targetObjects.slice().sort((a, b) => compareIds(a.id, b.id));
  const strokeIds = generateOrderedIds(orderedStrokes.length, idGen);
  const objIds = generateOrderedIds(orderedObjects.length, idGen);
  const idMap = new Map<string, string>();
  const added = orderedStrokes.map((s, idx) => {
    idMap.set(s.id, strokeIds[idx]!);
    return mapStroke(s, strokeIds[idx]!);
  });
  const addedObjects = orderedObjects.map((o, idx) => {
    idMap.set(o.id, objIds[idx]!);
    return mapObject(o, objIds[idx]!);
  });
  const ids =
    allStrokes || allObjects
      ? [
          ...(allStrokes ?? []).map((s) => idMap.get(s.id) ?? s.id),
          ...(allObjects ?? []).map((o) => idMap.get(o.id) ?? o.id),
        ]
      : [...added.map((s) => s.id), ...addedObjects.map((o) => o.id)];
  return {
    change: { added, removed: orderedStrokes, addedObjects, removedObjects: orderedObjects },
    ids,
  };
}

function withoutGroup<T extends { id: string; origin?: string; group?: string }>(
  item: T,
  id: string
): T {
  const copy = { ...item, id, origin: item.origin ?? item.id } as Record<string, unknown>;
  delete copy.group;
  return copy as unknown as T;
}

export function moveMixedItems(
  strokes: readonly Stroke[],
  objects: readonly SlideObject[],
  dx: number,
  dy: number,
  slideSize: { width: number; height: number },
  idGen: () => string = generateStrokeId
): StrokeTransformResult {
  if (strokes.length === 0 && objects.length === 0) {
    return { change: emptyMixedChange(), ids: [] };
  }
  const bounds = computeMixedBounds(strokes, objects);
  const clamped = bounds ? clampMoveDelta(bounds, dx, dy, slideSize) : { dx, dy };
  const shiftX = round2(clamped.dx);
  const shiftY = round2(clamped.dy);
  if (Math.abs(shiftX) < 1e-4 && Math.abs(shiftY) < 1e-4) {
    return {
      change: emptyMixedChange(),
      ids: [...strokes.map((s) => s.id), ...objects.map((o) => o.id)],
    };
  }
  return replaceMixed(
    strokes,
    objects,
    (s, id) => ({ ...s, id, origin: s.origin ?? s.id, points: translatePoints(s.points, shiftX, shiftY) }),
    (o, id) => ({ ...o, id, origin: o.origin ?? o.id, x: round2(o.x + shiftX), y: round2(o.y + shiftY) }),
    idGen
  );
}

export function duplicateMixedItems(
  strokes: readonly Stroke[],
  objects: readonly SlideObject[],
  offsetX: number,
  offsetY: number,
  slideSize: { width: number; height: number },
  idGen: () => string = generateStrokeId,
  groupIdGen: () => string = () => `grp-${generateStrokeId()}`
): StrokeTransformResult {
  if (strokes.length === 0 && objects.length === 0) {
    return { change: emptyMixedChange(), ids: [] };
  }
  const bounds = computeMixedBounds(strokes, objects);
  let dx = offsetX;
  let dy = offsetY;
  if (bounds) {
    if (bounds.x + bounds.width + dx > slideSize.width - 8 && bounds.x - offsetX >= 8) dx = -offsetX;
    if (bounds.y + bounds.height + dy > slideSize.height - 8 && bounds.y - offsetY >= 8) dy = -offsetY;
    const clamped = clampMoveDelta(bounds, dx, dy, slideSize);
    dx = round2(clamped.dx);
    dy = round2(clamped.dy);
  }
  const groupMap = new Map<string, string>();
  const mapGroup = (g: string | undefined): string | undefined => {
    if (!g) return undefined;
    let next = groupMap.get(g);
    if (!next) {
      next = groupIdGen();
      groupMap.set(g, next);
    }
    return next;
  };
  const prepCopy = <T extends { origin?: string; group?: string }>(copy: T, srcGroup?: string): T => {
    delete copy.origin;
    const nextGroup = mapGroup(srcGroup);
    if (nextGroup) copy.group = nextGroup;
    return copy;
  };
  const res = replaceMixed(
    strokes,
    objects,
    (s, id) => prepCopy({ ...s, id, points: translatePoints(s.points, dx, dy) }, s.group),
    (o, id) => prepCopy({ ...o, id, x: round2(o.x + dx), y: round2(o.y + dy) }, o.group),
    idGen
  );
  return {
    change: {
      added: res.change.added,
      removed: [],
      addedObjects: res.change.addedObjects,
      removedObjects: [],
    },
    ids: res.ids,
  };
}

function patchMixed(
  targetStrokes: readonly Stroke[],
  targetObjects: readonly SlideObject[],
  patch: Record<string, unknown>,
  idGen: () => string,
  allStrokes?: readonly Stroke[],
  allObjects?: readonly SlideObject[]
): StrokeTransformResult {
  return replaceMixed(
    targetStrokes,
    targetObjects,
    (s, id) => ({ ...s, id, origin: s.origin ?? s.id, ...patch }),
    (o, id) => ({ ...o, id, origin: o.origin ?? o.id, ...patch }),
    idGen,
    allStrokes,
    allObjects
  );
}

export function groupMixedItems(
  strokes: readonly Stroke[],
  objects: readonly SlideObject[],
  groupId: string = `grp-${generateStrokeId()}`,
  idGen: () => string = generateStrokeId
): StrokeTransformResult & { groupId: string } {
  return { ...patchMixed(strokes, objects, { group: groupId }, idGen), groupId };
}

export function ungroupMixedItems(
  strokes: readonly Stroke[],
  objects: readonly SlideObject[],
  idGen: () => string = generateStrokeId
): StrokeTransformResult {
  const hasGroup = (item: { group?: string }) =>
    typeof item.group === "string" && item.group.length > 0;
  return replaceMixed(
    strokes.filter(hasGroup),
    objects.filter(hasGroup),
    withoutGroup,
    withoutGroup,
    idGen,
    strokes,
    objects
  );
}

export function recolorMixedItems(
  strokes: readonly Stroke[],
  objects: readonly SlideObject[],
  color: string,
  idGen: () => string = generateStrokeId
): StrokeTransformResult {
  return patchMixed(
    strokes,
    objects.filter((o) => o.type === "text"),
    { color },
    idGen,
    strokes,
    objects
  );
}

export function deleteMixedItems(
  strokes: readonly Stroke[],
  objects: readonly SlideObject[]
): StrokeTransformResult {
  return {
    change: { added: [], removed: strokes.slice(), addedObjects: [], removedObjects: objects.slice() },
    ids: [],
  };
}

export function moveStrokes(
  strokes: readonly Stroke[],
  dx: number,
  dy: number,
  slideSize: { width: number; height: number },
  idGen: () => string = generateStrokeId
): StrokeTransformResult {
  return stripObjectChange(moveMixedItems(strokes, [], dx, dy, slideSize, idGen));
}

export function duplicateStrokes(
  strokes: readonly Stroke[],
  offsetX: number,
  offsetY: number,
  slideSize: { width: number; height: number },
  idGen: () => string = generateStrokeId,
  groupIdGen: () => string = () => `grp-${generateStrokeId()}`
): StrokeTransformResult {
  return stripObjectChange(
    duplicateMixedItems(strokes, [], offsetX, offsetY, slideSize, idGen, groupIdGen)
  );
}

export function groupStrokes(
  strokes: readonly Stroke[],
  groupId: string = `grp-${generateStrokeId()}`,
  idGen: () => string = generateStrokeId
): StrokeTransformResult & { groupId: string } {
  const res = groupMixedItems(strokes, [], groupId, idGen);
  return { ...stripObjectChange(res), groupId: res.groupId };
}

export function ungroupStrokes(
  strokes: readonly Stroke[],
  idGen: () => string = generateStrokeId
): StrokeTransformResult {
  return stripObjectChange(ungroupMixedItems(strokes, [], idGen));
}

export function recolorStrokes(
  strokes: readonly Stroke[],
  color: string,
  idGen: () => string = generateStrokeId
): StrokeTransformResult {
  return stripObjectChange(recolorMixedItems(strokes, [], color, idGen));
}

export function deleteStrokes(strokes: readonly Stroke[]): StrokeTransformResult {
  return { change: { added: [], removed: strokes.slice() }, ids: [] };
}

export function replaceObjectPreservingOrigin(
  original: SlideObject,
  updated: SlideObject,
  idGen: () => string = generateStrokeId
): StrokeTransformResult {
  const nextId = idGen();
  return {
    change: {
      added: [],
      removed: [],
      addedObjects: [{ ...updated, id: nextId, origin: original.origin ?? original.id }],
      removedObjects: [original],
    },
    ids: [nextId],
  };
}

export function setItemsZOrder(
  selectedStrokes: readonly Stroke[],
  selectedObjects: readonly SlideObject[],
  allStrokes: readonly Stroke[],
  allObjects: readonly SlideObject[],
  position: "front" | "back",
  idGen: () => string = generateStrokeId
): StrokeTransformResult {
  let minZ = 0;
  let maxZ = 0;
  for (const item of [...allStrokes, ...allObjects]) {
    const z = item.z ?? 0;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const z = position === "front" ? maxZ + 1 : minZ - 1;
  return patchMixed(selectedStrokes, selectedObjects, { z }, idGen);
}

export function moveItemsToLayer(
  selectedStrokes: readonly Stroke[],
  selectedObjects: readonly SlideObject[],
  targetLayerId: string,
  idGen: () => string = generateStrokeId
): StrokeTransformResult {
  return patchMixed(selectedStrokes, selectedObjects, { layer: targetLayerId }, idGen);
}
