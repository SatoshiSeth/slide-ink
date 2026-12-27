import type { InkModule, SlideInk } from "../contracts";
import {
  durationBucketForMs,
  sizeBucketForBytes,
  type ActivityLog,
  type LocalStorageAdapter,
} from "../report/activityLog";
import { normalizeSlashPath, runLocked } from "./deckUtil";
import { collectItemImageFiles } from "./exportPdf";
import { computeDeckId, computePdfSha256Hex } from "./id";
import { mergeSlideInk } from "./merge";
import { mergeDeckPages, slideHasContent, visibleInsertedPages, type DeckPagesFile } from "./pages";
import {
  LARGE_PDF_THRESHOLD_BYTES,
  computeInkHash,
  extractOriginalPdfBytes,
  removeInkFromPdfBytes,
  snapshotDeckPages,
  snapshotInkMap,
  writeInkToPdfBytes,
  type PdfInkReuseTable,
  type PdfSkipReason,
} from "./pdfInk";
import { deleteDeckReuseTable, loadDeckReuseTable, saveDeckReuseTable } from "./pdfInkReuse";
import { readEmbeddedDeckPages } from "./pdfPages";
import {
  bytesEqual,
  recoverPendingPdfWrite,
  safeJournaledPdfWrite,
  type BinaryVaultFileAdapter,
  type PdfWriteJournalStore,
  type PendingPdfWriteRecord,
  type RecoveryOutcome,
} from "./pdfInkRecovery";
import type { InkSaveCoordinator } from "./saveCoordinator";
import type { InkStorage } from "./storage";
import type { SlideInkSettings } from "./types";

export const STALE_UNWRITTEN_INK_MS = 5 * 60 * 1000;
export const IDLE_WRITE_MAX_BYTES = 10 * 1024 * 1024;
const MAX_FRESHNESS_RETRIES = 2;
const BUSY_RETRY_MS = 250;

export type PdfInkSyncTrigger = "close" | "background" | "idle" | "manual";

export function shouldWritePdfInkForSession(input: {
  hadLocalInkChange: boolean;
  manualTrigger?: boolean;
  newestInkMtimeMs: number | null;
  pdfMtimeMs: number;
  nowMs: number;
  staleThresholdMs?: number;
}): boolean {
  if (input.manualTrigger || input.hadLocalInkChange) return true;
  if (input.newestInkMtimeMs === null) return false;
  const threshold = input.staleThresholdMs ?? STALE_UNWRITTEN_INK_MS;
  return (
    input.newestInkMtimeMs > input.pdfMtimeMs &&
    input.nowMs - input.newestInkMtimeMs > threshold
  );
}

export interface SyncDeckInkRequest {
  pdfPath: string;
  deckId: string;
  expectedOriginalHash?: string;
  extraInk?: ReadonlyMap<number, SlideInk>;
  extraPages?: DeckPagesFile;
  sourcePath?: string;
  hadLocalInkChange?: boolean;
  hadLocalPagesChange?: boolean;
  trigger: PdfInkSyncTrigger;
}

export type SyncDeckInkOutcome =
  | { status: "written"; slides: number; strokes: number; inkHash: string }
  | { status: "removed" }
  | {
      status: "skipped";
      reason:
        | "disabled"
        | "opted-out"
        | "busy"
        | "stroke-active"
        | "missing-file"
        | "no-local-change"
        | "idle-large-file"
        | "original-changed"
        | "changed-during-write"
        | "unchanged"
        | "large-declined"
        | "large-deferred"
        | "read-only"
        | PdfSkipReason;
    }
  | { status: "failed"; error: unknown };

export type RemovePdfInkOutcome =
  | { status: "removed"; deckId: string }
  | { status: "unchanged"; deckId: string }
  | { status: "skipped"; reason: "changed-during-write"; deckId: string }
  | { status: "blocked"; reason: PdfSkipReason | "read-only"; deckId: string }
  | { status: "failed"; error: unknown };

export interface PdfInkCoordinatorOptions {
  vault: BinaryVaultFileAdapter;
  journal: PdfWriteJournalStore;
  storage: InkStorage;
  saveCoordinator: InkSaveCoordinator;
  strokeOutline: InkModule["strokeOutline"];
  getSettings: () => SlideInkSettings;
  updateSettings: (updater: (settings: SlideInkSettings) => void) => Promise<void>;
  isBusy?: () => boolean;
  isStrokeActive?: () => boolean;
  confirmLargePdf?: (byteLength: number) => Promise<boolean>;
  notify?: (message: string, timeoutMs?: number) => void;
  activityLog?: ActivityLog;
  reuseStore?: LocalStorageAdapter;
  now?: () => number;
  largeThresholdBytes?: number;
  idleMaxBytes?: number;
  staleUnwrittenInkMs?: number;
}

const EXPORT_HINT = "Use Export to save a copy with your ink.";
const BLOCKED_NOTICE_TEXT: Record<PdfSkipReason | "read_only", string> = {
  encrypted: `Slide Ink left this encrypted PDF unchanged. ${EXPORT_HINT}`,
  signed: `Slide Ink left this signed PDF unchanged to preserve its signature. ${EXPORT_HINT}`,
  read_only: `Slide Ink could not write to this read-only PDF. ${EXPORT_HINT}`,
  damaged: `Slide Ink left this damaged PDF unchanged. ${EXPORT_HINT}`,
};

const TEMPORARY_SKIP_REASONS = new Set([
  "busy",
  "stroke-active",
  "changed-during-write",
  "original-changed",
  "large-deferred",
  "idle-large-file",
]);

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => window.setTimeout(resolve, ms));

export function isTemporarySyncOutcome(outcome: SyncDeckInkOutcome): boolean {
  if (outcome.status === "failed") return true;
  return outcome.status === "skipped" && TEMPORARY_SKIP_REASONS.has(outcome.reason);
}

export class PdfInkCoordinator {
  private readonly options: PdfInkCoordinatorOptions;
  private readonly now: () => number;
  private readonly largeThresholdBytes: number;
  private readonly idleMaxBytes: number;
  private readonly staleUnwrittenInkMs: number;
  private readonly busyGuards = new Set<() => boolean>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly writingPaths = new Set<string>();
  private readonly ownWriteStats = new Map<string, { mtime: number; size: number }>();
  private readonly notifiedDecks = new Set<string>();
  private readonly notifiedRecoveryPaths = new Set<string>();
  private readonly reuseTables = new Map<string, PdfInkReuseTable>();
  private disposed = false;

  constructor(options: PdfInkCoordinatorOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.largeThresholdBytes = options.largeThresholdBytes ?? LARGE_PDF_THRESHOLD_BYTES;
    this.idleMaxBytes = options.idleMaxBytes ?? IDLE_WRITE_MAX_BYTES;
    this.staleUnwrittenInkMs = options.staleUnwrittenInkMs ?? STALE_UNWRITTEN_INK_MS;
  }

  addBusyGuard(guard: () => boolean): () => void {
    this.busyGuards.add(guard);
    return () => {
      this.busyGuards.delete(guard);
    };
  }

  isBusy(): boolean {
    if (this.options.isBusy?.() || this.options.isStrokeActive?.()) return true;
    for (const guard of this.busyGuards) if (guard()) return true;
    return false;
  }

  isWritingPath(pdfPath: string): boolean {
    return this.writingPaths.has(normalizeSlashPath(pdfPath));
  }

  isOwnWriteStat(pdfPath: string, stat: { mtime: number; size: number } | null | undefined): boolean {
    if (!stat) return false;
    const rec = this.ownWriteStats.get(normalizeSlashPath(pdfPath));
    return Boolean(rec && rec.mtime === stat.mtime && rec.size === stat.size);
  }

  private hasDeckInList(key: "pdfInkOptOutDecks" | "largePdfApprovedDecks", deckId: string): boolean {
    const list = this.options.getSettings()[key];
    return Array.isArray(list) && list.includes(deckId);
  }

  isDeckOptedOut = (deckId: string): boolean => this.hasDeckInList("pdfInkOptOutDecks", deckId);
  isLargePdfApproved = (deckId: string): boolean => this.hasDeckInList("largePdfApprovedDecks", deckId);

  async drain(): Promise<void> {
    while (this.locks.size > 0) await Promise.all(Array.from(this.locks.values()));
  }

  private logSkipped(
    reason:
      | "large_declined"
      | "original_changed"
      | "changed_during_write"
      | "read_only"
      | "backup_failed"
      | PdfSkipReason,
  ): void {
    this.options.activityLog?.record({ type: "pdf_ink_skipped", reason });
  }

  private async addDeckToSettingList(
    key: "pdfInkOptOutDecks" | "largePdfApprovedDecks",
    deckId: string,
  ): Promise<void> {
    await this.options.updateSettings((s) => {
      const cur = new Set(s[key] ?? []);
      cur.add(deckId);
      s[key] = Array.from(cur);
    });
  }

  private notifyBlockedOnce(deckId: string, reason: PdfSkipReason | "read_only"): void {
    const key = `${deckId}:${reason}`;
    if (this.notifiedDecks.has(key)) return;
    this.notifiedDecks.add(key);
    this.options.notify?.(BLOCKED_NOTICE_TEXT[reason], 8000);
  }

  private async ensureLargePdfApproved(
    deckId: string,
    byteLength: number,
    trigger: PdfInkSyncTrigger,
  ): Promise<"ok" | "large-deferred" | "large-declined"> {
    if (byteLength <= this.largeThresholdBytes || this.isLargePdfApproved(deckId)) return "ok";
    if (trigger === "background" || !this.options.confirmLargePdf) return "large-deferred";
    const approved = await this.options.confirmLargePdf(byteLength);
    if (!approved) {
      await this.addDeckToSettingList("pdfInkOptOutDecks", deckId);
      this.logSkipped("large_declined");
      return "large-declined";
    }
    await this.addDeckToSettingList("largePdfApprovedDecks", deckId);
    return "ok";
  }

  private async mergePdfEmbeddedPages(
    deckPages: DeckPagesFile,
    extracted: ReturnType<typeof extractOriginalPdfBytes>,
    currentBytes: Uint8Array,
  ): Promise<DeckPagesFile> {
    if (!extracted.record?.pages && !extracted.hasForeignTrailingData) return deckPages;
    return mergeDeckPages(deckPages, await readEmbeddedDeckPages(currentBytes));
  }

  private recordWrite(
    action: "write" | "remove",
    slides: number,
    strokes: number,
    byteLength: number,
    startedAt: number,
  ): void {
    this.options.activityLog?.record({
      type: "pdf_ink_written",
      action,
      slides,
      strokes,
      sizeBucket: sizeBucketForBytes(byteLength),
      durationBucket: durationBucketForMs(performance.now() - startedAt),
    });
  }

  private async commitPdfWrite(params: {
    normalizedPath: string;
    deckId: string;
    readStat: { mtime: number; size: number };
    newBytes: Uint8Array;
    baseHash: string;
    originalLength: number;
    originalHash: string;
  }): Promise<{ status: "ok" | "stale" | "read-only" } | { status: "failed"; error: unknown }> {
    const preWriteStat = await this.options.vault.stat(params.normalizedPath);
    if (
      !preWriteStat ||
      preWriteStat.size !== params.readStat.size ||
      preWriteStat.mtime !== params.readStat.mtime
    ) {
      return { status: "stale" };
    }
    this.writingPaths.add(params.normalizedPath);
    try {
      const outcome = await safeJournaledPdfWrite({
        journal: this.options.journal,
        vault: this.options.vault,
        pdfPath: params.normalizedPath,
        newBytes: params.newBytes,
        baseHash: params.baseHash,
        originalLength: params.originalLength,
        originalHash: params.originalHash,
        baseMtimeMs: params.readStat.mtime,
        now: this.now,
      });
      if (!outcome.ok) {
        if (outcome.readOnly) {
          this.notifyBlockedOnce(params.deckId, "read_only");
          return { status: "read-only" };
        }
        if (outcome.backupFailed) this.logSkipped("backup_failed");
        this.options.activityLog?.recordError(outcome.error, "plugin");
        return { status: "failed", error: outcome.error };
      }
      this.ownWriteStats.set(params.normalizedPath, { mtime: outcome.mtime, size: outcome.size });
      return { status: "ok" };
    } finally {
      this.writingPaths.delete(params.normalizedPath);
    }
  }

  async replaceConvertedPdf(params: {
    pdfPath: string;
    newBytes: Uint8Array;
    expectedBaseHash: string;
    readStat: { mtime: number; size: number };
  }): Promise<{ status: "ok" | "stale" | "read-only" } | { status: "failed"; error: unknown }> {
    const normalizedPath = normalizeSlashPath(params.pdfPath);
    return runLocked(this.locks, normalizedPath, async () => {
      const preWriteStat = await this.options.vault.stat(normalizedPath);
      if (
        !preWriteStat ||
        preWriteStat.size !== params.readStat.size ||
        preWriteStat.mtime !== params.readStat.mtime
      ) {
        return { status: "stale" };
      }
      const newHash = await computePdfSha256Hex(params.newBytes);
      this.writingPaths.add(normalizedPath);
      try {
        const outcome = await safeJournaledPdfWrite({
          journal: this.options.journal,
          vault: this.options.vault,
          pdfPath: normalizedPath,
          newBytes: params.newBytes,
          baseHash: params.expectedBaseHash,
          originalLength: params.newBytes.byteLength,
          originalHash: newHash,
          baseMtimeMs: params.readStat.mtime,
          now: this.now,
        });
        if (!outcome.ok) {
          if (outcome.readOnly) {
            this.logSkipped("read_only");
            return { status: "read-only" };
          }
          if (outcome.backupFailed) this.logSkipped("backup_failed");
          this.options.activityLog?.recordError(outcome.error, "plugin");
          return { status: "failed", error: outcome.error };
        }
        this.ownWriteStats.set(normalizedPath, { mtime: outcome.mtime, size: outcome.size });
        return { status: "ok" };
      } finally {
        this.writingPaths.delete(normalizedPath);
      }
    });
  }

  async recoverPath(pdfPath: string): Promise<RecoveryOutcome> {
    const normalized = normalizeSlashPath(pdfPath);
    return runLocked(this.locks, normalized, async () => {
      this.writingPaths.add(normalized);
      try {
        const outcome = await recoverPendingPdfWrite({
          journal: this.options.journal,
          vault: this.options.vault,
          pdfPath: normalized,
        });
        if (outcome.status === "restored") {
          const st = await this.options.vault.stat(normalized);
          if (st) this.ownWriteStats.set(normalized, { mtime: st.mtime, size: st.size });
          this.options.activityLog?.record({
            type: "pdf_ink_recovered",
            sizeBucket: sizeBucketForBytes(outcome.byteLength),
          });
        } else if (outcome.status === "unrecognized-invalid" && !this.notifiedRecoveryPaths.has(normalized)) {
          this.notifiedRecoveryPaths.add(normalized);
          this.options.notify?.(
            "Slide Ink found a damaged PDF that did not match its backup and left the file unchanged.",
            9000,
          );
        }
        return outcome;
      } catch (error) {
        this.options.activityLog?.recordError(error, "plugin");
        return { status: "failed", error };
      } finally {
        this.writingPaths.delete(normalized);
      }
    });
  }

  async recoverAll(): Promise<Array<{ pdfPath: string; outcome: RecoveryOutcome }>> {
    let records: PendingPdfWriteRecord[];
    try {
      records = await this.options.journal.getAll();
    } catch {
      return [];
    }
    const results: Array<{ pdfPath: string; outcome: RecoveryOutcome }> = [];
    for (const rec of records) {
      results.push({ pdfPath: rec.pdfPath, outcome: await this.recoverPath(rec.pdfPath) });
    }
    return results;
  }

  scheduleSync(request: SyncDeckInkRequest): Promise<SyncDeckInkOutcome> {
    const sync = request.trigger === "close" ? this.syncOnceIdle(request) : this.syncDeckInkToPdf(request);
    return sync.catch((error: unknown) => {
      this.options.activityLog?.recordError(error, "plugin");
      return { status: "failed", error };
    });
  }

  dispose(): void {
    this.disposed = true;
  }

  private async syncOnceIdle(request: SyncDeckInkRequest): Promise<SyncDeckInkOutcome> {
    await delay(0);
    for (;;) {
      const outcome = await this.syncDeckInkToPdf(request);
      if (this.disposed || outcome.status !== "skipped" || outcome.reason !== "busy") return outcome;
      await delay(BUSY_RETRY_MS);
    }
  }

  async syncDeckInkToPdf(request: SyncDeckInkRequest): Promise<SyncDeckInkOutcome> {
    const normalizedPath = normalizeSlashPath(request.pdfPath);
    if (this.isBusy()) return { status: "skipped", reason: "busy" };
    return runLocked(this.locks, normalizedPath, async () => {
      try {
        return await this.runSyncLocked(normalizedPath, request);
      } catch (error) {
        this.options.activityLog?.recordError(error, "plugin");
        return { status: "failed", error };
      }
    });
  }

  private async runSyncLocked(
    normalizedPath: string,
    request: SyncDeckInkRequest,
  ): Promise<SyncDeckInkOutcome> {
    const startedAt = performance.now();
    const { vault, storage, saveCoordinator } = this.options;
    const inkDisabled = this.options.getSettings().writeInkToPdf === false;
    const allowInk = !inkDisabled && !this.isDeckOptedOut(request.deckId);
    const skip = (
      reason: Extract<SyncDeckInkOutcome, { status: "skipped" }>["reason"],
    ): SyncDeckInkOutcome => ({ status: "skipped", reason });

    const extraInkSnapshot = request.extraInk && snapshotInkMap(request.extraInk);
    const extraPagesSnapshot = request.extraPages && snapshotDeckPages(request.extraPages);

    if (this.isBusy()) return skip("busy");
    if (!(await vault.exists(normalizedPath))) return skip("missing-file");
    const initialStat = await vault.stat(normalizedPath);
    if (!initialStat) return skip("missing-file");
    if (request.trigger === "idle" && initialStat.size > this.idleMaxBytes) return skip("idle-large-file");

    const storedPages = await storage.loadDeckPages(request.deckId);
    const deckPages = extraPagesSnapshot ? mergeDeckPages(storedPages, extraPagesSnapshot) : storedPages;
    if (!allowInk && deckPages.pages.length === 0) return skip(inkDisabled ? "disabled" : "opted-out");

    const hadLocalChange = (request.hadLocalInkChange ?? true) || Boolean(request.hadLocalPagesChange);
    if (request.trigger !== "manual" && !hadLocalChange) {
      const allowed = shouldWritePdfInkForSession({
        hadLocalInkChange: false,
        manualTrigger: false,
        newestInkMtimeMs: await storage.getNewestInkMtimeMs(request.deckId),
        pdfMtimeMs: initialStat.mtime,
        nowMs: this.now(),
        staleThresholdMs: this.staleUnwrittenInkMs,
      });
      if (!allowed) return skip("no-local-change");
    }

    await saveCoordinator.flushDeck(request.deckId);
    const allInk = await storage.loadAllSlideInk(request.deckId);
    for (const extraMap of [saveCoordinator.getPendingDeckInk(request.deckId), extraInkSnapshot]) {
      if (!extraMap) continue;
      for (const [slide, localInk] of extraMap) {
        const existing = allInk.get(slide);
        allInk.set(slide, existing ? mergeSlideInk(existing, localInk) : localInk);
      }
    }

    const layers = await storage.loadDeckLayers(request.deckId);
    const hasSlideContent = (key: number): boolean => slideHasContent(allInk.get(key));
    const hasVisibleSlides = visibleInsertedPages(deckPages, hasSlideContent).length > 0;
    if (!allowInk && !hasVisibleSlides && deckPages.pages.length === 0) {
      return skip(inkDisabled ? "disabled" : "opted-out");
    }

    const effectiveInk = allowInk ? allInk : new Map<number, SlideInk>();
    const availableImages = new Set<string>();
    if (allowInk) {
      for (const file of collectItemImageFiles(effectiveInk, layers.layers)) {
        if (await storage.hasImageAsset(request.deckId, file)) availableImages.add(file);
      }
    }
    const nextInkHash = allowInk
      ? await computeInkHash(effectiveInk, { layers: layers.layers, availableImages })
      : "";

    if (Boolean(nextInkHash) || hasVisibleSlides) {
      const approval = await this.ensureLargePdfApproved(request.deckId, initialStat.size, request.trigger);
      if (approval !== "ok") return skip(approval);
    }

    for (let attempt = 0; attempt <= MAX_FRESHNESS_RETRIES; attempt++) {
      const readStat = await vault.stat(normalizedPath);
      if (!readStat) return skip("missing-file");
      if (request.trigger === "idle" && readStat.size > this.idleMaxBytes) return skip("idle-large-file");

      let currentBytes: Uint8Array | null = new Uint8Array(await vault.readBinary(normalizedPath));
      const extracted = extractOriginalPdfBytes(currentBytes);
      const currentOriginalHash = await computePdfSha256Hex(extracted.originalBytes);
      if (request.expectedOriginalHash && currentOriginalHash !== request.expectedOriginalHash) {
        this.logSkipped("original_changed");
        return skip("original-changed");
      }

      const mergedPages = await this.mergePdfEmbeddedPages(deckPages, extracted, currentBytes);
      const hasMergedVisibleSlides = visibleInsertedPages(mergedPages, hasSlideContent).length > 0;

      if (!allowInk && !hasMergedVisibleSlides && !extracted.record?.pages) {
        return skip(inkDisabled ? "disabled" : "opted-out");
      }
      if (
        !nextInkHash &&
        !hasMergedVisibleSlides &&
        !extracted.hasAppendedInk &&
        !extracted.hasForeignTrailingData
      ) {
        return skip("unchanged");
      }
      if (
        nextInkHash &&
        !hasMergedVisibleSlides &&
        extracted.hasAppendedInk &&
        extracted.record?.ink === nextInkHash &&
        !extracted.record?.pages
      ) {
        return skip("unchanged");
      }

      if (Boolean(nextInkHash) || hasMergedVisibleSlides) {
        const wasApproved = this.isLargePdfApproved(request.deckId);
        const approval = await this.ensureLargePdfApproved(
          request.deckId,
          extracted.originalBytes.byteLength,
          request.trigger,
        );
        if (approval !== "ok") return skip(approval);
        if (!wasApproved && extracted.originalBytes.byteLength > this.largeThresholdBytes) continue;
      }

      if (!extracted.hasAppendedInk) {
        await this.maybeRecordConversionBaseline(
          request.deckId,
          normalizedPath,
          request.sourcePath,
          readStat.mtime,
        );
      }

      const existingReuse = loadDeckReuseTable(this.reuseTables, this.options.reuseStore, request.deckId);
      const result = await writeInkToPdfBytes(currentBytes, effectiveInk, this.options.strokeOutline, {
        deckId: request.deckId,
        layers: layers.layers,
        availableImages,
        readImageBytes: (file) => storage.readImageAsset(request.deckId, file),
        pages: mergedPages,
        hasContent: hasSlideContent,
        inkHash: nextInkHash,
        reuseTable: existingReuse,
      });
      if (result.status === "unchanged") return skip("unchanged");
      if (result.status === "blocked") {
        this.notifyBlockedOnce(request.deckId, result.reason);
        this.logSkipped(result.reason);
        return skip(result.reason);
      }
      if (bytesEqual(result.bytes, currentBytes)) return skip("unchanged");
      if (this.isBusy()) return skip("busy");

      const baseHash = extracted.hasAppendedInk
        ? await computePdfSha256Hex(currentBytes)
        : currentOriginalHash;
      currentBytes = null;
      const commit = await this.commitPdfWrite({
        normalizedPath,
        deckId: request.deckId,
        readStat,
        newBytes: result.bytes,
        baseHash,
        originalLength: result.originalLength,
        originalHash: currentOriginalHash,
      });
      if (commit.status === "stale") {
        if (attempt < MAX_FRESHNESS_RETRIES) continue;
        this.logSkipped("changed_during_write");
        return skip("changed-during-write");
      }
      if (commit.status === "read-only") {
        this.logSkipped("read_only");
        return skip("read-only");
      }
      if (commit.status === "failed") return { status: "failed", error: commit.error };

      if (result.status === "removed") {
        deleteDeckReuseTable(this.reuseTables, this.options.reuseStore, request.deckId);
        this.recordWrite("remove", 0, 0, result.bytes.byteLength, startedAt);
        return { status: "removed" };
      }
      if (result.reuseTable) {
        saveDeckReuseTable(this.reuseTables, this.options.reuseStore, request.deckId, result.reuseTable);
      }
      this.recordWrite("write", result.slidesWithInk, result.strokeCount, result.bytes.byteLength, startedAt);
      return {
        status: "written",
        slides: result.slidesWithInk,
        strokes: result.strokeCount,
        inkHash: result.inkHash,
      };
    }

    this.logSkipped("changed_during_write");
    return skip("changed-during-write");
  }

  async removeInkFromPdf(params: { pdfPath: string; deckId?: string }): Promise<RemovePdfInkOutcome> {
    const normalizedPath = normalizeSlashPath(params.pdfPath);
    const { vault, storage } = this.options;
    return runLocked(this.locks, normalizedPath, async () => {
      try {
        const startedAt = performance.now();
        let resolvedDeckId = params.deckId;

        for (let attempt = 0; attempt <= MAX_FRESHNESS_RETRIES; attempt++) {
          const readStat = await vault.stat(normalizedPath);
          if (!readStat) return { status: "failed", error: new Error("PDF file not found") };

          let currentBytes: Uint8Array | null = new Uint8Array(await vault.readBinary(normalizedPath));
          const extracted = extractOriginalPdfBytes(currentBytes);
          const deckId = resolvedDeckId ?? (await computeDeckId(extracted.originalBytes));
          resolvedDeckId = deckId;
          await this.addDeckToSettingList("pdfInkOptOutDecks", deckId);

          const mergedPages = await this.mergePdfEmbeddedPages(
            await storage.loadDeckPages(deckId),
            extracted,
            currentBytes,
          );
          const allInk = await storage.loadAllSlideInk(deckId);
          const removed = await removeInkFromPdfBytes(currentBytes, {
            pages: mergedPages,
            deckId,
            hasContent: (key) => slideHasContent(allInk.get(key)),
          });
          if (removed.status === "unchanged") return { status: "unchanged", deckId };
          if (removed.status === "blocked") {
            this.notifyBlockedOnce(deckId, removed.reason);
            return { status: "blocked", reason: removed.reason, deckId };
          }

          const baseHash = await computePdfSha256Hex(currentBytes);
          const originalHash = await computePdfSha256Hex(extracted.originalBytes);
          currentBytes = null;
          const commit = await this.commitPdfWrite({
            normalizedPath,
            deckId,
            readStat,
            newBytes: removed.bytes,
            baseHash,
            originalLength: removed.originalLength,
            originalHash,
          });
          if (commit.status === "stale") {
            if (attempt < MAX_FRESHNESS_RETRIES) continue;
            this.logSkipped("changed_during_write");
            return { status: "skipped", reason: "changed-during-write", deckId };
          }
          if (commit.status === "read-only") return { status: "blocked", reason: "read-only", deckId };
          if (commit.status === "failed") return { status: "failed", error: commit.error };

          deleteDeckReuseTable(this.reuseTables, this.options.reuseStore, deckId);
          this.recordWrite("remove", 0, 0, removed.bytes.byteLength, startedAt);
          return { status: "removed", deckId };
        }
        return { status: "skipped", reason: "changed-during-write", deckId: resolvedDeckId ?? "" };
      } catch (error) {
        this.options.activityLog?.recordError(error, "plugin");
        return { status: "failed", error };
      }
    });
  }

  async enableInkForDeck(deckId: string): Promise<void> {
    const prefix = `${deckId}:`;
    for (const key of Array.from(this.notifiedDecks)) {
      if (key.startsWith(prefix)) this.notifiedDecks.delete(key);
    }
    await this.options.updateSettings((s) => {
      s.writeInkToPdf = true;
      s.pdfInkOptOutDecks = (s.pdfInkOptOutDecks ?? []).filter((id) => id !== deckId);
    });
  }

  private async maybeRecordConversionBaseline(
    deckId: string,
    pdfPath: string,
    explicitSourcePath: string | undefined,
    pdfMtimeMs: number,
  ): Promise<void> {
    const inferredSource =
      explicitSourcePath ??
      (pdfPath.toLowerCase().endsWith(".pptx.pdf") ? pdfPath.slice(0, -4) : undefined);
    if (!inferredSource) return;

    const existingMeta = await this.options.storage.readDeckMeta(deckId);
    if (existingMeta?.sourceHash || existingMeta?.originalPdfMtimeMs !== undefined) return;

    const normSource = normalizeSlashPath(inferredSource);
    let sourceHash: string | undefined;
    try {
      if (await this.options.vault.exists(normSource)) {
        const srcStat = await this.options.vault.stat(normSource);
        if (srcStat && srcStat.mtime <= pdfMtimeMs) {
          sourceHash = await computePdfSha256Hex(await this.options.vault.readBinary(normSource));
        }
      }
    } catch {
      void 0;
    }

    await this.options.storage.recordConversionBaseline(deckId, pdfPath, normSource, {
      sourceHash,
      originalPdfMtimeMs: pdfMtimeMs,
    });
  }
}
