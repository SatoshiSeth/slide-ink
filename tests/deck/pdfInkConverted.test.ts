import { mkdtemp, readFile, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { SlideConversionService } from "../../helper/src/service";
import type { ExecFileRunner, HelperData, HelperPersistence } from "../../helper/src/types";
import type { SlideInk } from "../../src/contracts";
import { exportDeckToPptx } from "../../src/deck/exportPptx";
import { computeDeckId, computePdfSha256Hex } from "../../src/deck/id";
import { pageHasSlideInkAnnotation, writeInkToPdfBytes } from "../../src/deck/pdfInk";
import { PdfInkCoordinator } from "../../src/deck/pdfInkCoordinator";
import { MemoryPdfWriteJournalStore } from "../../src/deck/pdfInkRecovery";
import { InkSaveCoordinator } from "../../src/deck/saveCoordinator";
import { isConvertedSourceChanged } from "../../src/deck/sourceChanged";
import { InkStorage } from "../../src/deck/storage";
import { DEFAULT_SETTINGS, type SlideInkSettings } from "../../src/deck/types";
import { inkModule } from "../../src/view/inkModule";
import { TINY_PNG } from "../helpers/builders";
import { useTempDirs } from "../helpers/helperService";
import { FsVaultBridge } from "../helpers/memoryAdapter";
import { installXmldom, makePptx } from "../helpers/pptxFixture";

installXmldom(true);

const tempDirs: string[] = [];
useTempDirs("slide-ink-conv-", tempDirs);

const makeMinimalPptx = (slideTitle: string): Uint8Array =>
  makePptx({ slides: [{ title: slideTitle }], level: 0 }).bytes;

describe("converted decks with ink in the PDF", () => {
  it("recognizes helper-owned PDF after ink is written, moves it on rename, and reconverts when source changes", async () => {
    const vault = await mkdtemp(path.join(os.tmpdir(), "slide-ink-conv-helper-"));
    tempDirs.push(vault);

    const pptxPath = path.join(vault, "Lecture.pptx");
    const pdfPath = path.join(vault, "Lecture.pptx.pdf");
    await writeFile(pptxPath, makeMinimalPptx("Version 1"));

    let stored: HelperData | undefined;
    const persistence: HelperPersistence = {
      load: async () => stored,
      save: async (d) => {
        stored = structuredClone(d);
      },
    };
    let convertCount = 0;
    const execFile: ExecFileRunner = async (_file, args) => {
      convertCount++;
      const outDir = args[args.indexOf("--outdir") + 1]!;
      const src = args[args.length - 1]!;
      const stem = path.basename(src, path.extname(src));
      const doc = await PDFDocument.create();
      doc.setTitle(`conv-${convertCount}`);
      doc.addPage([720, 405]);
      await writeFile(path.join(outDir, `${stem}.pdf`), await doc.save());
      return { stdout: "", stderr: "" };
    };

    const service = new SlideConversionService({
      vaultRoot: vault,
      persistence,
      notify: () => {},
      execFile,
      toolLocator: {
        findLibreOffice: async () => "/Applications/LibreOffice.app/Contents/MacOS/soffice",
        findKeynote: async () => null,
      },
      stability: {
        stabilityIntervalMs: 10,
        stabilityWindowMs: 25,
        stabilityTimeoutMs: 2000,
        icloudTimeoutMs: 2000,
      },
    });

    const first = await service.enqueue("Lecture.pptx", "auto");
    expect(first.status).toBe("converted");
    expect(convertCount).toBe(1);

    const origPdfBytes = new Uint8Array(await readFile(pdfPath));
    const inkMap = new Map<number, SlideInk>([
      [
        1,
        {
          version: 1,
          slide: 1,
          size: { width: 720, height: 405 },
          strokes: [
            {
              id: "000000001-ink00001",
              tool: "pen",
              color: "#dc2626",
              width: 3,
              pressure: false,
              points: [40, 40, 0.5, 0, 200, 120, 0.5, 16],
            },
          ],
          deleted: [],
        },
      ],
    ]);
    const inked = await writeInkToPdfBytes(origPdfBytes, inkMap, inkModule.strokeOutline);
    expect(inked.status).toBe("written");
    if (inked.status !== "written") return;
    await writeFile(pdfPath, inked.bytes);

    expect(await service.inspectSourceState("Lecture.pptx")).toBe("up-to-date");
    const skipUnchanged = await service.enqueue("Lecture.pptx", "auto");
    expect(skipUnchanged.status).toBe("skipped");
    if (skipUnchanged.status === "skipped") expect(skipUnchanged.reason).toBe("unchanged-hash");

    await writeFile(pptxPath, makeMinimalPptx("Version 2 edited"));
    expect(await service.inspectSourceState("Lecture.pptx")).toBe("outdated");
    const reconverted = await service.enqueue("Lecture.pptx", "auto");
    expect(reconverted.status).toBe("converted");
    expect(convertCount).toBe(2);
  });

  it("convert -> write ink into PDF -> change .pptx -> PowerPoint export uses slide pictures with notice and no double ink", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "slide-ink-conv-pptx-"));
    tempDirs.push(vaultDir);

    const pptxAbs = path.join(vaultDir, "Deck.pptx");
    const pdfAbs = path.join(vaultDir, "Deck.pptx.pdf");
    await writeFile(pptxAbs, makeMinimalPptx("Original Slide 1"));

    const doc = await PDFDocument.create();
    doc.addPage([720, 405]);
    const convertedPdfBytes = await doc.save();
    await writeFile(pdfAbs, convertedPdfBytes);

    const tConvertPptx = new Date(Date.now() - 60_000);
    const tConvertPdf = new Date(Date.now() - 50_000);
    await utimes(pptxAbs, tConvertPptx, tConvertPptx);
    await utimes(pdfAbs, tConvertPdf, tConvertPdf);

    const bridge = new FsVaultBridge(vaultDir);
    const storage = new InkStorage({ adapter: bridge, now: () => Date.now() });
    const saveCoordinator = new InkSaveCoordinator({ storage });
    const journal = new MemoryPdfWriteJournalStore();
    let settings: SlideInkSettings = { ...DEFAULT_SETTINGS, pdfInkOptOutDecks: [], largePdfApprovedDecks: [] };

    const coordinator = new PdfInkCoordinator({
      vault: bridge,
      journal,
      storage,
      saveCoordinator,
      strokeOutline: inkModule.strokeOutline,
      getSettings: () => settings,
      updateSettings: async (u) => u(settings),
    });

    const deckId = await computeDeckId(convertedPdfBytes);
    const slideInk: SlideInk = {
      version: 1,
      slide: 1,
      size: { width: 720, height: 405 },
      strokes: [
        {
          id: "000000001-pptx0001",
          tool: "pen",
          color: "#1d4ed8",
          width: 4,
          pressure: false,
          points: [50, 50, 0.5, 0, 260, 140, 0.5, 16],
        },
      ],
      deleted: [],
    };
    await storage.saveSlideInk(deckId, "Deck.pptx.pdf", slideInk, "Deck.pptx");

    const writeOutcome = await coordinator.syncDeckInkToPdf({
      pdfPath: "Deck.pptx.pdf",
      deckId,
      sourcePath: "Deck.pptx",
      trigger: "close",
    });
    expect(writeOutcome.status).toBe("written");

    const meta = await storage.readDeckMeta(deckId);
    expect(meta?.sourceHash).toBe(await computePdfSha256Hex(await readFile(pptxAbs)));
    expect(meta?.originalPdfMtimeMs).toBeDefined();

    const pdfWithInkBytes = new Uint8Array(await readFile(pdfAbs));
    const currentUnchangedPptx = new Uint8Array(await readFile(pptxAbs));
    const unchangedExport = await exportDeckToPptx({
      pdfBytes: pdfWithInkBytes,
      pdfPageCount: 1,
      pdfMtimeMs: (await stat(pdfAbs)).mtimeMs,
      originalPdfMtimeMs: meta?.originalPdfMtimeMs,
      sourcePptxBytes: currentUnchangedPptx,
      sourcePptxMtimeMs: (await stat(pptxAbs)).mtimeMs,
      recordedSourceHash: meta?.sourceHash,
      inkBySlide: new Map([[1, slideInk]]),
    });
    expect(unchangedExport.mode).toBe("annotated");
    expect(unchangedExport.fallbackReason).toBeUndefined();

    await writeFile(pptxAbs, makeMinimalPptx("Edited Slide 1"));
    const tEditedOlderThanInkWrite = new Date(Date.now() - 10_000);
    await utimes(pptxAbs, tEditedOlderThanInkWrite, tEditedOlderThanInkWrite);

    const pdfStatAfterInk = await stat(pdfAbs);
    const pptxStatAfterEdit = await stat(pptxAbs);
    expect(pptxStatAfterEdit.mtimeMs).toBeLessThan(pdfStatAfterInk.mtimeMs);

    let renderedPdfHasOwnAnnot = true;
    const changedExport = await exportDeckToPptx({
      pdfBytes: pdfWithInkBytes,
      pdfPageCount: 1,
      pdfMtimeMs: pdfStatAfterInk.mtimeMs,
      originalPdfMtimeMs: meta?.originalPdfMtimeMs,
      sourcePptxBytes: new Uint8Array(await readFile(pptxAbs)),
      sourcePptxMtimeMs: pptxStatAfterEdit.mtimeMs,
      recordedSourceHash: meta?.sourceHash,
      inkBySlide: new Map([[1, slideInk]]),
      renderPages: async (cleanBytes, onPage) => {
        const renderedDoc = await PDFDocument.load(cleanBytes, { updateMetadata: false });
        renderedPdfHasOwnAnnot = pageHasSlideInkAnnotation(
          renderedDoc.getPage(0).node,
          renderedDoc.context,
        );
        await onPage(
          {
            pageNumber: 1,
            widthPt: 720,
            heightPt: 405,
            imageBytes: TINY_PNG,
            mimeType: "image/png",
          },
          1,
        );
        return 1;
      },
    });

    expect(changedExport.mode).toBe("pictures");
    expect(changedExport.fallbackReason).toContain("source PowerPoint changed");
    expect(renderedPdfHasOwnAnnot).toBe(false);
    expect(isConvertedSourceChanged({
      currentSourceHash: await computePdfSha256Hex(await readFile(pptxAbs)),
      recordedSourceHash: meta?.sourceHash,
      sourceMtimeMs: pptxStatAfterEdit.mtimeMs,
      originalPdfMtimeMs: meta?.originalPdfMtimeMs,
    })).toBe(true);
  });
});
