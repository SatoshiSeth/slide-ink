import { TFile, normalizePath, type App } from "obsidian";
import { convertPptx } from "../convert/convert";
import { createBrowserConvertHost } from "../convert/host";
import type { ConvertHost, ConvertResult } from "../convert/types";
import type { ActivityLog, ConvertErrorCode } from "../report/activityLog";
import { errorMessage } from "../util/errors";
import { hasEncryptedZipEntries, isOle2EncryptedBytes } from "./exportPptxPackage";
import { computeDeckId, computePdfSha256Hex, convertedPdfPathForSource } from "./id";
import { toArrayBuffer } from "./newDeck";
import { mergeDeckPages, serializeDeckPages, slideHasContent } from "./pages";
import { extractOriginalPdfBytes, hasByteSequence } from "./pdfInk";
import type { PdfInkCoordinator } from "./pdfInkCoordinator";
import { bytesEqual, isReadOnlyError } from "./pdfInkRecovery";
import { hasEmbeddedSlides, readEmbeddedDeckPages } from "./pdfPages";
import type { InkSaveCoordinator } from "./saveCoordinator";
import { formatSlideInkSourceComment, readSlideInkSourceHash } from "./sourceComment";
import type { InkStorage } from "./storage";

const MAX_REPLACE_RETRIES = 2;
const PDF_END_SCAN_BYTES = 1024;
const INDEX_WAIT_MS = 2000;
const INDEX_POLL_MS = 50;
const latin1Decoder = new TextDecoder("latin1");
const STARTXREF = new TextEncoder().encode("startxref");
const OLD_FORMAT_STREAM_NAME = Uint8Array.from(
  Array.from("PowerPoint Document").flatMap((c) => [c.charCodeAt(0), 0]),
);

export type ConvertProgressCallback = (done: number, total: number) => void;

export interface OpenConvertedDeckOptions {
  force?: boolean;
  host?: ConvertHost;
  pdfInkCoordinator?: PdfInkCoordinator;
  storage?: InkStorage;
  saveCoordinator?: InkSaveCoordinator;
  activityLog?: ActivityLog;
}

export interface OpenConvertedDeckResult {
  pdfFile: TFile;
  converted: boolean;
  warnings: string[];
  slides?: number;
  durationMs?: number;
  sourceKb?: number;
  pdfKb?: number;
  conversionId?: number;
  keptCopyPath?: string;
}

export interface ExistingConvertedPdfInfo {
  pdfFile: TFile | null;
  madeByBuiltIn: boolean;
  hasInk: boolean;
}

export class ConvertSourceError extends Error {
  readonly code: ConvertErrorCode;

  constructor(code: ConvertErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = "ConvertSourceError";
    this.code = code;
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

interface InFlightEntry {
  force: boolean;
  promise: Promise<OpenConvertedDeckResult>;
  listeners: Set<ConvertProgressCallback>;
  lastProgress: { done: number; total: number } | null;
}

const inFlightConversions = new Map<TFile, InFlightEntry>();
const inFlightMoves = new Map<TFile, Promise<boolean>>();
let nextConversionId = 1;

export function formatConvertWarningsNotice(warnings: readonly string[]): string {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of warnings) {
    const cleaned = raw.trim().replace(/\.+$/, "");
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(cleaned);
  }
  if (unique.length === 0) return "";
  const shown = unique.slice(0, 4);
  const tail = unique.length > shown.length ? `, and ${unique.length - shown.length} more` : "";
  return `Some parts could not be shown: ${shown.join(", ")}${tail}.`;
}

export const formatKeptCopyNotice = (copyPath: string): string =>
  `The earlier PDF had changes that Slide Ink cannot carry over. It is saved as "${copyPath}".`;

export function resolvePptxSourceFile(app: App, file: TFile | null): TFile | null {
  if (!file) return null;
  if (file.extension.toLowerCase() === "pptx") return file;
  if (file.path.toLowerCase().endsWith(".pptx.pdf")) {
    const candidate = app.vault.getAbstractFileByPath(normalizePath(file.path.slice(0, -4)));
    if (candidate instanceof TFile && candidate.extension.toLowerCase() === "pptx") {
      return candidate;
    }
  }
  return null;
}

export async function inspectExistingConvertedPdf(
  app: App,
  sourceFile: TFile,
  storage?: InkStorage,
  saveCoordinator?: InkSaveCoordinator,
): Promise<ExistingConvertedPdfInfo> {
  const convertedPath = normalizePath(convertedPdfPathForSource(sourceFile.path));
  const pdfFile = getVaultTFile(app, convertedPath);
  if (!pdfFile) return { pdfFile: null, madeByBuiltIn: false, hasInk: false };

  const bytes = new Uint8Array(await app.vault.readBinary(pdfFile));
  const madeByBuiltIn = readSlideInkSourceHash(bytes) !== null;
  const extracted = extractOriginalPdfBytes(bytes);
  let hasInk = extracted.hasAppendedInk || hasEmbeddedSlides(bytes);

  if (!hasInk && storage) {
    const deckId = await computeDeckId(extracted.originalBytes);
    await saveCoordinator?.flushDeck(deckId);
    const slides = await storage.loadAllSlideInk(deckId);
    for (const ink of slides.values()) {
      if (slideHasContent(ink)) {
        hasInk = true;
        break;
      }
    }
    if (!hasInk && (await storage.countInsertedSlides(deckId)) > 0) {
      hasInk = true;
    }
  }
  return { pdfFile, madeByBuiltIn, hasInk };
}

function getVaultTFile(app: App, path: string): TFile | null {
  const af = app.vault.getAbstractFileByPath(normalizePath(path));
  return af instanceof TFile ? af : null;
}

function classifyConvertError(error: unknown, fileName: string): ConvertSourceError {
  if (error instanceof ConvertSourceError) return error;
  const codeProp =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  const rawCode = typeof codeProp === "string" ? codeProp.toLowerCase() : "";
  const msg = errorMessage(error).toLowerCase();
  if (
    rawCode === "password" ||
    rawCode === "encrypted" ||
    msg.includes("password") ||
    msg.includes("encrypt")
  ) {
    return new ConvertSourceError(
      "password",
      `"${fileName}" is protected with a password. Remove the password or export it as a PDF, then open that.`,
      error,
    );
  }
  if (
    rawCode === "corrupt" ||
    rawCode === "damaged" ||
    msg.includes("zip") ||
    msg.includes("corrupt") ||
    msg.includes("damaged") ||
    msg.includes("invalid") ||
    msg.includes("presentation") ||
    msg.includes("xml")
  ) {
    return new ConvertSourceError(
      "damaged",
      `"${fileName}" appears to be damaged or not a valid PowerPoint file.`,
      error,
    );
  }
  if (isReadOnlyError(error)) {
    return new ConvertSourceError(
      "read_only",
      `Could not write the converted PDF for "${fileName}" because the folder or file is read-only.`,
      error,
    );
  }
  return new ConvertSourceError(
    "convert_failed",
    `Could not convert "${fileName}". Try exporting it as a PDF and opening that.`,
    error,
  );
}

async function preserveDeckBeforeReplace(
  existingBytes: Uint8Array,
  pdfPath: string,
  sourcePath: string,
  storage?: InkStorage,
  saveCoordinator?: InkSaveCoordinator,
): Promise<void> {
  if (!storage && !saveCoordinator) return;
  const extracted = extractOriginalPdfBytes(existingBytes);
  const oldDeckId = await computeDeckId(extracted.originalBytes);
  await saveCoordinator?.flushDeck(oldDeckId);
  if (!storage) return;

  let hasPages = false;
  if (hasEmbeddedSlides(existingBytes)) {
    const storedPages = await storage.loadDeckPages(oldDeckId);
    const embeddedPages = await readEmbeddedDeckPages(existingBytes);
    const merged = mergeDeckPages(storedPages, embeddedPages);
    if (
      merged.pages.length > 0 &&
      serializeDeckPages(merged) !== serializeDeckPages(storedPages)
    ) {
      await storage.saveDeckPages(oldDeckId, pdfPath, merged, sourcePath);
    }
    hasPages = merged.pages.length > 0;
  }

  const existingMeta = await storage.readDeckMeta(oldDeckId);
  if (!existingMeta) {
    const slides = await storage.loadAllSlideInk(oldDeckId);
    const hasSlides = Array.from(slides.values()).some((ink) => slideHasContent(ink));
    if (hasSlides || hasPages) {
      await storage.writeDeckMeta(oldDeckId, pdfPath, sourcePath);
    }
  }
}

async function replacePdfDirectly(
  app: App,
  pdfFile: TFile,
  newBytes: Uint8Array,
): Promise<"ok" | "read-only" | "failed"> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await app.vault.modifyBinary(pdfFile, toArrayBuffer(newBytes));
      const verified = new Uint8Array(await app.vault.readBinary(pdfFile));
      if (bytesEqual(verified, newBytes)) return "ok";
    } catch (error) {
      if (isReadOnlyError(error)) return "read-only";
      if (attempt === 1) return "failed";
    }
  }
  return "failed";
}

function recordConversionEvent(
  activityLog: ActivityLog | undefined,
  data: {
    ok: boolean;
    durationMs: number;
    slides: number;
    sourceKb: number;
    pdfKb?: number;
    warnings?: number;
    errorCode?: ConvertErrorCode;
  },
): void {
  if (!activityLog) return;
  activityLog.record({
    type: "pptx_converted",
    ok: data.ok,
    durationMs: Math.max(0, Math.round(data.durationMs)),
    slides: data.slides,
    sourceKb: data.sourceKb,
    ...(data.pdfKb !== undefined ? { pdfKb: data.pdfKb } : {}),
    ...(data.warnings && data.warnings > 0 ? { warnings: data.warnings } : {}),
    ...(data.errorCode ? { errorCode: data.errorCode } : {}),
  });
}

function countByteSequence(bytes: Uint8Array, needle: Uint8Array): number {
  let count = 0;
  for (let pos = bytes.indexOf(needle[0]!); pos !== -1; pos = bytes.indexOf(needle[0]!, pos + 1)) {
    if (needle.every((value, i) => bytes[pos + i] === value)) count++;
  }
  return count;
}

const isCutOffPdf = (bytes: Uint8Array): boolean =>
  !latin1Decoder.decode(bytes.subarray(-PDF_END_SCAN_BYTES)).includes("%%EOF");

function canKeepExistingPdf(bytes: Uint8Array, sourceHash: string): boolean {
  if (bytes.byteLength === 0) return false;
  const existingHash = readSlideInkSourceHash(bytes);
  return existingHash === null || (existingHash === sourceHash && !isCutOffPdf(bytes));
}

async function hasContentOnlyInPdf(bytes: Uint8Array, storage?: InkStorage): Promise<boolean> {
  if (readSlideInkSourceHash(bytes) === null) return false;
  const { originalBytes, record, hasAppendedInk } = extractOriginalPdfBytes(bytes);
  const revisions = countByteSequence(originalBytes, STARTXREF);
  if (revisions > 1 || (revisions === 1 && isCutOffPdf(bytes))) return true;
  if (!storage || !hasAppendedInk || !record?.ink) return false;
  return (await storage.loadAllSlideInk(await computeDeckId(originalBytes))).size === 0;
}

async function saveEarlierCopy(app: App, pdfPath: string, bytes: Uint8Array): Promise<string> {
  const stem = pdfPath.slice(0, -".pdf".length);
  for (let n = 1; ; n++) {
    const copyPath = `${stem} (earlier copy${n > 1 ? ` ${n}` : ""}).pdf`;
    if (await app.vault.adapter.exists(copyPath)) continue;
    await app.vault.createBinary(copyPath, toArrayBuffer(bytes));
    return copyPath;
  }
}

async function waitForVaultFile(app: App, path: string): Promise<TFile | null> {
  for (let waited = 0; ; waited += INDEX_POLL_MS) {
    const file = getVaultTFile(app, path);
    if (file || waited >= INDEX_WAIT_MS || !(await app.vault.adapter.exists(path))) return file;
    await new Promise((resolve) => window.setTimeout(resolve, INDEX_POLL_MS));
  }
}

function findUnsupportedSource(bytes: Uint8Array, fileName: string): ConvertSourceError | null {
  if (bytes.byteLength < 22) {
    return new ConvertSourceError(
      "damaged",
      `"${fileName}" appears to be damaged or not a valid PowerPoint file.`,
    );
  }
  const isOle2 = isOle2EncryptedBytes(bytes);
  if (isOle2 && hasByteSequence(bytes, OLD_FORMAT_STREAM_NAME)) {
    return new ConvertSourceError(
      "convert_failed",
      `"${fileName}" is in the older PowerPoint format (.ppt). Save it as .pptx in PowerPoint, then open that.`,
    );
  }
  if (isOle2 || hasEncryptedZipEntries(bytes)) {
    return new ConvertSourceError(
      "password",
      `"${fileName}" is protected with a password. Remove the password or export it as a PDF, then open that.`,
    );
  }
  return null;
}

async function performOpenConvertedDeck(
  app: App,
  sourceFile: TFile,
  emitProgress: ConvertProgressCallback,
  options: OpenConvertedDeckOptions,
): Promise<OpenConvertedDeckResult> {
  const pathBefore = normalizePath(convertedPdfPathForSource(sourceFile.path));
  await options.pdfInkCoordinator?.recoverPath(pathBefore);

  const startedAt = performance.now();
  const sourceBytes = new Uint8Array(await app.vault.readBinary(sourceFile));
  const sourceHash = await computePdfSha256Hex(sourceBytes);
  const sourceKb = Math.round(sourceBytes.byteLength / 1024);

  const existingBefore = getVaultTFile(app, pathBefore);
  if (existingBefore && !options.force) {
    const existingBytes = new Uint8Array(await app.vault.readBinary(existingBefore));
    if (canKeepExistingPdf(existingBytes, sourceHash)) {
      return { pdfFile: existingBefore, converted: false, warnings: [] };
    }
  }

  let slides = 0;
  let pdfKb: number | undefined;
  const fail = (error: ConvertSourceError, cause?: unknown): ConvertSourceError => {
    recordConversionEvent(options.activityLog, {
      ok: false,
      durationMs: performance.now() - startedAt,
      slides,
      sourceKb,
      ...(pdfKb !== undefined ? { pdfKb } : {}),
      errorCode: error.code,
    });
    if (cause !== undefined) options.activityLog?.recordError(cause, "plugin");
    return error;
  };

  const unsupported = findUnsupportedSource(sourceBytes, sourceFile.name);
  if (unsupported) throw fail(unsupported);

  let result: ConvertResult;
  try {
    const host = options.host ?? createBrowserConvertHost();
    const sourceComment = formatSlideInkSourceComment(sourceHash);
    result = await convertPptx(sourceBytes, host, emitProgress, sourceComment);
  } catch (error) {
    throw fail(classifyConvertError(error, sourceFile.name), error);
  }
  if (result.slides === 0) {
    throw fail(new ConvertSourceError("convert_failed", `"${sourceFile.name}" has no visible slides.`));
  }

  const newPdfBytes = result.pdf;
  slides = result.slides;
  pdfKb = Math.round(newPdfBytes.byteLength / 1024);
  const conversionId = nextConversionId++;
  let keptCopyPath: string | undefined;

  const finish = (pdfFile: TFile, converted: boolean, warnings: string[]): OpenConvertedDeckResult => {
    const durationMs = performance.now() - startedAt;
    recordConversionEvent(options.activityLog, {
      ok: true,
      durationMs,
      slides,
      sourceKb,
      pdfKb,
      warnings: warnings.length,
    });
    return {
      pdfFile,
      converted,
      warnings,
      slides,
      durationMs,
      sourceKb,
      pdfKb,
      conversionId,
      ...(keptCopyPath ? { keptCopyPath } : {}),
    };
  };

  const failWrite = (error: unknown): ConvertSourceError => {
    const readOnly = isReadOnlyError(error);
    return fail(
      new ConvertSourceError(
        readOnly ? "read_only" : "write_failed",
        readOnly
          ? `Could not write the converted PDF for "${sourceFile.name}" because the folder is read-only.`
          : `Could not save the converted PDF for "${sourceFile.name}".`,
        error,
      ),
      error,
    );
  };

  for (let attempt = 0; attempt <= MAX_REPLACE_RETRIES; attempt++) {
    await inFlightMoves.get(sourceFile)?.catch(() => false);
    const convertedPath = normalizePath(convertedPdfPathForSource(sourceFile.path));
    const currentFile = getVaultTFile(app, convertedPath);
    if (!currentFile) {
      try {
        const created = await app.vault.createBinary(convertedPath, toArrayBuffer(newPdfBytes));
        return finish(created, true, result.warnings);
      } catch (error) {
        if (attempt < MAX_REPLACE_RETRIES && (await waitForVaultFile(app, convertedPath))) continue;
        throw failWrite(error);
      }
    }

    const readStat = { mtime: currentFile.stat.mtime, size: currentFile.stat.size };
    const currentBytes = new Uint8Array(await app.vault.readBinary(currentFile));
    const currentOriginal = extractOriginalPdfBytes(currentBytes).originalBytes;
    if (bytesEqual(currentBytes, newPdfBytes) || bytesEqual(currentOriginal, newPdfBytes)) {
      return finish(currentFile, false, result.warnings);
    }
    if (!options.force && canKeepExistingPdf(currentBytes, sourceHash)) {
      return finish(currentFile, false, []);
    }

    if (!keptCopyPath && (await hasContentOnlyInPdf(currentBytes, options.storage))) {
      try {
        keptCopyPath = await saveEarlierCopy(app, convertedPath, currentBytes);
      } catch (error) {
        throw failWrite(error);
      }
    }
    await preserveDeckBeforeReplace(
      currentBytes,
      convertedPath,
      sourceFile.path,
      options.storage,
      options.saveCoordinator,
    );

    const replaced: { status: "ok" | "stale" | "read-only" | "failed"; error?: unknown } =
      options.pdfInkCoordinator
        ? await options.pdfInkCoordinator.replaceConvertedPdf({
            pdfPath: convertedPath,
            newBytes: newPdfBytes,
            expectedBaseHash: await computePdfSha256Hex(currentBytes),
            readStat,
          })
        : { status: await replacePdfDirectly(app, currentFile, newPdfBytes) };
    if (replaced.status === "ok") return finish(currentFile, true, result.warnings);
    if (replaced.status === "read-only") {
      throw fail(
        new ConvertSourceError(
          "read_only",
          `Could not replace "${currentFile.name}" because it is read-only.`,
        ),
      );
    }
    if (replaced.status === "failed") {
      throw fail(
        new ConvertSourceError("write_failed", `Could not replace "${currentFile.name}".`, replaced.error),
      );
    }
  }

  throw fail(
    new ConvertSourceError(
      "write_failed",
      `The PDF for "${sourceFile.name}" changed while saving. Try again.`,
    ),
  );
}

export function moveConvertedPdfOnRename(
  app: App,
  file: TFile,
  oldPath: string,
  storage?: InkStorage,
): Promise<boolean> {
  const move = (inFlightMoves.get(file) ?? Promise.resolve(false))
    .catch(() => false)
    .then(() => performMoveOnRename(app, file, oldPath, storage))
    .finally(() => {
      if (inFlightMoves.get(file) === move) inFlightMoves.delete(file);
    });
  inFlightMoves.set(file, move);
  return move;
}

async function performMoveOnRename(
  app: App,
  file: TFile,
  oldPath: string,
  storage?: InkStorage,
): Promise<boolean> {
  if (file.extension.toLowerCase() !== "pptx" || !oldPath.toLowerCase().endsWith(".pptx")) {
    return false;
  }
  const oldPdfPath = normalizePath(convertedPdfPathForSource(oldPath));
  const newPdfPath = normalizePath(convertedPdfPathForSource(file.path));
  if (oldPdfPath === newPdfPath) return false;

  const oldPdf = getVaultTFile(app, oldPdfPath);
  if (!oldPdf) return false;
  if (app.vault.getAbstractFileByPath(newPdfPath)) return false;
  if (await app.vault.adapter.exists(newPdfPath)) return false;

  let oldPdfBytes: Uint8Array;
  try {
    oldPdfBytes = new Uint8Array(await app.vault.readBinary(oldPdf));
  } catch {
    return false;
  }
  if (!readSlideInkSourceHash(oldPdfBytes)) return false;
  if (app.vault.getAbstractFileByPath(newPdfPath)) return false;

  await app.fileManager.renameFile(oldPdf, newPdfPath);
  if (storage) {
    const deckId = await computeDeckId(extractOriginalPdfBytes(oldPdfBytes).originalBytes);
    if (await storage.readDeckMeta(deckId)) {
      await storage.renameDeckPath(deckId, oldPdfPath, newPdfPath, file.path);
    }
  }
  return true;
}

export async function openConvertedDeck(
  app: App,
  sourceFile: TFile,
  onProgress?: ConvertProgressCallback,
  options: OpenConvertedDeckOptions = {},
): Promise<OpenConvertedDeckResult> {
  for (;;) {
    const existing = inFlightConversions.get(sourceFile);
    if (!existing) break;
    if (!options.force || existing.force) {
      if (onProgress) {
        existing.listeners.add(onProgress);
        if (existing.lastProgress) {
          onProgress(existing.lastProgress.done, existing.lastProgress.total);
        }
      }
      try {
        return await existing.promise;
      } finally {
        if (onProgress) existing.listeners.delete(onProgress);
      }
    }
    await existing.promise.catch(() => undefined);
  }

  const listeners = new Set<ConvertProgressCallback>();
  if (onProgress) listeners.add(onProgress);

  const entry: InFlightEntry = {
    force: Boolean(options.force),
    promise: Promise.resolve() as unknown as Promise<OpenConvertedDeckResult>,
    listeners,
    lastProgress: null,
  };

  const emitProgress: ConvertProgressCallback = (done, total) => {
    entry.lastProgress = { done, total };
    for (const listener of entry.listeners) listener(done, total);
  };

  entry.promise = performOpenConvertedDeck(app, sourceFile, emitProgress, options).finally(() => {
    if (inFlightConversions.get(sourceFile) === entry) inFlightConversions.delete(sourceFile);
  });
  inFlightConversions.set(sourceFile, entry);

  try {
    return await entry.promise;
  } finally {
    if (onProgress) listeners.delete(onProgress);
  }
}
