import type { DeckLayersFile, SlideInk, SlideSize } from "../contracts";
import { isFiniteNumber, isNonEmptyString } from "../util/numbers";
import { readDeckRecord } from "./deckRecord";
import { isPositiveFinite, normalizeSlashPath, parseJsonObject, runLocked } from "./deckUtil";
import {
  computeDeckId,
  formatSlideFilename,
  parseLayersFilename,
  parsePagesFilename,
  parseSlideFilename,
} from "./id";
import {
  createDefaultDeckLayers,
  deckLayersEquals,
  mergeManyDeckLayers,
  parseDeckLayersWithMeta,
  serializeDeckLayers,
} from "./layers";
import {
  createEmptySlideInk,
  hasExtraSlideInkFields,
  mergeManySlideInk,
  mergeSlideInk,
  parseSlideInkWithMeta,
  serializeSlideInk,
  slideInkEquals,
} from "./merge";
import { NEW_DECK_PAGE_HEIGHT, NEW_DECK_PAGE_WIDTH } from "./newDeck";
import {
  DECK_PAGES_FILENAME,
  DECK_START_KEY,
  createEmptyDeckPages,
  isInsertedPageKey,
  mergeDeckPages,
  orderPageKeys,
  parseDeckPages,
  serializeDeckPages,
  slideHasContent,
  visibleInsertedPages,
  type DeckPagesFile,
  type InsertedPage,
} from "./pages";
import { readEmbeddedDeckPages } from "./pdfPages";
import {
  DECK_IMAGES_FOLDER,
  DECK_LAYERS_FILENAME,
  DECK_META_FILENAME,
  INK_ROOT_FOLDER,
  type DeckMeta,
  type DeckResolution,
  type PageStyle,
} from "./types";

const LOAD_CONCURRENCY = 8;

export interface StorageAdapter {
  exists(normalizedPath: string, sensitive?: boolean): Promise<boolean>;
  stat(
    normalizedPath: string,
  ): Promise<{ type: "file" | "folder"; ctime: number; mtime: number; size: number } | null>;
  list(normalizedPath: string): Promise<{ files: string[]; folders: string[] }>;
  read(normalizedPath: string): Promise<string>;
  readBinary?(normalizedPath: string): Promise<ArrayBuffer>;
  write(normalizedPath: string, data: string): Promise<void>;
  writeBinary?(normalizedPath: string, data: ArrayBuffer): Promise<void> | void;
  mkdir(normalizedPath: string): Promise<void>;
  remove(normalizedPath: string): Promise<void>;
}

export interface CorruptFileNotice {
  originalPath: string;
  backupPath: string;
  isConflict?: boolean;
}

export interface InkStorageOptions {
  adapter: StorageAdapter;
  onCorruptBackup?: (notice: CorruptFileNotice) => void;
  onConflictMerged?: (notice: { conflictCount: number; strokeCount: number }) => void;
  now?: () => number;
}

interface FileKind<T> {
  parseWithMeta(raw: string): { value: T; wasNormalized: boolean } | null;
  mergeMany(items: readonly T[]): T;
  equals(a: T, b: T): boolean;
  serialize(value: T): string;
  strokeCount?: (merged: T) => number;
  hasContent: (value: T) => boolean;
  notifyExternalConflict?: boolean;
  skipEmptyCorruptOverwrite?: boolean;
}

interface ManagedTarget<T> {
  kind: FileKind<T>;
  deckId: string;
  lockKey: string;
  canonicalPath: string;
  emptyValue: () => T;
  isConflictFile: (filePath: string) => boolean;
  recoverCorrupt?: () => Promise<T | null>;
  prelistedConflicts?: readonly string[];
}

const SLIDE_KIND: FileKind<SlideInk> = {
  parseWithMeta: (raw) => {
    const res = parseSlideInkWithMeta(raw);
    return res ? { value: res.ink, wasNormalized: res.wasNormalized } : null;
  },
  mergeMany: mergeManySlideInk,
  equals: slideInkEquals,
  serialize: serializeSlideInk,
  strokeCount: (m) => m.strokes.length,
  hasContent: slideHasContent,
  notifyExternalConflict: true,
};

const LAYERS_KIND: FileKind<DeckLayersFile> = {
  parseWithMeta: (raw) => {
    const res = parseDeckLayersWithMeta(raw);
    return res ? { value: res.file, wasNormalized: res.wasNormalized } : null;
  },
  mergeMany: mergeManyDeckLayers,
  equals: deckLayersEquals,
  serialize: serializeDeckLayers,
  hasContent: () => true,
};

const hasPagesEntries = (file: DeckPagesFile): boolean =>
  file.pages.length > 0 || Boolean(file.unreadable?.length);

const PAGES_KIND: FileKind<DeckPagesFile> = {
  parseWithMeta: (raw) => {
    try {
      const parsed = parseDeckPages(JSON.parse(raw));
      return parsed ? { value: parsed, wasNormalized: false } : null;
    } catch {
      return null;
    }
  },
  mergeMany: (items) => {
    const first = items[0];
    if (!first) return createEmptyDeckPages();
    let acc = mergeDeckPages(first, createEmptyDeckPages());
    for (let i = 1; i < items.length; i++) if (items[i]) acc = mergeDeckPages(acc, items[i]!);
    return acc;
  },
  equals: (a, b) => a === b || serializeDeckPages(a) === serializeDeckPages(b),
  serialize: serializeDeckPages,
  hasContent: hasPagesEntries,
  notifyExternalConflict: true,
  skipEmptyCorruptOverwrite: true,
};

function parseDeckMeta(raw: string): DeckMeta | null {
  const obj = parseJsonObject(raw);
  if (
    !obj ||
    obj.version !== 1 ||
    !isNonEmptyString(obj.deckId) ||
    !isNonEmptyString(obj.deckPath) ||
    typeof obj.updatedAt !== "string" ||
    (obj.sourcePath !== undefined && typeof obj.sourcePath !== "string") ||
    (obj.sharedPaths !== undefined && !Array.isArray(obj.sharedPaths)) ||
    (obj.sourceHash !== undefined && typeof obj.sourceHash !== "string") ||
    (obj.originalPdfMtimeMs !== undefined && typeof obj.originalPdfMtimeMs !== "number")
  ) {
    return null;
  }
  const sharedPaths = Array.isArray(obj.sharedPaths)
    ? Array.from(
        new Set(
          obj.sharedPaths
            .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
            .map(normalizeSlashPath),
        ),
      )
    : undefined;
  const meta: DeckMeta = {
    version: 1,
    deckId: obj.deckId,
    deckPath: obj.deckPath,
    sourcePath: obj.sourcePath,
    updatedAt: obj.updatedAt,
  };
  if (sharedPaths?.length) meta.sharedPaths = sharedPaths;
  if (isNonEmptyString(obj.sourceHash)) meta.sourceHash = obj.sourceHash;
  if (isFiniteNumber(obj.originalPdfMtimeMs)) meta.originalPdfMtimeMs = obj.originalPdfMtimeMs;
  return meta;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const run = async (): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

export function restoreUnlistedPages(
  file: DeckPagesFile,
  order: readonly number[],
  entries: ReadonlyArray<{ key: number; size: SlideSize }>,
  options?: { style?: PageStyle; nowMs?: number; fallbackSize?: SlideSize },
): DeckPagesFile {
  if (entries.length === 0) return file;
  const existingKeys = new Set(file.pages.map((p) => p.key));
  const latest = file.pages.reduce((m, p) => Math.max(m, p.insertedAt, p.updatedAt), 0);
  let at = Math.max(options?.nowMs ?? Date.now(), latest + 1);
  let afterKey = order.at(-1) ?? DECK_START_KEY;
  const fallback = options?.fallbackSize ?? { width: NEW_DECK_PAGE_WIDTH, height: NEW_DECK_PAGE_HEIGHT };
  const style: PageStyle = options?.style ?? "blank";
  const added: InsertedPage[] = [];

  for (const entry of entries) {
    if (!isInsertedPageKey(entry.key) || existingKeys.has(entry.key)) continue;
    existingKeys.add(entry.key);
    added.push({
      key: entry.key,
      after: afterKey,
      style,
      width: isPositiveFinite(entry.size.width) ? entry.size.width : fallback.width,
      height: isPositiveFinite(entry.size.height) ? entry.size.height : fallback.height,
      insertedAt: at++,
      updatedAt: 0,
    });
    afterKey = entry.key;
  }
  return added.length > 0 ? mergeDeckPages(file, { version: 1, pages: added }) : file;
}

export class InkStorage {
  private readonly options: InkStorageOptions;
  private readonly adapter: StorageAdapter;
  private readonly now: () => number;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly backedUp = new Map<string, { raw: string; path: string }>();
  private readonly cache = new Map<string, { mtime: number; size: number; value: unknown }>();
  private readonly selfWriteStats = new Map<string, { mtime: number; size: number }>();

  constructor(options: InkStorageOptions) {
    this.options = options;
    this.adapter = options.adapter;
    this.now = options.now ?? (() => Date.now());
  }

  private pathIn(deckId: string, ...parts: string[]): string {
    return normalizeSlashPath([INK_ROOT_FOLDER, deckId, ...parts].join("/"));
  }

  deckFolderPath = (deckId: string): string => this.pathIn(deckId);
  deckMetaPath = (deckId: string): string => this.pathIn(deckId, DECK_META_FILENAME);
  slideFilePath = (deckId: string, slide: number): string => this.pathIn(deckId, formatSlideFilename(slide));
  layersFilePath = (deckId: string): string => this.pathIn(deckId, DECK_LAYERS_FILENAME);
  pagesFilePath = (deckId: string): string => this.pathIn(deckId, DECK_PAGES_FILENAME);
  imagesFolderPath = (deckId: string): string => this.pathIn(deckId, DECK_IMAGES_FOLDER);
  imageAssetPath = (deckId: string, filename: string): string =>
    this.pathIn(deckId, DECK_IMAGES_FOLDER, filename.replace(/[^a-zA-Z0-9._-]/g, ""));

  isOwnWriteStat(filePath: string, stat: { mtime: number; size: number } | null | undefined): boolean {
    if (!stat) return false;
    const recorded = this.selfWriteStats.get(normalizeSlashPath(filePath));
    return Boolean(recorded && recorded.mtime === stat.mtime && recorded.size === stat.size);
  }

  private async ensureFolder(folderPath: string): Promise<void> {
    const normalized = normalizeSlashPath(folderPath);
    if (!normalized || (await this.adapter.exists(normalized))) return;
    let current = "";
    for (const part of normalized.split("/")) {
      current = current ? `${current}/${part}` : part;
      if (!(await this.adapter.exists(current))) await this.adapter.mkdir(current);
    }
  }

  private async backupCorruptFile(filePath: string, rawContent: string, isConflict = false): Promise<string> {
    const normalized = normalizeSlashPath(filePath);
    const prev = this.backedUp.get(normalized);
    if (prev && prev.raw === rawContent && (await this.adapter.exists(prev.path))) return prev.path;
    const dotIndex = normalized.lastIndexOf(".");
    const base = dotIndex > 0 ? normalized.slice(0, dotIndex) : normalized;
    const ext = dotIndex > 0 ? normalized.slice(dotIndex) : ".json";
    const stamp = this.now();
    let candidate = `${base}.corrupt-${stamp}${ext}`;
    for (let suffix = 1; await this.adapter.exists(candidate); suffix++) {
      candidate = `${base}.corrupt-${stamp}-${suffix}${ext}`;
    }
    await this.adapter.write(candidate, rawContent);
    this.backedUp.set(normalized, { raw: rawContent, path: candidate });
    this.options.onCorruptBackup?.({ originalPath: normalized, backupPath: candidate, isConflict });
    return candidate;
  }

  private slideTarget(
    deckId: string,
    slide: number,
    fallbackSize: SlideSize,
    prelistedConflicts?: readonly string[],
  ): ManagedTarget<SlideInk> {
    return {
      kind: SLIDE_KIND,
      deckId,
      lockKey: `${deckId}:${slide}`,
      canonicalPath: this.slideFilePath(deckId, slide),
      emptyValue: () => createEmptySlideInk(slide, fallbackSize),
      isConflictFile: (p) => {
        const parsed = parseSlideFilename(p);
        return Boolean(parsed?.isConflict && parsed.slide === slide);
      },
      prelistedConflicts,
    };
  }

  private layersTarget = (deckId: string): ManagedTarget<DeckLayersFile> => ({
    kind: LAYERS_KIND,
    deckId,
    lockKey: `${deckId}:layers`,
    canonicalPath: this.layersFilePath(deckId),
    emptyValue: () => createDefaultDeckLayers(0),
    isConflictFile: (p) => Boolean(parseLayersFilename(p)?.isConflict),
  });

  private pagesTarget = (
    deckId: string,
    deckPath?: string,
    pdfBytes?: Uint8Array | ArrayBuffer,
  ): ManagedTarget<DeckPagesFile> => ({
    kind: PAGES_KIND,
    deckId,
    lockKey: `${deckId}:pages`,
    canonicalPath: this.pagesFilePath(deckId),
    emptyValue: createEmptyDeckPages,
    isConflictFile: (p) => Boolean(parsePagesFilename(p)?.isConflict),
    recoverCorrupt: () => this.readEmbeddedPagesFromDiskPdf(deckId, deckPath, pdfBytes),
  });

  private async writeManaged<T>(target: ManagedTarget<T>, value: T, existingRaw?: string): Promise<void> {
    const normalized = normalizeSlashPath(target.canonicalPath);
    const serialized = target.kind.serialize(value);
    if (existingRaw !== undefined && existingRaw === serialized) return;
    await this.adapter.write(normalized, serialized);
    const afterStat = await this.adapter.stat(normalized);
    if (afterStat?.type === "file") {
      this.cache.set(normalized, { mtime: afterStat.mtime, size: afterStat.size, value });
      this.selfWriteStats.set(normalized, { mtime: afterStat.mtime, size: afterStat.size });
    } else {
      this.cache.delete(normalized);
      this.selfWriteStats.delete(normalized);
    }
  }

  private async readAndCollect<T>(target: ManagedTarget<T>, initial?: T) {
    const { canonicalPath, kind } = target;
    let canonical: T | null = null;
    let canonicalRaw: string | undefined;
    let canonicalCorrupt = false;
    let canonicalWasNormalized = false;

    const stat = await this.adapter.stat(canonicalPath);
    if (stat?.type === "file") {
      const cached = this.cache.get(canonicalPath);
      if (cached && cached.mtime === stat.mtime && cached.size === stat.size) {
        canonical = cached.value as T;
      } else {
        const raw = await this.adapter.read(canonicalPath);
        const parsed = kind.parseWithMeta(raw);
        if (parsed) {
          canonical = parsed.value;
          canonicalRaw = raw;
          canonicalWasNormalized = parsed.wasNormalized;
          this.cache.set(canonicalPath, { mtime: stat.mtime, size: stat.size, value: parsed.value });
        } else {
          this.cache.delete(canonicalPath);
          await this.backupCorruptFile(canonicalPath, raw);
          canonicalCorrupt = true;
        }
      }
    } else {
      this.cache.delete(canonicalPath);
    }

    const inputs: T[] = [];
    if (initial !== undefined) inputs.push(initial);
    if (canonical) inputs.push(canonical);

    const conflictPaths: string[] = [];
    let candidates = target.prelistedConflicts;
    if (candidates === undefined) {
      const folder = this.deckFolderPath(target.deckId);
      candidates = (await this.adapter.exists(folder))
        ? (await this.adapter.list(folder)).files.filter(target.isConflictFile)
        : [];
    }
    for (const filePath of candidates) {
      const normalizedFile = normalizeSlashPath(filePath);
      let raw: string;
      try {
        raw = await this.adapter.read(normalizedFile);
      } catch (err) {
        if (target.prelistedConflicts !== undefined && !(await this.adapter.exists(normalizedFile))) continue;
        throw err;
      }
      const parsed = kind.parseWithMeta(raw);
      if (parsed) {
        inputs.push(parsed.value);
        conflictPaths.push(normalizedFile);
      } else {
        await this.backupCorruptFile(normalizedFile, raw, true);
        await this.adapter.remove(normalizedFile);
      }
    }

    let recovered = false;
    if (canonicalCorrupt && target.recoverCorrupt) {
      const fallback = await target.recoverCorrupt();
      if (fallback) {
        inputs.push(fallback);
        recovered = true;
      }
    }
    return {
      canonical,
      canonicalRaw,
      canonicalCorrupt,
      canonicalWasNormalized,
      recovered,
      conflictPaths,
      inputs,
    };
  }

  private async commitManaged<T>(
    target: ManagedTarget<T>,
    merged: T,
    existingRaw: string | undefined,
    conflictPaths: readonly string[],
    writeCanonical: boolean,
    notify: boolean,
  ): Promise<void> {
    if (writeCanonical) {
      await this.ensureFolder(this.deckFolderPath(target.deckId));
      await this.writeManaged(target, merged, existingRaw);
    }
    for (const conflictPath of conflictPaths) await this.adapter.remove(conflictPath);
    if (notify && conflictPaths.length > 0) {
      this.options.onConflictMerged?.({
        conflictCount: conflictPaths.length,
        strokeCount: target.kind.strokeCount?.(merged) ?? 0,
      });
    }
  }

  private loadManaged<T>(target: ManagedTarget<T>): Promise<T> {
    return runLocked(this.locks, target.lockKey, async () => {
      const read = await this.readAndCollect(target);
      if (read.inputs.length === 0) return target.emptyValue();
      const merged = target.kind.mergeMany(read.inputs);
      const shouldWrite = read.conflictPaths.length > 0 || (read.canonicalCorrupt && read.recovered);
      if (shouldWrite) {
        await this.commitManaged(target, merged, read.canonicalRaw, read.conflictPaths, true, true);
      }
      return merged;
    });
  }

  private saveManaged<T>(
    target: ManagedTarget<T>,
    deckPath: string,
    localValue: T,
    sourcePath?: string,
  ): Promise<T> {
    return runLocked(this.locks, target.lockKey, async () => {
      await this.ensureFolder(this.deckFolderPath(target.deckId));
      if (!(await this.adapter.exists(this.deckMetaPath(target.deckId)))) {
        await this.writeDeckMeta(target.deckId, deckPath, sourcePath);
      }
      const read = await this.readAndCollect(target, localValue);
      const merged = target.kind.mergeMany(read.inputs);
      const skipEmpty =
        Boolean(target.kind.skipEmptyCorruptOverwrite) &&
        read.canonicalCorrupt &&
        !target.kind.hasContent(merged) &&
        read.conflictPaths.length === 0;
      const needsWrite =
        !skipEmpty &&
        (!read.canonical ||
          read.canonicalWasNormalized ||
          !target.kind.equals(read.canonical, merged) ||
          read.conflictPaths.length > 0);
      await this.commitManaged(target, merged, read.canonicalRaw, read.conflictPaths, needsWrite, true);
      return merged;
    });
  }

  private mergeExternalManaged<T>(
    target: ManagedTarget<T>,
    inMemory: T | undefined,
  ): Promise<{ merged: T; changedInMemory: boolean }> {
    return runLocked(this.locks, target.lockKey, async () => {
      const read = await this.readAndCollect(target, inMemory);
      if (read.inputs.length === 0) return { merged: target.emptyValue(), changedInMemory: false };
      const merged = target.kind.mergeMany(read.inputs);
      const changedDisk =
        read.conflictPaths.length > 0 ||
        read.canonicalWasNormalized ||
        (read.canonical !== null && !target.kind.equals(read.canonical, merged)) ||
        (Boolean(target.recoverCorrupt) &&
          read.canonicalCorrupt &&
          (read.recovered || target.kind.hasContent(merged)));
      if (changedDisk) {
        await this.commitManaged(
          target,
          merged,
          read.canonicalRaw,
          read.conflictPaths,
          true,
          Boolean(target.kind.notifyExternalConflict),
        );
      }
      const changedInMemory =
        inMemory === undefined ? target.kind.hasContent(merged) : !target.kind.equals(inMemory, merged);
      return { merged, changedInMemory };
    });
  }

  private async readDeckMetaWithRaw(deckId: string): Promise<{ meta: DeckMeta | null; raw?: string }> {
    const metaPath = this.deckMetaPath(deckId);
    if (!(await this.adapter.exists(metaPath))) return { meta: null };
    try {
      const raw = await this.adapter.read(metaPath);
      return { meta: parseDeckMeta(raw), raw };
    } catch {
      return { meta: null };
    }
  }

  async readDeckMeta(deckId: string): Promise<DeckMeta | null> {
    return (await this.readDeckMetaWithRaw(deckId)).meta;
  }

  async writeDeckMeta(
    deckId: string,
    deckPath: string,
    sourcePath?: string,
    sharedPaths?: readonly string[],
    baseline?: { sourceHash?: string; originalPdfMtimeMs?: number },
  ): Promise<void> {
    await this.ensureFolder(this.deckFolderPath(deckId));
    const normalizedDeckPath = normalizeSlashPath(deckPath);
    const { meta: existing, raw: existingRaw } = await this.readDeckMetaWithRaw(deckId);
    const cleanShared = Array.from(
      new Set(
        (sharedPaths ?? existing?.sharedPaths ?? [])
          .map(normalizeSlashPath)
          .filter((p) => p.length > 0 && p !== normalizedDeckPath),
      ),
    );
    const meta: DeckMeta = {
      version: 1,
      deckId,
      deckPath: normalizedDeckPath,
      updatedAt: new Date(this.now()).toISOString(),
    };
    if (cleanShared.length > 0) meta.sharedPaths = cleanShared;
    if (sourcePath) meta.sourcePath = normalizeSlashPath(sourcePath);
    const nextSourceHash = baseline?.sourceHash ?? existing?.sourceHash;
    if (nextSourceHash) meta.sourceHash = nextSourceHash;
    const nextOriginalMtime = baseline?.originalPdfMtimeMs ?? existing?.originalPdfMtimeMs;
    if (isFiniteNumber(nextOriginalMtime)) meta.originalPdfMtimeMs = nextOriginalMtime;
    const serialized = JSON.stringify(meta, null, 2);
    if (existingRaw !== serialized) await this.adapter.write(this.deckMetaPath(deckId), serialized);
  }

  async recordConversionBaseline(
    deckId: string,
    deckPath: string,
    sourcePath: string | undefined,
    baseline: { sourceHash?: string; originalPdfMtimeMs?: number },
  ): Promise<void> {
    const existing = await this.readDeckMeta(deckId);
    await this.writeDeckMeta(
      deckId,
      existing?.deckPath ?? deckPath,
      sourcePath ?? existing?.sourcePath,
      existing?.sharedPaths,
      baseline,
    );
  }

  async recordSharedDeckPath(deckId: string, sharedDeckPath: string): Promise<void> {
    const normalizedShared = normalizeSlashPath(sharedDeckPath);
    const existing = await this.readDeckMeta(deckId);
    if (!existing) return this.writeDeckMeta(deckId, normalizedShared);
    const primary = normalizeSlashPath(existing.deckPath);
    if (primary === normalizedShared) return;
    await this.writeDeckMeta(
      deckId,
      primary,
      existing.sourcePath,
      Array.from(new Set([...(existing.sharedPaths ?? []), normalizedShared])),
    );
  }

  async renameDeckPath(
    deckId: string,
    oldDeckPath: string,
    newDeckPath: string,
    sourcePath?: string,
  ): Promise<void> {
    const normalizedOld = normalizeSlashPath(oldDeckPath);
    const normalizedNew = normalizeSlashPath(newDeckPath);
    const existing = await this.readDeckMeta(deckId);
    if (!existing) return this.writeDeckMeta(deckId, normalizedNew, sourcePath);
    const primary = normalizeSlashPath(existing.deckPath);
    const shared = (existing.sharedPaths ?? []).map(normalizeSlashPath);
    if (primary !== normalizedOld && shared.includes(normalizedOld)) {
      const updated = shared.map((p) => (p === normalizedOld ? normalizedNew : p));
      return this.writeDeckMeta(deckId, primary, existing.sourcePath, updated);
    }
    await this.writeDeckMeta(deckId, normalizedNew, sourcePath ?? existing.sourcePath, shared);
  }

  private async pathCarriesDeckId(filePath: string, deckId: string): Promise<boolean> {
    if (!this.adapter.readBinary || !(await this.adapter.exists(filePath))) return false;
    try {
      return readDeckRecord(await this.adapter.readBinary(filePath))?.id === deckId;
    } catch {
      return false;
    }
  }

  async resolveDeck(
    deckPath: string,
    pdfBytes: ArrayBuffer | Uint8Array,
    sourcePath?: string,
  ): Promise<DeckResolution> {
    const normalizedDeckPath = normalizeSlashPath(deckPath);
    const normalizedSourcePath = sourcePath ? normalizeSlashPath(sourcePath) : undefined;
    const record = readDeckRecord(pdfBytes);
    const deckId = record ? record.id : await computeDeckId(pdfBytes);
    const targetFolder = this.deckFolderPath(deckId);

    const targetHasFiles =
      (await this.adapter.exists(targetFolder)) &&
      (await this.adapter.list(targetFolder)).files.length > 0;
    if (targetHasFiles) {
      const existingMeta = record ? await this.readDeckMeta(deckId) : null;
      if (existingMeta) {
        const primaryPath = normalizeSlashPath(existingMeta.deckPath);
        const sharedList = (existingMeta.sharedPaths ?? []).map(normalizeSlashPath);
        const knownPaths = Array.from(new Set([primaryPath, ...sharedList]));

        if (knownPaths.includes(normalizedDeckPath)) {
          if (primaryPath === normalizedDeckPath) {
            await this.writeDeckMeta(
              deckId,
              primaryPath,
              normalizedSourcePath ?? existingMeta.sourcePath,
              sharedList,
            );
          }
          return { deckId, matchedBy: "hash" };
        }

        const alivePaths: string[] = [];
        for (const candidate of knownPaths) {
          if (await this.pathCarriesDeckId(candidate, deckId)) alivePaths.push(candidate);
        }
        if (alivePaths.length < knownPaths.length) {
          const primaryAlive = alivePaths.includes(primaryPath);
          await this.writeDeckMeta(
            deckId,
            primaryAlive ? primaryPath : normalizedDeckPath,
            primaryAlive ? existingMeta.sourcePath : normalizedSourcePath,
            primaryAlive
              ? [...alivePaths.filter((p) => p !== primaryPath), normalizedDeckPath]
              : alivePaths,
          );
          return { deckId, matchedBy: "hash" };
        }
        return { deckId, matchedBy: "duplicate", duplicateOfPath: alivePaths[0] };
      }
      await this.writeDeckMeta(deckId, normalizedDeckPath, normalizedSourcePath);
      return { deckId, matchedBy: "hash" };
    }

    if (await this.adapter.exists(INK_ROOT_FOLDER)) {
      let bestMatch: { meta: DeckMeta; updatedMs: number } | null = null;
      for (const folder of (await this.adapter.list(INK_ROOT_FOLDER)).folders) {
        const metaPath = normalizeSlashPath(`${folder}/${DECK_META_FILENAME}`);
        if (!(await this.adapter.exists(metaPath))) continue;
        let meta: DeckMeta | null = null;
        try {
          meta = parseDeckMeta(await this.adapter.read(metaPath));
        } catch {
          continue;
        }
        if (!meta || meta.deckId === deckId) continue;
        const matchesPath =
          normalizeSlashPath(meta.deckPath) === normalizedDeckPath ||
          (normalizedSourcePath !== undefined &&
            meta.sourcePath !== undefined &&
            normalizeSlashPath(meta.sourcePath) === normalizedSourcePath);
        if (!matchesPath) continue;

        const hasSlides = (await this.adapter.list(folder)).files.some((f) => parseSlideFilename(f) !== null);
        if (!hasSlides && (await this.countInsertedSlides(meta.deckId)) === 0) continue;

        const ms = Date.parse(meta.updatedAt);
        const updatedMs = Number.isFinite(ms) ? ms : 0;
        if (
          !bestMatch ||
          updatedMs > bestMatch.updatedMs ||
          (updatedMs === bestMatch.updatedMs && meta.updatedAt > bestMatch.meta.updatedAt)
        ) {
          bestMatch = { meta, updatedMs };
        }
      }
      if (bestMatch) {
        return {
          deckId,
          matchedBy: "path",
          previousDeckId: bestMatch.meta.deckId,
          previousDeckPath: bestMatch.meta.deckPath,
        };
      }
    }
    return { deckId, matchedBy: "new" };
  }

  async countInsertedSlides(deckId: string): Promise<number> {
    const pages = await this.loadDeckPages(deckId);
    if (pages.pages.length === 0) return 0;
    const allSlides = await this.loadAllSlideInk(deckId);
    return visibleInsertedPages(pages, (key) => slideHasContent(allSlides.get(key))).length;
  }

  async carryInkOver(
    fromDeckId: string,
    toDeckId: string,
    deckPath: string,
    sourcePath?: string,
    options?: { newOriginalPageCount?: number; slidesAreBakedIn?: boolean },
  ): Promise<number> {
    const allSlides = await this.loadAllSlideInk(fromDeckId);
    const fromPages = await this.loadDeckPages(fromDeckId);
    await this.writeDeckMeta(toDeckId, deckPath, sourcePath);
    if (await this.adapter.exists(this.layersFilePath(fromDeckId))) {
      await this.saveDeckLayers(toDeckId, deckPath, await this.loadDeckLayers(fromDeckId), sourcePath);
    }
    const fromImagesDir = this.imagesFolderPath(fromDeckId);
    if (this.adapter.readBinary && this.adapter.writeBinary && (await this.adapter.exists(fromImagesDir))) {
      for (const filePath of (await this.adapter.list(fromImagesDir)).files) {
        const base = filePath.slice(filePath.lastIndexOf("/") + 1);
        if (!base) continue;
        try {
          await this.saveImageAsset(
            toDeckId,
            base,
            await this.adapter.readBinary(normalizeSlashPath(filePath)),
          );
        } catch {
          void 0;
        }
      }
    }

    const newOriginal = options?.newOriginalPageCount;
    let bakedRemap: Map<number, number> | null = null;
    if (
      options?.slidesAreBakedIn &&
      newOriginal !== undefined &&
      fromPages.basePages !== undefined &&
      newOriginal !== fromPages.basePages
    ) {
      const oldOrder = orderPageKeys(fromPages.basePages, fromPages, (key) =>
        slideHasContent(allSlides.get(key)),
      );
      if (newOriginal === oldOrder.length) {
        bakedRemap = new Map(oldOrder.map((oldKey, i) => [oldKey, i + 1]));
      }
    }

    if (!bakedRemap && hasPagesEntries(fromPages)) {
      const pagesToCopy: DeckPagesFile =
        newOriginal !== undefined && newOriginal > 0 ? { ...fromPages, basePages: newOriginal } : fromPages;
      await this.saveDeckPages(toDeckId, deckPath, pagesToCopy, sourcePath);
    }

    for (const [key, slideInk] of allSlides) {
      const nextSlide = bakedRemap?.get(key);
      const inkToSave = nextSlide !== undefined ? { ...slideInk, slide: nextSlide } : slideInk;
      await this.saveSlideInk(toDeckId, deckPath, inkToSave, sourcePath);
    }
    return allSlides.size;
  }

  loadSlideInk = (deckId: string, slide: number, fallbackSize: SlideSize): Promise<SlideInk> =>
    this.loadManaged(this.slideTarget(deckId, slide, fallbackSize));

  saveSlideInk = (
    deckId: string,
    deckPath: string,
    localInk: SlideInk,
    sourcePath?: string,
  ): Promise<SlideInk> =>
    this.saveManaged(this.slideTarget(deckId, localInk.slide, localInk.size), deckPath, localInk, sourcePath);

  mergeExternalSlide = (
    deckId: string,
    slide: number,
    inMemory: SlideInk | undefined,
    fallbackSize: SlideSize,
  ): Promise<{ merged: SlideInk; changedInMemory: boolean }> =>
    this.mergeExternalManaged(this.slideTarget(deckId, slide, fallbackSize), inMemory);

  loadDeckLayers = (deckId: string): Promise<DeckLayersFile> => this.loadManaged(this.layersTarget(deckId));

  saveDeckLayers = (
    deckId: string,
    deckPath: string,
    localLayers: DeckLayersFile,
    sourcePath?: string,
  ): Promise<DeckLayersFile> =>
    this.saveManaged(this.layersTarget(deckId), deckPath, localLayers, sourcePath);

  mergeExternalDeckLayers = (
    deckId: string,
    inMemory: DeckLayersFile | undefined,
  ): Promise<{ merged: DeckLayersFile; changedInMemory: boolean }> =>
    this.mergeExternalManaged(this.layersTarget(deckId), inMemory);

  loadDeckPages = (
    deckId: string,
    options?: { pdfBytes?: Uint8Array | ArrayBuffer },
  ): Promise<DeckPagesFile> =>
    this.loadManaged(this.pagesTarget(deckId, undefined, options?.pdfBytes));

  saveDeckPages = (
    deckId: string,
    deckPath: string,
    localPages: DeckPagesFile,
    sourcePath?: string,
    options?: { pdfBytes?: Uint8Array | ArrayBuffer },
  ): Promise<DeckPagesFile> =>
    this.saveManaged(this.pagesTarget(deckId, deckPath, options?.pdfBytes), deckPath, localPages, sourcePath);

  mergeExternalDeckPages = (
    deckId: string,
    inMemory: DeckPagesFile | undefined,
    options?: { pdfBytes?: Uint8Array | ArrayBuffer },
  ): Promise<{ merged: DeckPagesFile; changedInMemory: boolean }> =>
    this.mergeExternalManaged(this.pagesTarget(deckId, undefined, options?.pdfBytes), inMemory);

  async loadAllSlideInk(deckId: string): Promise<Map<number, SlideInk>> {
    const result = new Map<number, SlideInk>();
    const folder = this.deckFolderPath(deckId);
    if (!(await this.adapter.exists(folder))) return result;
    const slideNumbers = new Set<number>();
    const conflictsBySlide = new Map<number, string[]>();
    for (const filePath of (await this.adapter.list(folder)).files) {
      const parsed = parseSlideFilename(filePath);
      if (!parsed) continue;
      slideNumbers.add(parsed.slide);
      if (parsed.isConflict) {
        const list = conflictsBySlide.get(parsed.slide);
        if (list) list.push(filePath);
        else conflictsBySlide.set(parsed.slide, [filePath]);
      }
    }
    const sorted = Array.from(slideNumbers).sort((a, b) => a - b);
    const loaded = await mapWithConcurrency(sorted, LOAD_CONCURRENCY, (slide) =>
      this.loadManaged(
        this.slideTarget(deckId, slide, { width: 1, height: 1 }, conflictsBySlide.get(slide) ?? []),
      ),
    );
    for (let i = 0; i < sorted.length; i++) {
      const ink = loaded[i]!;
      if (
        ink.strokes.length > 0 ||
        ink.deleted.length > 0 ||
        (ink.objects !== undefined && ink.objects.length > 0) ||
        hasExtraSlideInkFields(ink)
      ) {
        result.set(sorted[i]!, ink);
      }
    }
    return result;
  }

  async getNewestInkMtimeMs(deckId: string): Promise<number | null> {
    const folder = this.deckFolderPath(deckId);
    if (!(await this.adapter.exists(folder))) return null;
    const relevant = (await this.adapter.list(folder)).files.filter(
      (f) => parseSlideFilename(f) || parseLayersFilename(f) || parsePagesFilename(f),
    );
    const stats = await mapWithConcurrency(relevant, LOAD_CONCURRENCY, (f) =>
      this.adapter.stat(normalizeSlashPath(f)),
    );
    let newest: number | null = null;
    for (const st of stats) {
      if (st?.type === "file" && (newest === null || st.mtime > newest)) newest = st.mtime;
    }
    return newest;
  }

  private async readEmbeddedPagesFromDiskPdf(
    deckId: string,
    explicitDeckPath?: string,
    explicitPdfBytes?: Uint8Array | ArrayBuffer,
  ): Promise<DeckPagesFile | null> {
    if (explicitPdfBytes) {
      const embedded = await readEmbeddedDeckPages(explicitPdfBytes);
      return hasPagesEntries(embedded) ? embedded : null;
    }
    if (!this.adapter.readBinary) return null;
    const meta = await this.readDeckMeta(deckId);
    const candidates = Array.from(
      new Set(
        [explicitDeckPath, meta?.deckPath, ...(meta?.sharedPaths ?? [])]
          .filter((p): p is string => Boolean(p))
          .map(normalizeSlashPath),
      ),
    );
    for (const candidate of candidates) {
      if (!(await this.adapter.exists(candidate))) continue;
      try {
        const embedded = await readEmbeddedDeckPages(await this.adapter.readBinary(candidate));
        if (hasPagesEntries(embedded)) return embedded;
      } catch {
        void 0;
      }
    }
    return null;
  }

  async findUnlistedInkKeys(
    deckId: string,
    pages: DeckPagesFile,
  ): Promise<Array<{ key: number; size: SlideSize }>> {
    const listedKeys = new Set(pages.pages.map((p) => p.key));
    const unlisted: Array<{ key: number; size: SlideSize }> = [];
    for (const [key, ink] of await this.loadAllSlideInk(deckId)) {
      if (!isInsertedPageKey(key) || listedKeys.has(key) || !slideHasContent(ink)) continue;
      unlisted.push({ key, size: { width: ink.size.width, height: ink.size.height } });
    }
    return unlisted.sort((a, b) => a.key - b.key);
  }

  async restoreUnlistedPages(
    deckId: string,
    deckPath: string,
    basePages: number,
    entries: ReadonlyArray<{ key: number; size: SlideSize }>,
    options?: { style?: PageStyle; nowMs?: number; fallbackSize?: SlideSize; sourcePath?: string },
  ): Promise<DeckPagesFile> {
    const current = await this.loadDeckPages(deckId);
    const allSlides = await this.loadAllSlideInk(deckId);
    const order = orderPageKeys(basePages, current, (key) => slideHasContent(allSlides.get(key)));
    const updated = restoreUnlistedPages(current, order, entries, {
      style: options?.style,
      nowMs: options?.nowMs ?? this.now(),
      fallbackSize: options?.fallbackSize,
    });
    const withBase: DeckPagesFile =
      basePages > 0 && updated.basePages === undefined ? { ...updated, basePages } : updated;
    return this.saveDeckPages(deckId, deckPath, withBase, options?.sourcePath);
  }

  hasImageAsset = (deckId: string, filename: string): Promise<boolean> =>
    this.adapter.exists(this.imageAssetPath(deckId, filename));

  async saveImageAsset(
    deckId: string,
    filename: string,
    bytes: Uint8Array | ArrayBuffer,
  ): Promise<string> {
    if (!this.adapter.writeBinary) {
      throw new Error("Binary write is unavailable on this storage adapter.");
    }
    const assetPath = this.imageAssetPath(deckId, filename);
    if (await this.adapter.exists(assetPath)) return assetPath;
    await this.ensureFolder(this.imagesFolderPath(deckId));
    const data =
      bytes instanceof Uint8Array
        ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
        : bytes;
    await this.adapter.writeBinary(assetPath, data as ArrayBuffer);
    return assetPath;
  }

  async readImageAsset(deckId: string, filename: string): Promise<Uint8Array | null> {
    if (!this.adapter.readBinary) return null;
    const assetPath = this.imageAssetPath(deckId, filename);
    if (!(await this.adapter.exists(assetPath))) return null;
    try {
      return new Uint8Array(await this.adapter.readBinary(assetPath));
    } catch {
      return null;
    }
  }

  static mergeTwo = (a: SlideInk, b: SlideInk): SlideInk => mergeSlideInk(a, b);
}
