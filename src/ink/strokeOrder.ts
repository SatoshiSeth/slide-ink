import type { DeckLayer, InkTool, SlideObject, Stroke } from "../contracts";
import { getDefaultLayerId, getLiveLayers } from "../deck/layers";
import { isDrawableInkTool } from "./strokeShape";

export type DrawableSlideItem =
  | { kind: "object"; object: SlideObject }
  | { kind: "stroke"; stroke: Stroke };

export interface LayerOrderInfo {
  orderById: ReadonlyMap<string, number>;
  defaultLayerId: string;
  defaultOrder: number;
  hiddenIds: ReadonlySet<string>;
}

interface OrderableFields {
  id: string;
  origin?: string;
  layer?: string;
  z?: number;
}

const compareStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const toolDrawKind = (tool: InkTool): number => (tool === "highlighter" ? 1 : 2);

export function itemOrderId(item: { id: string; origin?: string }): string {
  return item.origin && item.origin.length > 0 ? item.origin : item.id;
}

export function buildLayerOrderInfo(layers?: readonly DeckLayer[]): LayerOrderInfo {
  const orderById = new Map<string, number>();
  const hiddenIds = new Set<string>();
  for (const l of getLiveLayers(layers)) orderById.set(l.id, l.order);
  if (layers) {
    for (const l of layers) {
      if (l.hidden || l.deleted) hiddenIds.add(l.id);
      if (!orderById.has(l.id)) orderById.set(l.id, l.order);
    }
  }
  const defaultLayerId = getDefaultLayerId(layers);
  return { orderById, defaultLayerId, defaultOrder: orderById.get(defaultLayerId) ?? 0, hiddenIds };
}

function compareLayerKey(
  layerA: string | undefined,
  layerB: string | undefined,
  layerInfo?: LayerOrderInfo
): number {
  if (!layerInfo) return compareStr(layerA ?? "", layerB ?? "");
  const idA = layerA && layerA.length > 0 ? layerA : layerInfo.defaultLayerId;
  const idB = layerB && layerB.length > 0 ? layerB : layerInfo.defaultLayerId;
  if (idA === idB) return 0;
  const diff = (layerInfo.orderById.get(idA) ?? layerInfo.defaultOrder) -
    (layerInfo.orderById.get(idB) ?? layerInfo.defaultOrder);
  return diff !== 0 ? diff : compareStr(idA, idB);
}

function compareOrderable(
  a: OrderableFields,
  kindA: number,
  b: OrderableFields,
  kindB: number,
  layerInfo?: LayerOrderInfo
): number {
  const layerDiff = compareLayerKey(a.layer, b.layer, layerInfo);
  if (layerDiff !== 0) return layerDiff;
  const zDiff = (a.z ?? 0) - (b.z ?? 0);
  if (zDiff !== 0) return zDiff;
  if (kindA !== kindB) return kindA - kindB;
  const originDiff = compareStr(itemOrderId(a), itemOrderId(b));
  return originDiff !== 0 ? originDiff : compareStr(a.id, b.id);
}

export function compareStrokeDrawOrder(a: Stroke, b: Stroke, layerInfo?: LayerOrderInfo): number {
  return compareOrderable(a, toolDrawKind(a.tool), b, toolDrawKind(b.tool), layerInfo);
}

export function compareSlideItemDrawOrder(
  a: DrawableSlideItem,
  b: DrawableSlideItem,
  layerInfo?: LayerOrderInfo
): number {
  return compareOrderable(
    a.kind === "stroke" ? a.stroke : a.object,
    a.kind === "object" ? 0 : toolDrawKind(a.stroke.tool),
    b.kind === "stroke" ? b.stroke : b.object,
    b.kind === "object" ? 0 : toolDrawKind(b.stroke.tool),
    layerInfo
  );
}

function isDrawableSlideObject(obj: SlideObject): boolean {
  if (obj.width <= 0 || obj.height <= 0) return false;
  if (obj.type === "image") return typeof obj.file === "string" && obj.file.length > 0;
  return obj.type === "text" && typeof obj.text === "string";
}

function isHiddenByInfo(layer: string | undefined, layerInfo: LayerOrderInfo): boolean {
  return layerInfo.hiddenIds.has(layer && layer.length > 0 ? layer : layerInfo.defaultLayerId);
}

export function orderStrokesForDraw(
  strokes: readonly Stroke[],
  layers?: readonly DeckLayer[],
  excludeHidden = false
): Stroke[] {
  const layerInfo = layers && layers.length > 0 ? buildLayerOrderInfo(layers) : undefined;
  const drawable = strokes.filter(
    (s) => isDrawableInkTool(s.tool) && !(excludeHidden && layerInfo && isHiddenByInfo(s.layer, layerInfo))
  );
  return drawable.sort((a, b) => compareStrokeDrawOrder(a, b, layerInfo));
}

export function orderSlideItemsForDraw(
  strokes: readonly Stroke[],
  objects?: readonly SlideObject[],
  layers?: readonly DeckLayer[],
  excludeHidden = false
): DrawableSlideItem[] {
  const layerInfo = layers && layers.length > 0 ? buildLayerOrderInfo(layers) : undefined;
  const items: DrawableSlideItem[] = [];
  for (const s of strokes) {
    if (!isDrawableInkTool(s.tool)) continue;
    if (excludeHidden && layerInfo && isHiddenByInfo(s.layer, layerInfo)) continue;
    items.push({ kind: "stroke", stroke: s });
  }
  if (objects) {
    for (const o of objects) {
      if (!isDrawableSlideObject(o)) continue;
      if (excludeHidden && layerInfo && isHiddenByInfo(o.layer, layerInfo)) continue;
      items.push({ kind: "object", object: o });
    }
  }
  return items.sort((a, b) => compareSlideItemDrawOrder(a, b, layerInfo));
}
