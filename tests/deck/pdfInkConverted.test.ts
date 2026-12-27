import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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
import { FsVaultBridge } from "../helpers/memoryAdapter";
import { createMockTFile, ensureGlobalWindow } from "../helpers/obsidianMock";
import { installXmldom, makePptx } from "../helpers/pptxFixture";

vi.mock("obsidian", async () => (await import("../helpers/obsidianMock")).createObsidianMock());

const convertMock = vi.fn();
vi.mock("../../src/convert/convert", () => ({
  convertPptx: (...args: unknown[]) => convertMock(...args),
}));

import { TFile, type App } from "obsidian";
import { openConvertedDeck } from "../../src/deck/convertSource";
import { readSlideInkSourceHash } from "../../src/deck/sourceComment";

beforeAll(ensureGlobalWindow);
installXmldom(true);

const tempDirs: string[] = [];
afterEach(async () => {
  convertMock.mockReset();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const makeMinimalPptx = (slideTitle: string): Uint8Array =>
  makePptx({ slides: [{ title: slideTitle }], level: 0 }).bytes;

function makeValidStampedPdf(sourceComment: string, tag: string): Uint8Array {
  const parts: string[] = [`%PDF-1.7\n${sourceComment}\n`];
  const offsets: number[] = [0];
  let len = parts[0]!.length;
  const addObj = (body: string) => {
    offsets.push(len);
    const chunk = `${offsets.length - 1} 0 obj\n${body}\nendobj\n`;
    parts.push(chunk);
    len += chunk.length;
  };
  addObj("<< /Type /Catalog /Pages 2 0 R >>");
  addObj("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  addObj(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 720 405] /Contents 4 0 R >>`);
  const stream = `% ${tag}`;
  addObj(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  const xrefPos = len;
  parts.push(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (let i = 1; i < offsets.length; i++) {
    parts.push(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
  }
  parts.push(
    `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`,
  );
  return new TextEncoder().encode(parts.join(""));
}

describe("converted decks with ink in the PDF", () => {
  it("recognizes Slide Ink PDF after ink is written and reconverts safely when source changes", async () => {
    const vaultDir = await mkdtemp(path.join(os.tmpdir(), "slide-ink-conv-builtin-"));
    tempDirs.push(vaultDir);

    const pptxAbs = path.join(vaultDir, "Lecture.pptx");
    const pdfAbs = path.join(vaultDir, "Lecture.pptx.pdf");
    await writeFile(pptxAbs, makeMinimalPptx("Version 1"));

    const files = new Map<string, TFile>();
    const syncFile = async (rel: string): Promise<TFile> => {
      const st = await stat(path.join(vaultDir, rel));
      let tf = files.get(rel);
      if (!tf) {
        tf = createMockTFile<TFile>(TFile, rel, st.size, st.mtimeMs);
        files.set(rel, tf);
      } else {
        tf.stat = { ctime: st.ctimeMs, mtime: st.mtimeMs, size: st.size };
      }
      return tf;
    };
    const pptxFile = await syncFile("Lecture.pptx");

    const bridge = new FsVaultBridge(vaultDir);
    const storage = new InkStorage({ adapter: bridge, now: () => Date.now() });
    const saveCoordinator = new InkSaveCoordinator({ storage });
    const journal = new MemoryPdfWriteJournalStore();
    const settings: SlideInkSettings = {
      ...DEFAULT_SETTINGS,
      pdfInkOptOutDecks: [],
      largePdfApprovedDecks: [],
    };
    const coordinator = new PdfInkCoordinator({
      vault: bridge,
      journal,
      storage,
      saveCoordinator,
      strokeOutline: inkModule.strokeOutline,
      getSettings: () => settings,
      updateSettings: async (u) => u(settings),
    });

    const app = {
      vault: {
        adapter: bridge,
        getAbstractFileByPath: (p: string) => files.get(p) ?? null,
        readBinary: async (f: TFile) => bridge.readBinary(f.path),
        createBinary: async (p: string, data: ArrayBuffer) => {
          await bridge.writeBinary(p, data);
          return syncFile(p);
        },
        modifyBinary: async (f: TFile, data: ArrayBuffer) => {
          await bridge.writeBinary(f.path, data);
          await syncFile(f.path);
        },
      },
    } as unknown as App;

    let convertCount = 0;
    convertMock.mockImplementation(
      async (
        _bytes: Uint8Array,
        _host: unknown,
        onSlide: ((done: number, total: number) => void) | undefined,
        sourceComment: string,
      ) => {
        convertCount++;
        onSlide?.(1, 1);
        return { pdf: makeValidStampedPdf(sourceComment, `conv-${convertCount}`), slides: 1, warnings: [] };
      },
    );

    const first = await openConvertedDeck(app, pptxFile, undefined, {
      pdfInkCoordinator: coordinator,
      storage,
      saveCoordinator,
    });
    expect(first.converted).toBe(true);
    expect(convertCount).toBe(1);

    const origPdfBytes = new Uint8Array(await readFile(pdfAbs));
    const v1Hash = await computePdfSha256Hex(await readFile(pptxAbs));
    expect(readSlideInkSourceHash(origPdfBytes)).toBe(v1Hash);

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
    await writeFile(pdfAbs, inked.bytes);
    await syncFile("Lecture.pptx.pdf");

    expect(readSlideInkSourceHash(inked.bytes)).toBe(v1Hash);
    const second = await openConvertedDeck(app, pptxFile, undefined, {
      pdfInkCoordinator: coordinator,
      storage,
      saveCoordinator,
    });
    expect(second.converted).toBe(false);
    expect(convertCount).toBe(1);

    convertMock.mockImplementationOnce(
      async (
        _bytes: Uint8Array,
        _host: unknown,
        onSlide: ((done: number, total: number) => void) | undefined,
        sourceComment: string,
      ) => {
        convertCount++;
        onSlide?.(1, 1);
        return { pdf: makeValidStampedPdf(sourceComment, "v2"), slides: 1, warnings: [] };
      },
    );

    await writeFile(pptxAbs, makeMinimalPptx("Version 2 edited"));
    await syncFile("Lecture.pptx");
    const third = await openConvertedDeck(app, pptxFile, undefined, {
      pdfInkCoordinator: coordinator,
      storage,
      saveCoordinator,
    });
    expect(third.converted).toBe(true);
    expect(convertCount).toBe(2);
    const v2Hash = await computePdfSha256Hex(await readFile(pptxAbs));
    expect(readSlideInkSourceHash(new Uint8Array(await readFile(pdfAbs)))).toBe(v2Hash);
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
    const settings: SlideInkSettings = {
      ...DEFAULT_SETTINGS,
      pdfInkOptOutDecks: [],
      largePdfApprovedDecks: [],
    };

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
    expect(
      isConvertedSourceChanged({
        currentSourceHash: await computePdfSha256Hex(await readFile(pptxAbs)),
        recordedSourceHash: meta?.sourceHash,
        sourceMtimeMs: pptxStatAfterEdit.mtimeMs,
        originalPdfMtimeMs: meta?.originalPdfMtimeMs,
      }),
    ).toBe(true);
  });
});
