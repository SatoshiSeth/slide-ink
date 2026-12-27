import { Notice, TFile, loadPdfJs, normalizePath, type App } from "obsidian";
import type { DeckLayer, SlideInk } from "../contracts";
import { durationBucketForMs, type ActivityLog } from "../report/activityLog";
import { inkModule } from "../view/inkModule";
import { readSlideInkSourceHash } from "./sourceComment";
import { exportDeckWithInk, exportedPdfPath } from "./exportPdf";
import {
  PptxExportError,
  exportDeckToPptx,
  exportedPptxPath,
  type PdfJsModuleLike,
  type PptxExportMode,
} from "./exportPptx";
import { findUniqueVaultPath } from "./googleSlidesImport";
import { computeDeckId, computePdfSha256Hex } from "./id";
import { mergeSlideInk } from "./merge";
import { toArrayBuffer } from "./newDeck";
import { mergeDeckPages, slideHasContent, type DeckPagesFile } from "./pages";
import { preparePdfBytesForReading } from "./pdfInk";
import { buildDeckPdf, readEmbeddedDeckPages } from "./pdfPages";
import type { InkSaveCoordinator } from "./saveCoordinator";
import { isConvertedSourceChanged } from "./sourceChanged";
import type { InkStorage } from "./storage";

export interface ExportDeckVaultOptions {
  app: App;
  pdfFile: TFile;
  storage: InkStorage;
  saveCoordinator: InkSaveCoordinator;
  deckId?: string;
  sourcePath?: string;
  extraInk?: ReadonlyMap<number, SlideInk>;
  slideCount?: number;
  activityLog?: ActivityLog;
}

export interface ExportDeckPptxVaultResult {
  file: TFile;
  mode: PptxExportMode;
  slideCount: number;
  strokeCount: number;
  fallbackReason?: string;
}

interface ExportContext {
  deckId: string;
  rawBytes: ArrayBuffer;
  allInk: Map<number, SlideInk>;
  layers: readonly DeckLayer[];
  built: { bytes: Uint8Array; order: number[]; pages: DeckPagesFile };
  readImageBytes: (file: string) => Promise<Uint8Array | null>;
  onWarning: (message: string) => void;
}

let activeExportLock = false;

export const isExportInProgress = (): boolean => activeExportLock;

function mergeInk(
  target: Map<number, SlideInk>,
  source: ReadonlyMap<number, SlideInk>,
  skipEmpty = false,
): void {
  for (const [slide, ink] of source) {
    if (skipEmpty && !ink.strokes.length && !(ink.objects?.length ?? 0)) continue;
    const existing = target.get(slide);
    target.set(slide, existing ? mergeSlideInk(existing, ink) : ink);
  }
}

export async function findSourcePptxFile(
  app: App,
  storage: InkStorage,
  deckId: string,
  pdfFile: TFile,
  explicitSourcePath?: string,
): Promise<TFile | null> {
  const candidates = [
    explicitSourcePath,
    (await storage.readDeckMeta(deckId).catch(() => null))?.sourcePath,
    pdfFile.path.toLowerCase().endsWith(".pptx.pdf") ? pdfFile.path.slice(0, -4) : undefined,
  ];
  const seen = new Set<string>();
  for (const raw of candidates) {
    if (!raw) continue;
    const norm = normalizePath(raw);
    if (!norm || seen.has(norm) || !norm.toLowerCase().endsWith(".pptx")) continue;
    seen.add(norm);
    const found = app.vault.getAbstractFileByPath(norm);
    if (found instanceof TFile && found.extension.toLowerCase() === "pptx") return found;
  }
  return null;
}

async function runVaultExport<T>(
  options: ExportDeckVaultOptions,
  format: "pdf" | "pptx",
  run: (
    ctx: ExportContext,
    setMeta: (meta: { slides?: number; strokes?: number; mode?: PptxExportMode }) => void,
  ) => Promise<{
    bytes: Uint8Array;
    desiredPath: string;
    fallbackReason?: string;
    beforeSave?: () => void;
    buildResult: (file: TFile) => T;
  }>,
  onFinally?: () => void,
): Promise<T | null> {
  if (activeExportLock) {
    new Notice("An export is already in progress.");
    return null;
  }
  activeExportLock = true;
  const start = performance.now();
  let slides = options.slideCount ?? 0;
  let strokes = 0;
  let mode: PptxExportMode | undefined;
  const record = (ok: boolean) =>
    options.activityLog?.record({
      type: "export_result",
      ok,
      format,
      ...(mode ? { mode } : {}),
      slides,
      strokes,
      durationBucket: durationBucketForMs(performance.now() - start),
    });

  try {
    const rawBytes = await options.app.vault.readBinary(options.pdfFile);
    const originalBytes = await preparePdfBytesForReading(rawBytes);
    const deckId = options.deckId ?? (await computeDeckId(originalBytes));
    await options.saveCoordinator.flushDeck(deckId);
    const allInk = await options.storage.loadAllSlideInk(deckId);
    mergeInk(allInk, options.saveCoordinator.getPendingDeckInk(deckId));
    if (options.extraInk) mergeInk(allInk, options.extraInk, true);
    for (const s of allInk.values()) strokes += s.strokes.length;

    const layers = (await options.storage.loadDeckLayers(deckId)).layers;
    const pages = mergeDeckPages(
      await options.storage.loadDeckPages(deckId),
      await readEmbeddedDeckPages(rawBytes),
    );
    const built = await buildDeckPdf(originalBytes, pages, (k) => slideHasContent(allInk.get(k)));
    if (built.status === "blocked") {
      throw new Error(`Could not read the slides of this deck: ${built.detail}`);
    }
    slides = built.order.length;
    const warnings: string[] = [];

    const out = await run(
      {
        deckId,
        rawBytes,
        allInk,
        layers,
        built,
        readImageBytes: (file) => options.storage.readImageAsset(deckId, file),
        onWarning: (msg) => warnings.push(msg),
      },
      (meta) => {
        if (meta.slides !== undefined) slides = meta.slides;
        if (meta.strokes !== undefined) strokes = meta.strokes;
        if (meta.mode !== undefined) mode = meta.mode;
      },
    );

    out.beforeSave?.();
    const outPath = await findUniqueVaultPath(options.app, out.desiredPath);
    const created = await options.app.vault.createBinary(outPath, toArrayBuffer(out.bytes));
    record(true);
    if (out.fallbackReason) new Notice(out.fallbackReason, 6000);
    if (warnings.length > 0) new Notice(warnings.join("\n"), 7000);
    new Notice(`Exported ${created.path}`);
    return out.buildResult(created);
  } catch (error) {
    record(false);
    options.activityLog?.recordError(error, "plugin");
    if (format === "pptx" && error instanceof PptxExportError) new Notice(error.message, 7000);
    throw error;
  } finally {
    onFinally?.();
    activeExportLock = false;
  }
}

export function exportDeckPdfToVault(options: ExportDeckVaultOptions): Promise<TFile | null> {
  return runVaultExport(options, "pdf", async (ctx) => ({
    bytes: await exportDeckWithInk(ctx.built.bytes, ctx.allInk, (stroke) => inkModule.strokeOutline(stroke), {
      layers: ctx.layers,
      pageOrder: ctx.built.order,
      readImageBytes: ctx.readImageBytes,
      onWarning: ctx.onWarning,
    }),
    desiredPath: exportedPdfPath(options.pdfFile.path),
    buildResult: (f) => f,
  }));
}

export function exportDeckPptxToVault(
  options: ExportDeckVaultOptions,
): Promise<ExportDeckPptxVaultResult | null> {
  let notice: Notice | null = null;
  let timer: number | null = null;
  let progressText = "Exporting PowerPoint...";

  const showNotice = () => {
    if (notice) notice.setMessage(progressText);
    else notice = new Notice(progressText, 0);
  };
  const setProgress = (text: string) => {
    progressText = text;
    notice?.setMessage(text);
  };
  const clearTimer = () => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  };

  if (!activeExportLock) {
    if ((options.slideCount ?? 0) >= 5) showNotice();
    else {
      timer = window.setTimeout(() => {
        timer = null;
        showNotice();
      }, 300);
    }
  }

  return runVaultExport(
    options,
    "pptx",
    async (ctx, setMeta) => {
      const pageOrder = ctx.built.order;
      const shown = new Set(pageOrder);
      if (pageOrder.length >= 5 && !notice) {
        clearTimer();
        showNotice();
      }

      const deckMeta = await options.storage.readDeckMeta(ctx.deckId);
      const originalPdfMtimeMs = deckMeta?.originalPdfMtimeMs ?? options.pdfFile.stat.mtime;
      const recordedSourceHash =
        deckMeta?.sourceHash ?? readSlideInkSourceHash(ctx.rawBytes) ?? undefined;
      const sourceFile = await findSourcePptxFile(
        options.app,
        options.storage,
        ctx.deckId,
        options.pdfFile,
        options.sourcePath,
      );

      let sourcePptxBytes: ArrayBuffer | undefined;
      let currentSourceHash: string | undefined;
      if (sourceFile) {
        const shouldRead =
          Boolean(recordedSourceHash) ||
          !isConvertedSourceChanged({ sourceMtimeMs: sourceFile.stat.mtime, originalPdfMtimeMs });
        sourcePptxBytes = shouldRead
          ? await options.app.vault.readBinary(sourceFile)
          : new ArrayBuffer(0);
        if (shouldRead && recordedSourceHash) {
          currentSourceHash = await computePdfSha256Hex(sourcePptxBytes);
        }
      }

      const result = await exportDeckToPptx({
        pdfBytes: ctx.built.bytes,
        pdfPageCount: pageOrder.length,
        pdfMtimeMs: options.pdfFile.stat.mtime,
        originalPdfMtimeMs,
        sourcePptxBytes,
        sourcePptxMtimeMs: sourceFile?.stat.mtime,
        currentSourceHash,
        recordedSourceHash,
        inkBySlide: ctx.allInk,
        layers: ctx.layers,
        pageOrder,
        insertedPages: ctx.built.pages.pages.filter((p) => shown.has(p.key)),
        readImageBytes: ctx.readImageBytes,
        onWarning: ctx.onWarning,
        loadPdfJs: () => loadPdfJs() as Promise<PdfJsModuleLike>,
        onProgress: (cur, total) => setProgress(`Exporting PowerPoint: slide ${cur} of ${total}...`),
      });
      setMeta({ mode: result.mode, slides: result.slideCount, strokes: result.strokeCount });

      return {
        bytes: result.bytes,
        desiredPath: exportedPptxPath(options.pdfFile.path),
        fallbackReason: result.fallbackReason,
        beforeSave: () => setProgress("Saving PowerPoint..."),
        buildResult: (file) => ({
          file,
          mode: result.mode,
          slideCount: result.slideCount,
          strokeCount: result.strokeCount,
          fallbackReason: result.fallbackReason,
        }),
      };
    },
    () => {
      clearTimer();
      notice?.hide();
      notice = null;
    },
  );
}
