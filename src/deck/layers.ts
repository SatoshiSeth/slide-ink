import type { DeckLayer, DeckLayersFile } from "../contracts";
import { isFiniteNumber, isNonEmptyString } from "../util/numbers";
import {
  compareStrings,
  copyExtraFields,
  extraFieldsEqual,
  isRecord,
  parseJsonObject,
} from "./deckUtil";
import { generateStrokeId } from "./id";

export const DEFAULT_LAYER_ID = "layer-1";
const KNOWN_KEYS = new Set(["version", "layers"]);

export function createDefaultLayer(updatedAt = 0): DeckLayer {
  return { id: DEFAULT_LAYER_ID, name: "Layer 1", order: 0, hidden: false, locked: false, updatedAt };
}

export function createDefaultDeckLayers(updatedAt = 0): DeckLayersFile {
  return { version: 1, layers: [createDefaultLayer(updatedAt)] };
}

export function generateLayerId(nowMs = Date.now()): string {
  return `layer-${generateStrokeId(nowMs)}`;
}

function isValidLayer(value: unknown): value is DeckLayer {
  return (
    isRecord(value) &&
    isNonEmptyString(value.id) &&
    typeof value.name === "string" &&
    isFiniteNumber(value.order) &&
    typeof value.hidden === "boolean" &&
    typeof value.locked === "boolean" &&
    (value.deleted === undefined || typeof value.deleted === "boolean") &&
    isFiniteNumber(value.updatedAt)
  );
}

function sanitizeLayer(layer: DeckLayer): { layer: DeckLayer; changed: boolean } {
  const nextName = layer.name.trim().length > 0 ? layer.name : "Layer";
  if (nextName === layer.name && layer.deleted !== false) return { layer, changed: false };
  const copy: Record<string, unknown> = { ...(layer as unknown as Record<string, unknown>), name: nextName };
  if (copy.deleted === false) delete copy.deleted;
  return { layer: copy as unknown as DeckLayer, changed: true };
}

function pickNewerLayer(a: DeckLayer, b: DeckLayer): DeckLayer {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
  const aDel = Boolean(a.deleted);
  if (aDel !== Boolean(b.deleted)) return aDel ? a : b;
  return JSON.stringify(a) >= JSON.stringify(b) ? a : b;
}

function compareLayerCanonical(a: DeckLayer, b: DeckLayer): number {
  const aDel = Boolean(a.deleted);
  if (aDel !== Boolean(b.deleted)) return aDel ? 1 : -1;
  return a.order !== b.order ? a.order - b.order : compareStrings(a.id, b.id);
}

function normalizeLayersList(layers: readonly DeckLayer[]): { layers: DeckLayer[]; changed: boolean } {
  const byId = new Map<string, DeckLayer>();
  let changed = false;
  for (const raw of layers) {
    const { layer, changed: itemChanged } = sanitizeLayer(raw);
    if (itemChanged) changed = true;
    const existing = byId.get(layer.id);
    if (existing) changed = true;
    byId.set(layer.id, existing ? pickNewerLayer(existing, layer) : layer);
  }
  const sorted = Array.from(byId.values()).sort(compareLayerCanonical);
  if (!changed) {
    changed = sorted.length !== layers.length || sorted.some((layer, i) => layer !== layers[i]);
  }
  return { layers: sorted, changed };
}

export function parseDeckLayersWithMeta(
  raw: string,
): { file: DeckLayersFile; wasNormalized: boolean } | null {
  const obj = parseJsonObject(raw);
  if (!obj || obj.version !== 1 || !Array.isArray(obj.layers) || !obj.layers.every(isValidLayer)) return null;
  const { layers, changed } = normalizeLayersList(obj.layers);
  const file: DeckLayersFile = { version: 1, layers };
  copyExtraFields(file as unknown as Record<string, unknown>, obj, KNOWN_KEYS);
  return { file, wasNormalized: changed };
}

export function mergeDeckLayers(a: DeckLayersFile, b: DeckLayersFile): DeckLayersFile {
  const byId = new Map<string, DeckLayer>();
  for (const layer of [...a.layers, ...b.layers]) {
    const existing = byId.get(layer.id);
    byId.set(layer.id, existing ? pickNewerLayer(existing, layer) : layer);
  }
  const merged: DeckLayersFile = {
    version: 1,
    layers: Array.from(byId.values()).sort(compareLayerCanonical),
  };
  const target = merged as unknown as Record<string, unknown>;
  copyExtraFields(target, a as unknown as Record<string, unknown>, KNOWN_KEYS);
  copyExtraFields(target, b as unknown as Record<string, unknown>, KNOWN_KEYS);
  return merged;
}

export function mergeManyDeckLayers(items: readonly DeckLayersFile[]): DeckLayersFile {
  const first = items[0];
  if (!first) return createDefaultDeckLayers(0);
  let acc: DeckLayersFile = { version: 1, layers: normalizeLayersList(first.layers).layers };
  copyExtraFields(
    acc as unknown as Record<string, unknown>,
    first as unknown as Record<string, unknown>,
    KNOWN_KEYS,
  );
  for (let i = 1; i < items.length; i++) {
    if (items[i]) acc = mergeDeckLayers(acc, items[i]!);
  }
  return acc;
}

export function serializeDeckLayers(file: DeckLayersFile): string {
  return JSON.stringify(file);
}

export function deckLayersEquals(a: DeckLayersFile, b: DeckLayersFile): boolean {
  if (a === b) return true;
  if (a.layers.length !== b.layers.length) return false;
  for (let i = 0; i < a.layers.length; i++) {
    const la = a.layers[i]!;
    const lb = b.layers[i]!;
    if (Boolean(la.deleted) !== Boolean(lb.deleted) || JSON.stringify(la) !== JSON.stringify(lb)) {
      return false;
    }
  }
  return extraFieldsEqual(
    a as unknown as Record<string, unknown>,
    b as unknown as Record<string, unknown>,
    KNOWN_KEYS,
  );
}

export function getLiveLayers(layers?: readonly DeckLayer[]): DeckLayer[] {
  const live = layers?.filter((l) => !l.deleted) ?? [];
  return live.length > 0 ? live.sort(compareLayerCanonical) : [createDefaultLayer(0)];
}

export function getDefaultLayerId(layers?: readonly DeckLayer[]): string {
  const live = getLiveLayers(layers);
  return live.some((l) => l.id === DEFAULT_LAYER_ID) ? DEFAULT_LAYER_ID : (live[0]?.id ?? DEFAULT_LAYER_ID);
}

export function pickDrawableLayerId(
  layers: readonly DeckLayer[] | undefined,
  preferredId: string,
): string {
  const drawable = getLiveLayers(layers).filter((l) => !l.hidden && !l.locked);
  return drawable.some((l) => l.id === preferredId) ? preferredId : (drawable.at(-1)?.id ?? preferredId);
}

export function resolveItemLayerId(
  layerId: string | undefined,
  layers?: readonly DeckLayer[],
): string {
  return layerId && layerId.length > 0 ? layerId : getDefaultLayerId(layers);
}

export function findLayerById(
  layers: readonly DeckLayer[] | undefined,
  layerId: string | undefined,
): DeckLayer | null {
  if (!layers?.length) return null;
  const resolved = resolveItemLayerId(layerId, layers);
  return layers.find((l) => l.id === resolved) ?? null;
}

export function isItemLayerHidden(
  layerId: string | undefined,
  layers?: readonly DeckLayer[],
): boolean {
  const layer = findLayerById(layers, layerId);
  return Boolean(layer && (layer.hidden || layer.deleted));
}

export function isItemLayerLocked(
  layerId: string | undefined,
  layers?: readonly DeckLayer[],
): boolean {
  const layer = findLayerById(layers, layerId);
  return Boolean(layer && (layer.locked || layer.deleted));
}

function nextTimestamp(existing: readonly DeckLayer[], nowMs: number): number {
  return existing.reduce((max, l) => (l.updatedAt >= max ? l.updatedAt + 1 : max), nowMs);
}

function withSortedLayers(file: DeckLayersFile, layers: DeckLayer[]): DeckLayersFile {
  return { ...file, version: 1, layers: layers.sort(compareLayerCanonical) };
}

function setLayerField<K extends "name" | "hidden" | "locked" | "deleted">(
  file: DeckLayersFile,
  layerId: string,
  field: K,
  value: DeckLayer[K],
  nowMs: number,
  skipUnchanged = true,
): DeckLayersFile {
  const ts = nextTimestamp(file.layers, nowMs);
  let found = false;
  const nextLayers = file.layers.map((l) => {
    if (l.id !== layerId) return l;
    found = true;
    return skipUnchanged && l[field] === value ? l : { ...l, [field]: value, updatedAt: ts };
  });
  return found ? withSortedLayers(file, nextLayers) : file;
}

export function addLayer(
  file: DeckLayersFile,
  name?: string,
  nowMs = Date.now(),
): { file: DeckLayersFile; layer: DeckLayer } {
  const live = getLiveLayers(file.layers);
  const ts = nextTimestamp(file.layers, nowMs);
  const maxOrder = live.reduce((max, l) => Math.max(max, l.order), -1);
  let resolvedName = name?.trim() ?? "";
  if (!resolvedName) {
    const used = new Set(live.map((l) => l.name.trim().toLowerCase()));
    let idx = live.length + 1;
    while (used.has(`layer ${idx}`)) idx++;
    resolvedName = `Layer ${idx}`;
  }
  const layer: DeckLayer = {
    id: generateLayerId(nowMs),
    name: resolvedName,
    order: maxOrder + 1,
    hidden: false,
    locked: false,
    updatedAt: ts,
  };
  return { file: withSortedLayers(file, [...file.layers, layer]), layer };
}

export function renameLayer(
  file: DeckLayersFile,
  layerId: string,
  name: string,
  nowMs = Date.now(),
): DeckLayersFile {
  const trimmed = name.trim();
  return trimmed ? setLayerField(file, layerId, "name", trimmed, nowMs) : file;
}

export function setLayerHidden(
  file: DeckLayersFile,
  layerId: string,
  hidden: boolean,
  nowMs = Date.now(),
): DeckLayersFile {
  return setLayerField(file, layerId, "hidden", hidden, nowMs);
}

export function setLayerLocked(
  file: DeckLayersFile,
  layerId: string,
  locked: boolean,
  nowMs = Date.now(),
): DeckLayersFile {
  return setLayerField(file, layerId, "locked", locked, nowMs);
}

export function reorderLayer(
  file: DeckLayersFile,
  layerId: string,
  direction: "up" | "down",
  nowMs = Date.now(),
): DeckLayersFile {
  const live = getLiveLayers(file.layers);
  const idx = live.findIndex((l) => l.id === layerId);
  const swapIdx = direction === "up" ? idx + 1 : idx - 1;
  if (idx < 0 || swapIdx < 0 || swapIdx >= live.length) return file;
  const nextLive = live.slice();
  [nextLive[idx], nextLive[swapIdx]] = [nextLive[swapIdx]!, nextLive[idx]!];
  const ts = nextTimestamp(file.layers, nowMs);
  const orderById = new Map(nextLive.map((l, i) => [l.id, i]));
  const nextLayers = file.layers.map((l) => {
    const nextOrder = orderById.get(l.id);
    return nextOrder === undefined || nextOrder === l.order ? l : { ...l, order: nextOrder, updatedAt: ts };
  });
  return withSortedLayers(file, nextLayers);
}

export function deleteLayer(file: DeckLayersFile, layerId: string, nowMs = Date.now()): DeckLayersFile {
  return getLiveLayers(file.layers).length > 1
    ? setLayerField(file, layerId, "deleted", true, nowMs, false)
    : file;
}

export function restoreLayer(file: DeckLayersFile, layer: DeckLayer, nowMs = Date.now()): DeckLayersFile {
  const restored: DeckLayer = { ...layer, updatedAt: nextTimestamp(file.layers, nowMs) };
  delete restored.deleted;
  const exists = file.layers.some((l) => l.id === layer.id);
  const nextLayers = exists
    ? file.layers.map((l) => (l.id === layer.id ? restored : l))
    : [...file.layers, restored];
  return withSortedLayers(file, nextLayers);
}
