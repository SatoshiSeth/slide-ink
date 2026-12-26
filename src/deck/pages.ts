import type { SlideInk } from "../contracts";
import { isFiniteNumber, isNonEmptyString } from "../util/numbers";
import { isPositiveFinite, isRecord } from "./deckUtil";
import type { PageStyle } from "./types";

export const DECK_PAGES_FILENAME = "pages.json";
export const DECK_START_KEY = 0;
export const MIN_INSERTED_PAGE_KEY = 1_000_000_000;

const RANDOM_KEY_RANGE = 2 ** 52;

export interface InsertedPage {
  key: number;
  after: number;
  style: PageStyle;
  width: number;
  height: number;
  insertedAt: number;
  updatedAt: number;
  removed?: boolean;
  [extra: string]: unknown;
}

export interface DeckPagesFile {
  version: 1;
  basePages?: number;
  pages: InsertedPage[];
  unreadable?: unknown[];
  [extra: string]: unknown;
}

export interface InsertPageRequest {
  position: number;
  width: number;
  height: number;
  style: PageStyle;
  nowMs?: number;
}

export function createEmptyDeckPages(): DeckPagesFile {
  return { version: 1, pages: [] };
}

export function isInsertedPageKey(key: number): boolean {
  return Number.isSafeInteger(key) && key >= MIN_INSERTED_PAGE_KEY;
}

export function derivedPageKey(text: string): number {
  let high = 0x811c9dc5;
  let low = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    high = Math.imul(high ^ text.charCodeAt(i), 0x01000193);
    low = Math.imul(low ^ text.charCodeAt(i), 0x5bd1e995);
  }
  return MIN_INSERTED_PAGE_KEY + (((high >>> 12) * 2 ** 32 + (low >>> 0)) % (RANDOM_KEY_RANGE - 1));
}

export function generatePageKey(): number {
  const words = new Uint32Array(2);
  crypto.getRandomValues(words);
  const random = ((words[0] ?? 0) & 0xfffff) * 2 ** 32 + (words[1] ?? 0);
  return MIN_INSERTED_PAGE_KEY + (random % (RANDOM_KEY_RANGE - 1));
}

const isTime = (value: unknown): value is number => isFiniteNumber(value) && value >= 0;

export function parseInsertedPage(raw: unknown): InsertedPage | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.key !== "number" || !isInsertedPageKey(raw.key)) return null;
  if (typeof raw.after !== "number" || !Number.isSafeInteger(raw.after) || raw.after < 0) return null;
  if (!isNonEmptyString(raw.style)) return null;
  if (!isPositiveFinite(raw.width) || !isPositiveFinite(raw.height)) return null;
  if (!isTime(raw.insertedAt) || !isTime(raw.updatedAt)) return null;
  if (raw.removed !== undefined && typeof raw.removed !== "boolean") return null;
  return { ...raw } as InsertedPage;
}

export function parseDeckPages(raw: unknown): DeckPagesFile | null {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.pages)) return null;
  const pages: InsertedPage[] = [];
  const unreadable: unknown[] = [];
  for (const entry of raw.pages) {
    const page = parseInsertedPage(entry);
    if (page) pages.push(page);
    else unreadable.push(entry);
  }
  const { basePages, unreadable: _reserved, ...rest } = raw;
  const parsed = { ...rest, version: 1, pages } as DeckPagesFile;
  if (unreadable.length > 0) parsed.unreadable = unreadable;
  if (typeof basePages === "number" && Number.isSafeInteger(basePages) && basePages > 0) {
    parsed.basePages = basePages;
  }
  return parsed;
}

export function serializeDeckPages(file: DeckPagesFile): string {
  const { unreadable, ...rest } = file;
  return JSON.stringify({ ...rest, pages: [...file.pages, ...(unreadable ?? [])] }, null, 2);
}

function canonicalPage(page: InsertedPage): string {
  return JSON.stringify(
    Object.keys(page)
      .sort()
      .map((name) => [name, page[name]]),
  );
}

function newerPage(a: InsertedPage, b: InsertedPage): InsertedPage {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
  if (Boolean(a.removed) !== Boolean(b.removed)) return a.removed ? b : a;
  return canonicalPage(a) >= canonicalPage(b) ? a : b;
}

export function mergeDeckPages(a: DeckPagesFile, b: DeckPagesFile): DeckPagesFile {
  const byKey = new Map<number, InsertedPage>();
  for (const page of [...a.pages, ...b.pages]) {
    const existing = byKey.get(page.key);
    byKey.set(page.key, existing ? newerPage(existing, page) : page);
  }
  const merged: DeckPagesFile = {
    ...a,
    ...b,
    version: 1,
    pages: [...byKey.values()].sort((left, right) => left.key - right.key),
  };
  const unreadableByText = new Map<string, unknown>();
  for (const entry of [...(a.unreadable ?? []), ...(b.unreadable ?? [])]) {
    unreadableByText.set(JSON.stringify(entry), entry);
  }
  if (unreadableByText.size > 0) {
    merged.unreadable = [...unreadableByText.keys()].sort().map((text) => unreadableByText.get(text));
  }
  const basePages = Math.max(a.basePages ?? 0, b.basePages ?? 0);
  if (basePages > 0) merged.basePages = basePages;
  return merged;
}

export function slideHasContent(ink: SlideInk | undefined): boolean {
  return ink !== undefined && (ink.strokes.length > 0 || (ink.objects?.length ?? 0) > 0);
}

export function visibleInsertedPages(
  file: DeckPagesFile,
  hasContent: (key: number) => boolean,
): InsertedPage[] {
  return file.pages.filter((page) => !page.removed || hasContent(page.key));
}

function newestFirst(a: InsertedPage, b: InsertedPage): number {
  return b.insertedAt - a.insertedAt || b.key - a.key;
}

export function orderPageKeys(
  basePageCount: number,
  file: DeckPagesFile,
  hasContent: (key: number) => boolean,
): number[] {
  const visible = new Set(visibleInsertedPages(file, hasContent).map((page) => page.key));
  const followers = new Map<number, InsertedPage[]>();
  for (const page of file.pages) {
    const siblings = followers.get(page.after);
    if (siblings) siblings.push(page);
    else followers.set(page.after, [page]);
  }
  for (const siblings of followers.values()) siblings.sort(newestFirst);

  const order: number[] = [];
  const seen = new Set<number>();
  const emitFrom = (roots: readonly InsertedPage[]): void => {
    const stack = [...roots].reverse();
    while (stack.length > 0) {
      const page = stack.pop();
      if (!page || seen.has(page.key)) continue;
      seen.add(page.key);
      if (visible.has(page.key)) order.push(page.key);
      const next = followers.get(page.key) ?? [];
      for (let i = next.length - 1; i >= 0; i--) stack.push(next[i]!);
    }
  };

  emitFrom(followers.get(DECK_START_KEY) ?? []);
  for (let key = 1; key <= basePageCount; key++) {
    order.push(key);
    emitFrom(followers.get(key) ?? []);
  }
  const known = new Set(file.pages.map((page) => page.key));
  const detached = file.pages
    .filter((page) => !seen.has(page.key) && !known.has(page.after))
    .sort((a, b) => a.after - b.after || newestFirst(a, b));
  for (const page of detached) emitFrom([page]);
  const unreachable = file.pages
    .filter((page) => !seen.has(page.key))
    .sort((a, b) => a.insertedAt - b.insertedAt || a.key - b.key);
  for (const page of unreachable) emitFrom([page]);
  return order;
}

function nextTime(file: DeckPagesFile, nowMs: number): number {
  let latest = 0;
  for (const page of file.pages) latest = Math.max(latest, page.insertedAt, page.updatedAt);
  return Math.max(nowMs, latest + 1);
}

export function insertPage(
  file: DeckPagesFile,
  order: readonly number[],
  request: InsertPageRequest,
): { file: DeckPagesFile; key: number } {
  const { position } = request;
  if (!Number.isInteger(position) || position < 1 || position > order.length + 1) {
    throw new Error(`Invalid slide position: ${position}`);
  }
  const taken = new Set(file.pages.map((page) => page.key));
  let key = generatePageKey();
  while (taken.has(key)) key = generatePageKey();
  const at = nextTime(file, request.nowMs ?? Date.now());
  const page: InsertedPage = {
    key,
    after: position === 1 ? DECK_START_KEY : (order[position - 2] ?? DECK_START_KEY),
    style: request.style,
    width: request.width,
    height: request.height,
    insertedAt: at,
    updatedAt: at,
  };
  return { file: { ...file, pages: [...file.pages, page] }, key };
}

export function setPageRemoved(
  file: DeckPagesFile,
  key: number,
  removed: boolean,
  nowMs: number = Date.now(),
): DeckPagesFile {
  const updatedAt = nextTime(file, nowMs);
  return {
    ...file,
    pages: file.pages.map((page) => (page.key === key ? { ...page, removed, updatedAt } : page)),
  };
}
