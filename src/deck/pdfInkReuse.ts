import type { SlideSize, SlideTextBox } from "../contracts";
import type { DrawableSlideItem } from "../ink/strokeOrder";
import { resolveStandardFont } from "../ink/textLayout";
import type { LocalStorageAdapter } from "../report/activityLog";
import { isFiniteNumber, isNonEmptyString } from "../util/numbers";
import { isRecord } from "./deckUtil";
import { textBoxRenderKey, type PdfBox, type PreparedObjectAssets } from "./exportPdf";
import { computePdfSha256Hex } from "./id";

export const PDF_INK_REUSE_FORMAT = 1;
export const PDF_INK_REUSE_STORAGE_KEY = "slide-ink:pdf-ink-reuse";
export const MAX_REUSE_DECKS = 12;
export const MAX_STORED_REUSE_CHARS = 600_000;
export const YIELD_SLICE_MS = 12;

const UTF8_ENCODER = new TextEncoder();
const STREAM_PREFIX = UTF8_ENCODER.encode("\nstream\n");
const STREAM_SUFFIX = UTF8_ENCODER.encode("\nendstream");
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const CATEGORY_RANK: Readonly<Record<string, number>> = {
  ExtGState: 0,
  XObject: 1,
  Font: 2,
  Pattern: 3,
  ColorSpace: 4,
};

export type PdfInkReuseResource =
  | {
      category: "ExtGState";
      name: string;
      ca?: number;
      CA?: number;
      BM?: string;
    }
  | { category: "XObject"; name: string; kind: "image"; key: string }
  | { category: "XObject"; name: string; kind: "textImage"; key: string }
  | { category: "Font"; name: string; font: string }
  | { category: "Pattern"; name: string; kind: "pencilPattern" }
  | { category: "ColorSpace"; name: string; kind: "pencilColorSpace" };

export interface PdfInkReuseSlideEntry {
  slideKey: string;
  offset: number;
  length: number;
  resources: PdfInkReuseResource[];
}

export interface PdfInkReuseTable {
  format: number;
  fileHash: string;
  slides: Record<string, PdfInkReuseSlideEntry>;
}

export function canonicalDrawableItem(
  item: DrawableSlideItem,
  availableImages?: ReadonlySet<string>,
): unknown[] {
  if (item.kind === "stroke") {
    const s = item.stroke;
    return [
      s.id,
      s.tool,
      s.color,
      s.width,
      s.pressure,
      s.opacity ?? null,
      s.layer ?? null,
      s.z ?? null,
      s.points,
    ];
  }
  const o = item.object;
  const base: unknown[] = [
    "object",
    o.type,
    o.id,
    o.origin ?? null,
    o.x,
    o.y,
    o.width,
    o.height,
    o.rotation ?? null,
    o.opacity ?? null,
    o.layer ?? null,
    o.z ?? null,
  ];
  if (o.type === "image") return [...base, o.file, availableImages?.has(o.file) ? 1 : 0];
  return [
    ...base,
    o.text,
    o.font,
    o.size,
    o.color,
    o.bold ? 1 : 0,
    o.italic ? 1 : 0,
    o.underline ? 1 : 0,
    o.bullets ? 1 : 0,
    o.align ?? "left",
    o.background ?? null,
  ];
}

function canonicalSlideKeyItem(
  item: DrawableSlideItem,
  assets: PreparedObjectAssets,
  imageKeys: ReadonlySet<string>,
): unknown[] {
  const base = canonicalDrawableItem(item, imageKeys);
  if (item.kind === "object" && item.object.type === "text") {
    const box: SlideTextBox = item.object;
    const fontKey = String(resolveStandardFont(box.font, box.bold, box.italic));
    base.push(assets.textImages.has(textBoxRenderKey(box)) ? 1 : 0, assets.fonts.has(fontKey) ? 1 : 0);
  }
  return base;
}

export async function computeSlideReuseKey(input: {
  cropBox: PdfBox;
  rotation: number;
  scaleX: number;
  scaleY: number;
  slideSize: SlideSize;
  ordered: readonly DrawableSlideItem[];
  assets: PreparedObjectAssets;
  imageKeys: ReadonlySet<string>;
}): Promise<string> {
  const payload = [
    PDF_INK_REUSE_FORMAT,
    input.cropBox.x,
    input.cropBox.y,
    input.cropBox.width,
    input.cropBox.height,
    input.rotation,
    input.scaleX,
    input.scaleY,
    input.slideSize.width,
    input.slideSize.height,
    input.ordered.map((item) => canonicalSlideKeyItem(item, input.assets, input.imageKeys)),
  ];
  return (await computePdfSha256Hex(UTF8_ENCODER.encode(JSON.stringify(payload)))).slice(0, 32);
}

function parseReuseResource(raw: unknown): PdfInkReuseResource | null {
  if (!isRecord(raw) || !isNonEmptyString(raw.name) || !isNonEmptyString(raw.category)) return null;
  if (raw.category === "ExtGState") {
    const out: Extract<PdfInkReuseResource, { category: "ExtGState" }> = {
      category: "ExtGState",
      name: raw.name,
    };
    if (raw.ca !== undefined) {
      if (!isFiniteNumber(raw.ca)) return null;
      out.ca = raw.ca;
    }
    if (raw.CA !== undefined) {
      if (!isFiniteNumber(raw.CA)) return null;
      out.CA = raw.CA;
    }
    if (raw.BM !== undefined) {
      if (!isNonEmptyString(raw.BM)) return null;
      out.BM = raw.BM;
    }
    return out;
  }
  if (raw.category === "XObject") {
    if ((raw.kind !== "image" && raw.kind !== "textImage") || !isNonEmptyString(raw.key)) return null;
    return { category: "XObject", name: raw.name, kind: raw.kind, key: raw.key };
  }
  if (raw.category === "Font") {
    if (!isNonEmptyString(raw.font)) return null;
    return { category: "Font", name: raw.name, font: raw.font };
  }
  if (raw.category === "Pattern" && raw.kind === "pencilPattern") {
    return { category: "Pattern", name: raw.name, kind: "pencilPattern" };
  }
  if (raw.category === "ColorSpace" && raw.kind === "pencilColorSpace") {
    return { category: "ColorSpace", name: raw.name, kind: "pencilColorSpace" };
  }
  return null;
}

function parseReuseSlideEntry(raw: unknown): PdfInkReuseSlideEntry | null {
  if (!isRecord(raw) || !isNonEmptyString(raw.slideKey)) return null;
  if (!Number.isInteger(raw.offset) || (raw.offset as number) < 0) return null;
  if (!Number.isInteger(raw.length) || (raw.length as number) < 0) return null;
  if (!Array.isArray(raw.resources)) return null;
  const resources: PdfInkReuseResource[] = [];
  let prevRank = -1;
  for (const item of raw.resources) {
    const parsed = parseReuseResource(item);
    if (!parsed) return null;
    const rank = CATEGORY_RANK[parsed.category];
    if (rank === undefined || rank < prevRank) return null;
    prevRank = rank;
    resources.push(parsed);
  }
  return {
    slideKey: raw.slideKey,
    offset: raw.offset as number,
    length: raw.length as number,
    resources,
  };
}

export function parseReuseTable(raw: unknown): PdfInkReuseTable | null {
  if (!isRecord(raw)) return null;
  if (raw.format !== PDF_INK_REUSE_FORMAT) return null;
  if (typeof raw.fileHash !== "string" || !SHA256_HEX_RE.test(raw.fileHash)) return null;
  if (!isRecord(raw.slides)) return null;
  const slides: Record<string, PdfInkReuseSlideEntry> = {};
  for (const [key, val] of Object.entries(raw.slides)) {
    const entry = parseReuseSlideEntry(val);
    if (!entry) return null;
    slides[key] = entry;
  }
  return { format: PDF_INK_REUSE_FORMAT, fileHash: raw.fileHash, slides };
}

function matchesBytesAt(haystack: Uint8Array, offset: number, needle: Uint8Array): boolean {
  for (let i = 0; i < needle.byteLength; i++) {
    if (haystack[offset + i] !== needle[i]) return false;
  }
  return true;
}

export function extractVerifiedStreamBytes(
  pdfBytes: Uint8Array,
  offset: number,
  length: number,
): Uint8Array | null {
  if (!Number.isInteger(offset) || !Number.isInteger(length)) return null;
  if (offset < STREAM_PREFIX.byteLength || length < 0) return null;
  if (offset + length + STREAM_SUFFIX.byteLength > pdfBytes.byteLength) return null;
  if (!matchesBytesAt(pdfBytes, offset - STREAM_PREFIX.byteLength, STREAM_PREFIX)) return null;
  if (!matchesBytesAt(pdfBytes, offset + length, STREAM_SUFFIX)) return null;
  return pdfBytes.subarray(offset, offset + length);
}

function loadPersistedDecks(store: LocalStorageAdapter | undefined): Array<[string, PdfInkReuseTable]> {
  if (!store) return [];
  try {
    const raw = store.load(PDF_INK_REUSE_STORAGE_KEY);
    if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.decks)) return [];
    const out: Array<[string, PdfInkReuseTable]> = [];
    for (const item of raw.decks) {
      if (!isRecord(item) || !isNonEmptyString(item.deckId)) continue;
      const table = parseReuseTable(item.table);
      if (table) out.push([item.deckId, table]);
    }
    return out.slice(-MAX_REUSE_DECKS);
  } catch {
    return [];
  }
}

function trimMemoryMap(memory: Map<string, PdfInkReuseTable>): void {
  while (memory.size > MAX_REUSE_DECKS) {
    const oldest = memory.keys().next().value;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
}

function persistMemoryMap(
  memory: Map<string, PdfInkReuseTable>,
  store: LocalStorageAdapter | undefined,
): void {
  if (!store) return;
  try {
    const decks: Array<{ deckId: string; table: PdfInkReuseTable }> = [];
    let storedChars = 0;
    for (const [deckId, table] of Array.from(memory).reverse()) {
      const chars = JSON.stringify(table).length;
      if (storedChars + chars > MAX_STORED_REUSE_CHARS) continue;
      storedChars += chars;
      decks.unshift({ deckId, table });
    }
    store.save(PDF_INK_REUSE_STORAGE_KEY, { version: 1, decks });
  } catch {
    void 0;
  }
}

export function loadDeckReuseTable(
  memory: Map<string, PdfInkReuseTable>,
  store: LocalStorageAdapter | undefined,
  deckId: string,
): PdfInkReuseTable | null {
  const cached = memory.get(deckId);
  if (cached) return cached;
  if (!store) return null;
  const persisted = loadPersistedDecks(store);
  for (const [id, table] of persisted) {
    if (!memory.has(id)) memory.set(id, table);
  }
  trimMemoryMap(memory);
  return memory.get(deckId) ?? null;
}

export function saveDeckReuseTable(
  memory: Map<string, PdfInkReuseTable>,
  store: LocalStorageAdapter | undefined,
  deckId: string,
  table: PdfInkReuseTable,
): void {
  if (store && memory.size === 0) {
    for (const [id, existing] of loadPersistedDecks(store)) memory.set(id, existing);
  }
  memory.delete(deckId);
  memory.set(deckId, table);
  trimMemoryMap(memory);
  persistMemoryMap(memory, store);
}

export function deleteDeckReuseTable(
  memory: Map<string, PdfInkReuseTable>,
  store: LocalStorageAdapter | undefined,
  deckId: string,
): void {
  if (store && memory.size === 0) {
    for (const [id, existing] of loadPersistedDecks(store)) memory.set(id, existing);
  }
  const existed = memory.delete(deckId);
  if (existed || store) persistMemoryMap(memory, store);
}

export function isDocumentHidden(): boolean {
  return typeof activeDocument !== "undefined" && activeDocument.hidden === true;
}

export function yieldToMain(): Promise<void> {
  if (isDocumentHidden()) return Promise.resolve();
  if (typeof MessageChannel !== "undefined") {
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        channel.port2.close();
        resolve();
      };
      channel.port2.postMessage(undefined);
    });
  }
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

export function createSliceYielder(sliceMs = YIELD_SLICE_MS): (force?: boolean) => Promise<void> {
  let lastYieldAt = performance.now();
  return async (force = false) => {
    if (isDocumentHidden()) return;
    if (force || performance.now() - lastYieldAt >= sliceMs) {
      await yieldToMain();
      lastYieldAt = performance.now();
    }
  };
}
