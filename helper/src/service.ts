import { mkdtemp, rename, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isConvertedSourceChanged } from "../../src/deck/sourceChanged";
import {
  ExecAbortError,
  ExecTimeoutError,
  convertSourceToPdf,
  createDefaultToolLocator,
  defaultExecFile,
} from "./converters";
import { isSlideInkExportPackage } from "./exportMarker";
import { sha256OriginalPdfFile, sha256Source } from "./hash";
import {
  getConverterKind,
  getPdfPathForSource,
  getSourcePathFromPdf,
  isExportedInkSlidePath,
  isSupportedSlidePath,
  normalizeVaultPath,
  resolveVaultFilePath,
} from "./paths";
import { atomicReplaceFile, validatePdfFile } from "./pdf";
import { waitForSourceReady } from "./stability";
import { HelperStore } from "./store";
import type {
  ConversionMode,
  ConversionOutcome,
  ConversionRecord,
  ConversionServiceConfig,
  ConverterKind,
  ExecFileRunner,
  RenameOutcome,
  SkipReason,
  SourceConversionState,
  ToolLocator,
} from "./types";

interface PendingSlot {
  mode: ConversionMode;
  resolvers: Array<(outcome: ConversionOutcome) => void>;
}

interface QueueItem extends PendingSlot {
  sourcePath: string;
}

const MODE_PRIORITY: Record<ConversionMode, number> = { auto: 0, retry: 1, force: 2 };
const NOT_READY_TEXT = {
  "icloud-timeout": "iCloud download timed out",
  "unstable-timeout": "file did not stop changing",
  empty: "file is empty",
} as const;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function summarizeError(raw: string): string {
  const first = raw.split(/\r?\n/)[0]?.trim() || "conversion failed";
  return first.length <= 120 ? first : `${first.slice(0, 117)}...`;
}

const skipped = (sourcePath: string, reason: SkipReason): ConversionOutcome => ({
  status: "skipped",
  sourcePath,
  pdfPath: getPdfPathForSource(sourcePath),
  reason,
});

const failed = (sourcePath: string, error: string, timedOut?: boolean): ConversionOutcome => ({
  status: "failed",
  sourcePath,
  pdfPath: getPdfPathForSource(sourcePath),
  error,
  ...(timedOut !== undefined ? { timedOut } : {}),
});

const isRecordOutdated = (
  record: ConversionRecord,
  sourceHash: string,
  sourceMtimeMs: number,
): boolean =>
  isConvertedSourceChanged({
    currentSourceHash: sourceHash,
    recordedSourceHash: record.sourceHash,
    sourceMtimeMs,
    originalPdfMtimeMs: record.pdfMtimeMs,
    recordedSourceMtimeMs: record.sourceMtimeMs,
  });

export function formatMissingToolMessage(tool: ConverterKind): string {
  if (tool === "libreoffice") {
    return (
      "Slide Ink Helper: LibreOffice is not installed. " +
      "Install LibreOffice to convert .pptx, .ppt, and .odp files."
    );
  }
  return "Slide Ink Helper: Keynote is not installed. Install Keynote to convert .key files.";
}

export class SlideConversionService {
  private readonly vaultRoot: string;
  private readonly store: HelperStore;
  private readonly execFile: ExecFileRunner;
  private readonly toolLocator: ToolLocator;

  private readonly queue: QueueItem[] = [];
  private readonly pendingByPath = new Map<string, QueueItem>();
  private readonly debounceTimers = new Map<string, number>();
  private readonly failedHashes = new Map<string, string>();
  private readonly notifiedFailures = new Map<string, string>();
  private readonly notifiedMissingTools = new Set<ConverterKind>();
  private readonly idleWaiters: Array<() => void> = [];

  private activeSourcePath: string | null = null;
  private reenqueueActive: PendingSlot | null = null;
  private running = false;
  private pendingRenames = 0;
  private renameChain: Promise<unknown> = Promise.resolve();
  private disposed = false;
  private abortController = new AbortController();

  constructor(private readonly config: ConversionServiceConfig) {
    this.vaultRoot = path.resolve(config.vaultRoot);
    this.store = new HelperStore(config.persistence);
    this.execFile = config.execFile ?? defaultExecFile;
    this.toolLocator = config.toolLocator ?? createDefaultToolLocator();
  }

  init(): Promise<void> {
    return this.store.ensureLoaded();
  }

  getStore(): HelperStore {
    return this.store;
  }

  getQueueDepth(): number {
    return this.queue.length + (this.running ? 1 : 0);
  }

  scheduleAuto(vaultPath: string): void {
    if (this.disposed) return;
    const normalized = normalizeVaultPath(vaultPath);
    if (!getConverterKind(normalized) || isExportedInkSlidePath(normalized)) return;
    this.clearDebounce(normalized);
    this.debounceTimers.set(
      normalized,
      window.setTimeout(() => {
        this.debounceTimers.delete(normalized);
        void this.enqueue(normalized, "auto");
      }, this.config.debounceMs ?? 400),
    );
  }

  handleFileRename(oldVaultPath: string, newVaultPath: string): Promise<RenameOutcome> {
    return this.enqueueRename(() => this.runFileRename(oldVaultPath, newVaultPath));
  }

  handleFolderRename(oldFolderPath: string, newFolderPath: string): Promise<RenameOutcome> {
    return this.enqueueRename(() => this.runFolderRename(oldFolderPath, newFolderPath));
  }

  async inspectSourceState(vaultPath: string): Promise<SourceConversionState> {
    await this.store.ensureLoaded();
    const sourcePath = normalizeVaultPath(vaultPath);
    if (!getConverterKind(sourcePath)) return "unsupported";
    const pdfPath = getPdfPathForSource(sourcePath);
    const absSource = this.tryResolve(sourcePath);
    const absPdf = this.tryResolve(pdfPath);
    if (!absSource || !absPdf) return "missing-source";

    const sourceStat = await stat(absSource).catch(() => null);
    if (!sourceStat) return "missing-source";

    const existingPdf = await this.inspectExistingPdf(absPdf, pdfPath);
    if (!existingPdf.exists) return "missing";
    if (!existingPdf.owned) return "not-owned";

    const sourceHash = await sha256Source(absSource).catch(() => null);
    if (sourceHash === null) return "missing-source";
    return isRecordOutdated(existingPdf.record, sourceHash, sourceStat.mtimeMs)
      ? "outdated"
      : "up-to-date";
  }

  async convertCurrentWithConfirmation(
    vaultPath: string,
    confirmReconvert: (pdfPath: string) => Promise<boolean>,
  ): Promise<ConversionOutcome> {
    const sourcePath = normalizeVaultPath(vaultPath);
    const pdfPath = getPdfPathForSource(sourcePath);
    const state = await this.inspectSourceState(sourcePath);
    if (state === "unsupported") return skipped(sourcePath, "unsupported");
    if (state === "not-owned") {
      this.notifyNotOwned(pdfPath);
      return skipped(sourcePath, "not-owned");
    }
    if (state === "up-to-date" && !(await confirmReconvert(pdfPath))) {
      return skipped(sourcePath, "cancelled");
    }
    return this.enqueue(sourcePath, "force");
  }

  enqueue(vaultPath: string, mode: ConversionMode = "auto"): Promise<ConversionOutcome> {
    const normalized = normalizeVaultPath(vaultPath);
    if (this.disposed) return Promise.resolve(skipped(normalized, "aborted"));
    if (!getConverterKind(normalized)) return Promise.resolve(skipped(normalized, "unsupported"));
    if (mode !== "force" && isExportedInkSlidePath(normalized)) {
      return Promise.resolve(skipped(normalized, "exported-ink"));
    }
    this.clearDebounce(normalized);

    return new Promise<ConversionOutcome>((resolve) => {
      const mergeInto = (slot: PendingSlot) => {
        if (MODE_PRIORITY[mode] > MODE_PRIORITY[slot.mode]) slot.mode = mode;
        slot.resolvers.push(resolve);
      };
      const existing = this.pendingByPath.get(normalized);
      if (existing) return mergeInto(existing);
      if (this.activeSourcePath === normalized) {
        if (this.reenqueueActive) mergeInto(this.reenqueueActive);
        else this.reenqueueActive = { mode, resolvers: [resolve] };
        return;
      }
      const item: QueueItem = { sourcePath: normalized, mode, resolvers: [resolve] };
      this.queue.push(item);
      this.pendingByPath.set(normalized, item);
      if (!this.running) void this.processQueue();
    });
  }

  convertAll(
    vaultPaths: readonly string[],
    mode: ConversionMode = "auto",
  ): Promise<ConversionOutcome[]> {
    const unique = new Set<string>();
    for (const rawPath of vaultPaths) {
      const norm = normalizeVaultPath(rawPath);
      if (norm && getConverterKind(norm)) unique.add(norm);
    }
    return Promise.all([...unique].map((p) => this.enqueue(p, mode)));
  }

  drain(): Promise<void> {
    return this.isIdle() ? Promise.resolve() : new Promise((r) => this.idleWaiters.push(r));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.debounceTimers.values()) window.clearTimeout(timer);
    this.debounceTimers.clear();
    this.abortController.abort();

    const abortSlot = (sourcePath: string, resolvers: readonly ((o: ConversionOutcome) => void)[]) => {
      const outcome = skipped(sourcePath, "aborted");
      for (const resolve of resolvers) resolve(outcome);
    };
    while (this.queue.length > 0) {
      const item = this.queue.shift()!;
      this.pendingByPath.delete(item.sourcePath);
      abortSlot(item.sourcePath, item.resolvers);
    }
    if (this.reenqueueActive) {
      abortSlot(this.activeSourcePath ?? "", this.reenqueueActive.resolvers);
      this.reenqueueActive = null;
    }
    this.notifyIdleIfDone();
  }

  private clearDebounce(sourcePath: string): void {
    const timer = this.debounceTimers.get(sourcePath);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      this.debounceTimers.delete(sourcePath);
    }
  }

  private clearFailure(sourcePath: string): void {
    this.failedHashes.delete(sourcePath);
    this.notifiedFailures.delete(sourcePath);
  }

  private tryResolve(vaultPath: string): string | null {
    try {
      return resolveVaultFilePath(this.vaultRoot, vaultPath);
    } catch {
      return null;
    }
  }

  private isIdle(): boolean {
    return (
      !this.running &&
      this.queue.length === 0 &&
      this.debounceTimers.size === 0 &&
      this.pendingRenames === 0
    );
  }

  private notifyNotOwned(pdfPath: string): void {
    this.config.notify(
      `Slide Ink Helper: Skipped ${pdfPath} because it was not created by Slide Ink Helper.`,
    );
  }

  private enqueueRename(task: () => Promise<RenameOutcome>): Promise<RenameOutcome> {
    if (this.disposed) return Promise.resolve({ action: "noop" });
    this.pendingRenames += 1;
    const wrapped = this.renameChain.then(task, task).finally(() => {
      this.pendingRenames -= 1;
      this.notifyIdleIfDone();
    });
    this.renameChain = wrapped.catch(() => {});
    return wrapped;
  }

  private migrateFailureState(oldSourcePath: string, newSourcePath: string): void {
    if (oldSourcePath === newSourcePath) return;
    for (const map of [this.failedHashes, this.notifiedFailures]) {
      const val = map.get(oldSourcePath);
      if (val !== undefined) {
        map.delete(oldSourcePath);
        map.set(newSourcePath, val);
      }
    }
  }

  private async tryMoveVerifiedRecord(
    record: ConversionRecord,
    nextSourcePath: string,
    nextPdfPath: string,
  ): Promise<boolean> {
    const absNextPdf = this.tryResolve(nextPdfPath);
    if (!absNextPdf || (await this.safeHashFile(absNextPdf)) !== record.pdfHash) return false;
    await this.store.moveRecord(record.pdfPath, nextSourcePath, nextPdfPath);
    this.migrateFailureState(record.sourcePath, nextSourcePath);
    return true;
  }

  private async runFolderRename(
    oldFolderPath: string,
    newFolderPath: string,
  ): Promise<RenameOutcome> {
    await this.store.ensureLoaded();
    const oldNorm = normalizeVaultPath(oldFolderPath);
    const newNorm = normalizeVaultPath(newFolderPath);
    if (!oldNorm || !newNorm || oldNorm === newNorm) return { action: "noop" };
    if (isSupportedSlidePath(oldNorm) || isSupportedSlidePath(newNorm)) {
      return this.runFileRename(oldNorm, newNorm);
    }

    const oldPrefix = `${oldNorm}/`;
    const newPrefix = `${newNorm}/`;
    let movedCount = 0;
    for (const record of Object.values(this.store.getAllRecords())) {
      if (!record.pdfPath.startsWith(oldPrefix) || !record.sourcePath.startsWith(oldPrefix)) continue;
      this.clearDebounce(record.sourcePath);
      const moved = await this.tryMoveVerifiedRecord(
        record,
        `${newPrefix}${record.sourcePath.slice(oldPrefix.length)}`,
        `${newPrefix}${record.pdfPath.slice(oldPrefix.length)}`,
      );
      if (moved) movedCount += 1;
    }
    return movedCount > 0 ? { action: "moved-folder-records", movedCount } : { action: "noop" };
  }

  private async runFileRename(oldVaultPath: string, newVaultPath: string): Promise<RenameOutcome> {
    await this.store.ensureLoaded();
    const oldNorm = normalizeVaultPath(oldVaultPath);
    const newNorm = normalizeVaultPath(newVaultPath);
    if (!oldNorm || !newNorm || oldNorm === newNorm) return { action: "noop" };
    this.clearDebounce(oldNorm);

    const oldIsSlide = isSupportedSlidePath(oldNorm);
    const newIsSlide = isSupportedSlidePath(newNorm);
    if (oldIsSlide && newIsSlide) return this.handleSlideSourceRename(oldNorm, newNorm);
    if (!oldIsSlide && newIsSlide) {
      this.scheduleAuto(newNorm);
      return { action: "scheduled-auto" };
    }
    if (getSourcePathFromPdf(oldNorm) !== null) {
      const oldRecord = this.store.getRecord(oldNorm);
      const newSourcePath = getSourcePathFromPdf(newNorm);
      if (
        oldRecord &&
        newSourcePath &&
        (await this.tryMoveVerifiedRecord(oldRecord, newSourcePath, newNorm))
      ) {
        return { action: "moved-record" };
      }
    }
    return { action: "noop" };
  }

  private async syncMovedSource(
    oldSourcePath: string,
    newSourcePath: string,
    record: ConversionRecord,
    absNewSource: string,
    moveFromPdfPath?: string,
  ): Promise<boolean> {
    if (moveFromPdfPath) {
      await this.store.moveRecord(moveFromPdfPath, newSourcePath, getPdfPathForSource(newSourcePath));
    }
    this.migrateFailureState(oldSourcePath, newSourcePath);
    const newSourceHash = await sha256Source(absNewSource).catch(() => null);
    const changed = newSourceHash !== null && newSourceHash !== record.sourceHash;
    if (changed) this.scheduleAuto(newSourcePath);
    return changed;
  }

  private async handleSlideSourceRename(
    oldSourcePath: string,
    newSourcePath: string,
  ): Promise<RenameOutcome> {
    const oldPdfPath = getPdfPathForSource(oldSourcePath);
    const newPdfPath = getPdfPathForSource(newSourcePath);
    const absNewSource = this.tryResolve(newSourcePath);
    const absOldPdf = this.tryResolve(oldPdfPath);
    const absNewPdf = this.tryResolve(newPdfPath);
    if (!absNewSource || !absOldPdf || !absNewPdf) return { action: "noop" };

    const existingNew = this.store.getRecord(newPdfPath);
    const oldRecord = this.store.getRecord(oldPdfPath);
    if (existingNew && !oldRecord && (await this.safeHashFile(absNewPdf)) === existingNew.pdfHash) {
      const changed = await this.syncMovedSource(
        oldSourcePath,
        newSourcePath,
        existingNew,
        absNewSource,
      );
      return { action: changed ? "scheduled-auto" : "noop" };
    }
    if (!oldRecord) {
      this.scheduleAuto(newSourcePath);
      return { action: "scheduled-auto" };
    }

    const oldPdfHash = await this.safeHashFile(absOldPdf);
    const newPdfHash = await this.safeHashFile(absNewPdf);
    if (newPdfHash !== null) {
      if (newPdfHash !== oldRecord.pdfHash) return { action: "skipped-target-exists" };
      await this.syncMovedSource(oldSourcePath, newSourcePath, oldRecord, absNewSource, oldPdfPath);
      return { action: "moved-record" };
    }
    if (oldPdfHash !== null) {
      if (oldPdfHash !== oldRecord.pdfHash) return { action: "noop" };
      try {
        if (this.config.moveFile) await this.config.moveFile(oldPdfPath, newPdfPath);
        else await rename(absOldPdf, absNewPdf);
      } catch {
        return { action: "skipped-target-exists" };
      }
      await this.syncMovedSource(oldSourcePath, newSourcePath, oldRecord, absNewSource, oldPdfPath);
      return { action: "moved-pdf" };
    }

    await this.store.deleteRecord(oldPdfPath);
    this.scheduleAuto(newSourcePath);
    return { action: "scheduled-auto" };
  }

  private async safeHashFile(absPath: string): Promise<string | null> {
    try {
      return (await stat(absPath)).isFile() ? await sha256OriginalPdfFile(absPath) : null;
    } catch {
      return null;
    }
  }

  private failWithNotice(
    sourcePath: string,
    failureKey: string,
    shortReason: string,
    mode: ConversionMode,
    error: string,
    opts?: { hash?: string; timedOut?: boolean },
  ): ConversionOutcome {
    if (opts?.hash) this.failedHashes.set(sourcePath, opts.hash);
    if (mode !== "auto" || this.notifiedFailures.get(sourcePath) !== failureKey) {
      this.notifiedFailures.set(sourcePath, failureKey);
      this.config.notify(
        `Slide Ink Helper: Failed to convert ${path.basename(sourcePath)} (${shortReason}).`,
      );
    }
    return failed(sourcePath, error, opts?.timedOut);
  }

  private notifyIdleIfDone(): void {
    if (!this.isIdle()) return;
    while (this.idleWaiters.length > 0) this.idleWaiters.shift()?.();
  }

  private async processQueue(): Promise<void> {
    this.running = true;
    try {
      while (!this.disposed && this.queue.length > 0) {
        const item = this.queue.shift()!;
        this.pendingByPath.delete(item.sourcePath);
        this.activeSourcePath = item.sourcePath;
        const outcome = await this.runSingle(item.sourcePath, item.mode).catch((error) =>
          failed(item.sourcePath, errorMessage(error)),
        );
        const reenqueue = this.reenqueueActive;
        this.reenqueueActive = null;
        this.activeSourcePath = null;
        for (const resolve of item.resolvers) resolve(outcome);
        if (reenqueue && !this.disposed) {
          const nextItem: QueueItem = { sourcePath: item.sourcePath, ...reenqueue };
          this.queue.push(nextItem);
          this.pendingByPath.set(item.sourcePath, nextItem);
        }
      }
    } finally {
      this.running = false;
      this.activeSourcePath = null;
      this.notifyIdleIfDone();
    }
  }

  private async runSingle(sourcePath: string, mode: ConversionMode): Promise<ConversionOutcome> {
    await this.store.ensureLoaded();
    const pdfPath = getPdfPathForSource(sourcePath);
    const tool = getConverterKind(sourcePath)!;

    let absSource: string;
    let absPdf: string;
    try {
      absSource = resolveVaultFilePath(this.vaultRoot, sourcePath);
      absPdf = resolveVaultFilePath(this.vaultRoot, pdfPath);
    } catch (error) {
      const msg = errorMessage(error);
      return this.failWithNotice(sourcePath, "invalid-path", summarizeError(msg), mode, msg);
    }

    const ready = await waitForSourceReady(absSource, {
      ...this.config.stability,
      execFile: this.execFile,
      signal: this.abortController.signal,
    });
    if (!ready.ready) {
      if (ready.reason === "aborted") return skipped(sourcePath, "aborted");
      if (ready.reason === "missing") return skipped(sourcePath, "missing-source");
      const short = NOT_READY_TEXT[ready.reason];
      return this.failWithNotice(
        sourcePath,
        ready.reason,
        short,
        mode,
        `Source file not ready (${short}): ${sourcePath}`,
        { timedOut: ready.reason !== "empty" },
      );
    }

    if (mode !== "force" && (await isSlideInkExportPackage(absSource))) {
      return skipped(sourcePath, "exported-ink");
    }

    let sourceHash: string;
    try {
      sourceHash = await sha256Source(absSource);
    } catch (error) {
      return this.failWithNotice(
        sourcePath,
        "read-error",
        "could not read file",
        mode,
        `Cannot hash source: ${errorMessage(error)}`,
      );
    }

    const existingPdf = await this.inspectExistingPdf(absPdf, pdfPath);
    if (existingPdf.exists) {
      if (!existingPdf.owned) {
        if (mode === "force") this.notifyNotOwned(pdfPath);
        return skipped(sourcePath, "not-owned");
      }
      if (mode !== "force") {
        if (existingPdf.record.sourceHash === sourceHash) {
          return skipped(sourcePath, "unchanged-hash");
        }
        if (!isRecordOutdated(existingPdf.record, sourceHash, ready.mtimeMs)) {
          return skipped(sourcePath, "pdf-newer");
        }
      }
    }

    if (mode === "auto" && this.failedHashes.get(sourcePath) === sourceHash) {
      return skipped(sourcePath, "previous-failure");
    }
    if (mode !== "auto") this.clearFailure(sourcePath);

    const toolPath =
      tool === "libreoffice"
        ? await this.toolLocator.findLibreOffice()
        : await this.toolLocator.findKeynote();
    if (!toolPath) {
      if (!this.notifiedMissingTools.has(tool)) {
        this.notifiedMissingTools.add(tool);
        this.config.notify(formatMissingToolMessage(tool));
      }
      return { status: "missing-tool", sourcePath, pdfPath, tool };
    }
    this.notifiedMissingTools.delete(tool);

    const tempDir = await mkdtemp(path.join(this.config.tempRoot ?? os.tmpdir(), "slide-ink-helper-"));
    try {
      const producedPdf = await convertSourceToPdf(
        tool,
        toolPath,
        absSource,
        tempDir,
        this.execFile,
        {
          timeoutMs: this.config.conversionTimeoutMs ?? 120_000,
          signal: this.abortController.signal,
        },
      );
      const validation = await validatePdfFile(producedPdf);
      if (!validation.valid) {
        return this.failWithNotice(
          sourcePath,
          sourceHash,
          validation.reason,
          mode,
          `Converted PDF failed validation: ${validation.reason}`,
          { hash: sourceHash },
        );
      }

      const preReplace = await this.inspectExistingPdf(absPdf, pdfPath);
      if (preReplace.exists && !preReplace.owned) return skipped(sourcePath, "not-owned");

      await atomicReplaceFile(producedPdf, absPdf);
      const finalStat = await stat(absPdf);
      await this.store.setRecord({
        sourcePath,
        pdfPath,
        sourceHash,
        pdfHash: validation.hash,
        sourceMtimeMs: ready.mtimeMs,
        pdfMtimeMs: finalStat.mtimeMs,
        convertedAt: Date.now(),
      });
      this.clearFailure(sourcePath);
      return {
        status: "converted",
        sourcePath,
        pdfPath,
        pageCount: validation.pageCount,
        sourceHash,
        pdfHash: validation.hash,
      };
    } catch (error) {
      if (error instanceof ExecAbortError || this.abortController.signal.aborted) {
        return skipped(sourcePath, "aborted");
      }
      const timedOut = error instanceof ExecTimeoutError;
      const msg = errorMessage(error);
      return this.failWithNotice(
        sourcePath,
        sourceHash,
        timedOut ? "conversion timed out" : summarizeError(msg),
        mode,
        msg,
        { hash: sourceHash, timedOut },
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async inspectExistingPdf(
    absPdf: string,
    pdfPath: string,
  ): Promise<
    | { exists: false }
    | { exists: true; owned: false; mtimeMs: number }
    | { exists: true; owned: true; mtimeMs: number; record: ConversionRecord }
  > {
    const pdfStat = await stat(absPdf).catch(() => null);
    if (!pdfStat) return { exists: false };
    const record = pdfStat.isFile() ? this.store.getRecord(pdfPath) : undefined;
    const hash = record ? await sha256OriginalPdfFile(absPdf).catch(() => null) : null;
    if (record && hash === record.pdfHash) {
      return { exists: true, owned: true, mtimeMs: pdfStat.mtimeMs, record };
    }
    return { exists: true, owned: false, mtimeMs: pdfStat.mtimeMs };
  }
}
