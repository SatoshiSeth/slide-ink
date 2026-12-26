import { POINT_STRIDE, type SlideInk, type SlideObject, type SlideSize, type Stroke } from "../contracts";
import { clamp, isFiniteNumber, isNonEmptyString } from "../util/numbers";
import {
  compareStrings,
  copyExtraFields,
  extraFieldsEqual,
  isPositiveFinite,
  isRecord,
  parseJsonObject,
} from "./deckUtil";
import { generateStrokeId } from "./id";

const KNOWN_KEYS = new Set(["version", "slide", "size", "strokes", "objects", "deleted"]);
const MIN_OPACITY = 0.05;
const MAX_OPACITY = 1;
const KNOWN_TOOLS = new Set<unknown>(["pen", "pencil", "highlighter"]);
const KNOWN_FONTS = new Set<unknown>(["sans", "serif", "mono"]);
const KNOWN_ALIGNS = new Set<unknown>(["left", "center", "right"]);

type FieldKind = "opacity" | "nonEmptyString" | "finiteNumber" | "align";
type FieldRule = readonly [string, FieldKind];

const STROKE_RULES: readonly FieldRule[] = [
  ["opacity", "opacity"],
  ["group", "nonEmptyString"],
  ["origin", "nonEmptyString"],
  ["layer", "nonEmptyString"],
  ["z", "finiteNumber"],
];
const OBJECT_RULES: readonly FieldRule[] = [...STROKE_RULES, ["rotation", "finiteNumber"]];
const TEXT_RULES: readonly FieldRule[] = [
  ...OBJECT_RULES,
  ["background", "nonEmptyString"],
  ["align", "align"],
];

const idOf = <T extends { id: string }>(item: T): string => item.id;
const selfKey = (value: string): string => value;

export const compareIds = compareStrings;

export function createEmptySlideInk(slide: number, size: SlideSize): SlideInk {
  return { version: 1, slide, size: { width: size.width, height: size.height }, strokes: [], deleted: [] };
}

function isValidSize(value: unknown): value is SlideSize {
  return isRecord(value) && isPositiveFinite(value.width) && isPositiveFinite(value.height);
}

function isValidStroke(value: unknown): value is Stroke {
  if (!isRecord(value) || !isNonEmptyString(value.id) || !isNonEmptyString(value.tool)) return false;
  if (!KNOWN_TOOLS.has(value.tool)) return true;
  return (
    isNonEmptyString(value.color) &&
    isPositiveFinite(value.width) &&
    typeof value.pressure === "boolean" &&
    Array.isArray(value.points) &&
    value.points.length % POINT_STRIDE === 0 &&
    value.points.every(isFiniteNumber)
  );
}

function isValidSlideObject(value: unknown): value is SlideObject {
  if (!isRecord(value) || !isNonEmptyString(value.id)) return false;
  if (value.type !== "image" && value.type !== "text") return true;
  if (
    !isFiniteNumber(value.x) ||
    !isFiniteNumber(value.y) ||
    !isPositiveFinite(value.width) ||
    !isPositiveFinite(value.height)
  ) {
    return false;
  }
  if (value.type === "image") return isNonEmptyString(value.file);
  return (
    typeof value.text === "string" &&
    KNOWN_FONTS.has(value.font) &&
    isPositiveFinite(value.size) &&
    isNonEmptyString(value.color)
  );
}

function sanitizeOptionalFields<T>(item: T, rules: readonly FieldRule[]): { item: T; changed: boolean } {
  const rec = item as unknown as Record<string, unknown>;
  let copy: Record<string, unknown> | null = null;

  for (const [key, kind] of rules) {
    if (!(key in rec)) continue;
    const val = rec[key];
    if (kind === "opacity") {
      if (!isFiniteNumber(val)) {
        copy ??= { ...rec };
        delete copy[key];
      } else if (val < MIN_OPACITY || val > MAX_OPACITY) {
        copy ??= { ...rec };
        copy[key] = clamp(val, MIN_OPACITY, MAX_OPACITY);
      }
    } else if (
      (kind === "nonEmptyString" && !isNonEmptyString(val)) ||
      (kind === "finiteNumber" && !isFiniteNumber(val)) ||
      (kind === "align" && !KNOWN_ALIGNS.has(val))
    ) {
      copy ??= { ...rec };
      delete copy[key];
    }
  }
  return copy ? { item: copy as unknown as T, changed: true } : { item, changed: false };
}

export function hasExtraSlideInkFields(ink: SlideInk): boolean {
  const rec = ink as unknown as Record<string, unknown>;
  return Object.keys(rec).some((key) => !KNOWN_KEYS.has(key) && rec[key] !== undefined);
}

function isStrictlySorted<T>(list: readonly T[], keyOf: (item: T) => string): boolean {
  for (let i = 1; i < list.length; i++) {
    if (keyOf(list[i - 1]!) >= keyOf(list[i]!)) return false;
  }
  return true;
}

function normalizeSorted<T>(list: readonly T[], keyOf: (item: T) => string): T[] {
  if (list.length <= 1 || isStrictlySorted(list, keyOf)) return list.slice();
  const sorted = list.slice().sort((a, b) => compareIds(keyOf(a), keyOf(b)));
  return sorted.filter((item, i) => i === 0 || keyOf(item) !== keyOf(sorted[i - 1]!));
}

function mergeSorted<T>(
  a: readonly T[],
  b: readonly T[],
  keyOf: (item: T) => string,
  deleted?: readonly string[],
): T[] {
  if (!deleted?.length && a.length === 0) return normalizeSorted(b, keyOf);
  if (!deleted?.length && b.length === 0) return normalizeSorted(a, keyOf);
  const left = isStrictlySorted(a, keyOf) ? a : normalizeSorted(a, keyOf);
  const right = isStrictlySorted(b, keyOf) ? b : normalizeSorted(b, keyOf);
  const out: T[] = [];
  let i = 0;
  let j = 0;
  let d = 0;
  const keep = (item: T): void => {
    if (deleted) {
      const k = keyOf(item);
      while (d < deleted.length && deleted[d]! < k) d++;
      if (d < deleted.length && deleted[d] === k) return;
    }
    out.push(item);
  };
  while (i < left.length && j < right.length) {
    const lk = keyOf(left[i]!);
    const rk = keyOf(right[j]!);
    if (lk === rk) {
      keep(left[i++]!);
      j++;
    } else if (lk < rk) {
      keep(left[i++]!);
    } else {
      keep(right[j++]!);
    }
  }
  while (i < left.length) keep(left[i++]!);
  while (j < right.length) keep(right[j++]!);
  return out;
}

function binarySearchId(sorted: readonly string[], target: string): boolean {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const val = sorted[mid]!;
    if (val === target) return true;
    if (val < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

export function cloneStroke(stroke: Stroke, nextId?: string): Stroke {
  return nextId === undefined || nextId === stroke.id ? stroke : { ...stroke, id: nextId };
}

function cloneItemsWithNewIds<T extends { id: string; origin?: string }>(
  items: readonly T[],
  idGen: () => string,
): T[] {
  return items.map((item) => ({ ...item, id: idGen(), origin: item.origin ?? item.id }));
}

export function cloneStrokesWithNewIds(
  strokes: readonly Stroke[],
  idGen: () => string = generateStrokeId,
): Stroke[] {
  return cloneItemsWithNewIds(strokes, idGen);
}

export function cloneObjectsWithNewIds(
  objects: readonly SlideObject[],
  idGen: () => string = generateStrokeId,
): SlideObject[] {
  return cloneItemsWithNewIds(objects, idGen);
}

function parseItemList<T extends { id: string }>(
  rawList: readonly unknown[],
  validate: (value: unknown) => value is T,
  rulesFor: (item: T) => readonly FieldRule[],
  deleted: readonly string[],
): { items: T[]; normalized: boolean } | null {
  let sanitized: T[] | null = null;
  for (let i = 0; i < rawList.length; i++) {
    const entry = rawList[i];
    if (!validate(entry)) return null;
    const { item, changed } = sanitizeOptionalFields(entry, rulesFor(entry));
    if (changed) sanitized ??= (rawList as T[]).slice(0, i);
    if (sanitized) sanitized.push(item);
  }
  const clean = sanitized ?? (rawList as T[]);
  const wasSorted = isStrictlySorted(clean, idOf);
  const sorted = wasSorted ? clean : normalizeSorted(clean, idOf);
  const items = deleted.length === 0 ? sorted : mergeSorted(sorted, [], idOf, deleted);
  return {
    items,
    normalized: Boolean(sanitized) || !wasSorted || items.length !== sorted.length,
  };
}

export function parseSlideInkWithMeta(raw: string): { ink: SlideInk; wasNormalized: boolean } | null {
  const obj = parseJsonObject(raw);
  if (!obj || obj.version !== 1) return null;
  if (typeof obj.slide !== "number" || !Number.isInteger(obj.slide) || obj.slide < 1) return null;
  if (!isValidSize(obj.size) || !Array.isArray(obj.strokes) || !Array.isArray(obj.deleted)) return null;
  if (!obj.deleted.every(isNonEmptyString)) return null;

  const rawDeleted = obj.deleted;
  const deletedSorted = isStrictlySorted(rawDeleted, selfKey);
  const deleted = deletedSorted ? rawDeleted : normalizeSorted(rawDeleted, selfKey);

  const strokesRes = parseItemList(obj.strokes, isValidStroke, () => STROKE_RULES, deleted);
  if (!strokesRes) return null;

  let objects: SlideObject[] | undefined;
  let objectsNormalized = false;
  if (obj.objects !== undefined) {
    if (!Array.isArray(obj.objects)) return null;
    const objectsRes = parseItemList(
      obj.objects,
      isValidSlideObject,
      (item) => (item.type === "text" ? TEXT_RULES : OBJECT_RULES),
      deleted,
    );
    if (!objectsRes) return null;
    objects = objectsRes.items;
    objectsNormalized = objectsRes.normalized;
  }

  const ink: SlideInk = {
    version: 1,
    slide: obj.slide,
    size: { width: obj.size.width, height: obj.size.height },
    strokes: strokesRes.items,
    deleted,
  };
  if (objects !== undefined) ink.objects = objects;
  copyExtraFields(ink as unknown as Record<string, unknown>, obj, KNOWN_KEYS);
  return { ink, wasNormalized: strokesRes.normalized || objectsNormalized || !deletedSorted };
}

export function parseSlideInk(raw: string): SlideInk | null {
  return parseSlideInkWithMeta(raw)?.ink ?? null;
}

export function mergeSlideInk(a: SlideInk, b: SlideInk): SlideInk {
  const deleted = mergeSorted(a.deleted, b.deleted, selfKey);
  const size = isValidSize(a.size) ? a.size : b.size;
  const merged: SlideInk = {
    version: 1,
    slide: a.slide,
    size: { width: size.width, height: size.height },
    strokes: mergeSorted(a.strokes, b.strokes, idOf, deleted),
    deleted,
  };
  if (a.objects !== undefined || b.objects !== undefined) {
    merged.objects = mergeSorted(a.objects ?? [], b.objects ?? [], idOf, deleted);
  }
  const target = merged as unknown as Record<string, unknown>;
  copyExtraFields(target, a as unknown as Record<string, unknown>, KNOWN_KEYS);
  copyExtraFields(target, b as unknown as Record<string, unknown>, KNOWN_KEYS);
  return merged;
}

export function mergeManySlideInk(items: readonly SlideInk[]): SlideInk {
  const first = items[0];
  if (!first) throw new Error("Cannot merge an empty list of slide ink objects");
  let acc = mergeSlideInk(first, first);
  for (let i = 1; i < items.length; i++) {
    const next = items[i];
    if (next) acc = mergeSlideInk(acc, next);
  }
  return acc;
}

function buildUpdatedSlideInk(
  current: SlideInk,
  strokes: Stroke[],
  deleted: string[],
  objects?: SlideObject[],
): SlideInk {
  const next: SlideInk = { version: 1, slide: current.slide, size: current.size, strokes, deleted };
  if (objects !== undefined) {
    next.objects = objects;
  } else if (current.objects !== undefined) {
    next.objects =
      deleted === current.deleted ? current.objects : mergeSorted(current.objects, [], idOf, deleted);
  }
  copyExtraFields(
    next as unknown as Record<string, unknown>,
    current as unknown as Record<string, unknown>,
    KNOWN_KEYS,
  );
  return next;
}

export function applyLocalChange(
  current: SlideInk,
  added: readonly Stroke[],
  removed: readonly Stroke[],
  addedObjects: readonly SlideObject[] = [],
  removedObjects: readonly SlideObject[] = [],
): SlideInk {
  const hasObjectDelta = addedObjects.length > 0 || removedObjects.length > 0;

  if (!hasObjectDelta && removed.length === 0 && added.length === 1) {
    const stroke = added[0]!;
    const currentDeleted = current.deleted;
    if (
      currentDeleted.length > 0 &&
      (isStrictlySorted(currentDeleted, selfKey)
        ? binarySearchId(currentDeleted, stroke.id)
        : currentDeleted.includes(stroke.id))
    ) {
      return current;
    }

    const prevStrokes = current.strokes;
    if (prevStrokes.length === 0) return buildUpdatedSlideInk(current, [stroke], currentDeleted);
    if (prevStrokes.at(-1)!.id < stroke.id) {
      return buildUpdatedSlideInk(current, [...prevStrokes, stroke], currentDeleted);
    }

    if (isStrictlySorted(prevStrokes, idOf)) {
      let lo = 0;
      let hi = prevStrokes.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const midId = prevStrokes[mid]!.id;
        if (midId === stroke.id) return current;
        if (midId < stroke.id) lo = mid + 1;
        else hi = mid;
      }
      const nextStrokes = prevStrokes.slice();
      nextStrokes.splice(lo, 0, stroke);
      return buildUpdatedSlideInk(current, nextStrokes, currentDeleted);
    }
  }

  const removedIds = [...removed.map(idOf), ...removedObjects.map(idOf)];
  let deleted: string[];
  if (removedIds.length > 0) {
    deleted = mergeSorted(current.deleted, removedIds, selfKey);
  } else if (isStrictlySorted(current.deleted, selfKey)) {
    deleted = current.deleted;
  } else {
    deleted = normalizeSorted(current.deleted, selfKey);
  }

  const strokes =
    added.length === 0 && removed.length === 0 && deleted === current.deleted
      ? current.strokes
      : mergeSorted(current.strokes, added, idOf, deleted);
  const nextObjects =
    hasObjectDelta || current.objects !== undefined
      ? mergeSorted(current.objects ?? [], addedObjects, idOf, deleted)
      : undefined;
  return buildUpdatedSlideInk(current, strokes, deleted, nextObjects);
}

export function serializeSlideInk(ink: SlideInk): string {
  return JSON.stringify(ink);
}

function listsHaveSameIds<T extends { id: string }>(
  a: readonly T[] | undefined,
  b: readonly T[] | undefined,
): boolean {
  if (a === b) return true;
  const la = a?.length ?? 0;
  if (la !== (b?.length ?? 0)) return false;
  if (!a || !b) return true;
  return a.every((item, i) => item.id === b[i]?.id);
}

export function strokeListsHaveSameIds(a: readonly Stroke[], b: readonly Stroke[]): boolean {
  return listsHaveSameIds(a, b);
}

export function objectListsHaveSameIds(
  a: readonly SlideObject[] | undefined,
  b: readonly SlideObject[] | undefined,
): boolean {
  return listsHaveSameIds(a, b);
}

export function slideInkEquals(a: SlideInk, b: SlideInk): boolean {
  if (a === b) return true;
  if (
    a.slide !== b.slide ||
    a.deleted.length !== b.deleted.length ||
    (a.objects === undefined) !== (b.objects === undefined) ||
    !listsHaveSameIds(a.strokes, b.strokes) ||
    !listsHaveSameIds(a.objects, b.objects) ||
    a.deleted.some((id, i) => id !== b.deleted[i])
  ) {
    return false;
  }
  return extraFieldsEqual(
    a as unknown as Record<string, unknown>,
    b as unknown as Record<string, unknown>,
    KNOWN_KEYS,
  );
}
