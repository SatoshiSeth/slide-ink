import { PDFDict, PDFDocument, PDFName, PDFNumber, PDFStream } from "pdf-lib";
import { describe, expect, it } from "vitest";
import type { SlideInk } from "../../src/contracts";
import { readDeckRecord } from "../../src/deck/deckRecord";
import {
  exportDeckWithInk,
  exportedPdfPath,
  getDisplayedSlideSize,
  intersectPdfBoxes,
  slidePointToPdfPoint,
} from "../../src/deck/exportPdf";
import { createEmptyDeckPages, insertPage, orderPageKeys } from "../../src/deck/pages";
import { SLIDE_INK_PAGE_KEY, buildDeckPdf } from "../../src/deck/pdfPages";
import { orderSlideItemsForDraw } from "../../src/ink/strokeOrder";
import { layoutTextBox } from "../../src/ink/textLayout";
import { inkModule } from "../../src/view/inkModule";
import {
  TINY_PNG,
  makeImageObj,
  makeLayer,
  makePdf,
  makeSlideInk,
  makeStroke,
  makeTextBox,
  withPdfJs,
} from "../helpers/builders";

const exportPdf = (
  src: Uint8Array,
  ink: Map<number, SlideInk>,
  opts?: Parameters<typeof exportDeckWithInk>[3],
) => exportDeckWithInk(src, ink, inkModule.strokeOutline, opts);

function countImageXObjects(doc: PDFDocument): number {
  let count = 0;
  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (object instanceof PDFStream && object.dict.lookup(PDFName.of("Subtype")) === PDFName.of("Image")) count++;
  }
  return count;
}

function readPageAlphas(doc: PDFDocument, pageIndex: number): number[] {
  const extGs = doc.getPage(pageIndex).node.Resources()?.lookup(PDFName.of("ExtGState"));
  expect(extGs).toBeInstanceOf(PDFDict);
  const alphas: number[] = [];
  for (const [, val] of (extGs as PDFDict).entries()) {
    const dict = doc.context.lookup(val);
    const ca = dict instanceof PDFDict ? dict.lookup(PDFName.of("ca")) : null;
    if (ca instanceof PDFNumber) alphas.push(ca.asNumber());
  }
  return alphas;
}

const hasAlphaNear = (alphas: number[], target: number) => alphas.some((v) => Math.abs(v - target) < 0.005);

describe("PDF export coordinates and vector export", () => {
  it("matches PDF.js viewport coordinate mapping for all rotations and crop box offsets", async () => {
    const rotations = [0, 90, 180, 270] as const;
    const cropBox = { x: 45, y: 70, width: 520, height: 360 };
    const bytes = await makePdf(
      rotations.map((rotate) => ({ width: 700, height: 500, cropBox: [45, 70, 520, 360], rotate })),
    );

    await withPdfJs(bytes, async (loadedDoc) => {
      for (let i = 0; i < rotations.length; i++) {
        const rot = rotations[i]!;
        const page = await loadedDoc.getPage(i + 1);
        const viewport = page.getViewport({ scale: 1 });
        const displayed = getDisplayedSlideSize(cropBox, rot);
        expect(displayed.width).toBeCloseTo(viewport.width, 4);
        expect(displayed.height).toBeCloseTo(viewport.height, 4);

        const samplePoints: [number, number][] = [
          [0, 0],
          [displayed.width, 0],
          [0, displayed.height],
          [displayed.width, displayed.height],
          [123.4, 210.75],
          [displayed.width * 0.25, displayed.height * 0.8],
        ];
        for (const [u, v] of samplePoints) {
          const expected = viewport.convertToPdfPoint(u, v);
          const actual = slidePointToPdfPoint(u, v, cropBox, rot);
          expect(actual[0]).toBeCloseTo(expected[0] ?? 0, 4);
          expect(actual[1]).toBeCloseTo(expected[1] ?? 0, 4);
        }
        page.cleanup();
      }
    });
  });

  it("intersects CropBox with MediaBox cleanly", () => {
    expect(
      intersectPdfBoxes({ x: 0, y: 0, width: 600, height: 400 }, { x: 50, y: -20, width: 700, height: 300 }),
    ).toEqual({ x: 50, y: 0, width: 550, height: 280 });
  });

  it("formats exported PDF path as <deck> (ink).pdf", () => {
    expect(exportedPdfPath("Lectures/Deck.pdf")).toBe("Lectures/Deck (ink).pdf");
    expect(exportedPdfPath("Deck.pptx.pdf")).toBe("Deck.pptx (ink).pdf");
  });

  it("exports vector ink into rotated and cropped PDF pages", async () => {
    const srcBytes = await makePdf([
      { width: 640, height: 480, cropBox: [20, 30, 600, 420], rotate: 90 },
      { width: 640, height: 480, cropBox: [10, 15, 580, 400], rotate: 270 },
    ]);
    const inkMap = new Map<number, SlideInk>([
      [
        1,
        makeSlideInk(
          1,
          [
            makeStroke({ id: "pen-1", color: "#dc2626", width: 4, points: [40, 60, 0.5, 0, 180, 160, 0.5, 16, 260, 220, 0.5, 32] }),
            makeStroke({ id: "hl-1", tool: "highlighter", color: "#facc15", width: 14, points: [60, 300, 0.5, 0, 240, 300, 0.5, 20] }),
          ],
          { size: { width: 420, height: 600 } },
        ),
      ],
      [
        2,
        makeSlideInk(2, [makeStroke({ id: "dot-1", color: "#1d4ed8", width: 3, points: [100, 120, 0.5, 0] })], {
          size: { width: 400, height: 580 },
        }),
      ],
    ]);

    const exportedBytes = await exportPdf(srcBytes, inkMap);
    expect(exportedBytes.byteLength).toBeGreaterThan(srcBytes.byteLength);

    const outDoc = await PDFDocument.load(exportedBytes);
    expect(outDoc.getPageCount()).toBe(2);
    expect([outDoc.getPage(0).getRotation().angle, outDoc.getPage(1).getRotation().angle]).toEqual([90, 270]);
    expect(outDoc.getPage(0).getCropBox()).toEqual({ x: 20, y: 30, width: 600, height: 420 });

    await withPdfJs(exportedBytes, async (verifyDoc) => {
      expect(verifyDoc.numPages).toBe(2);
      const page1 = await verifyDoc.getPage(1);
      expect((await page1.getOperatorList()).fnArray.length).toBeGreaterThan(10);
      page1.cleanup();
    });
  });

  it("honours stroke opacity, shares one pencil tiling pattern across slides, and skips unknown tools", async () => {
    const srcBytes = await makePdf([{ width: 640, height: 480 }, { width: 640, height: 480 }]);
    const inkMap = new Map<number, SlideInk>([
      [
        1,
        makeSlideInk(
          1,
          [
            makeStroke({ id: "001-pen-semi", color: "#dc2626", width: 4, opacity: 0.42, points: [40, 60, 0.5, 0, 200, 60, 0.5, 16] }),
            makeStroke({ id: "002-hl-custom", tool: "highlighter", color: "#facc15", width: 14, opacity: 0.65, points: [40, 120, 0.5, 0, 220, 120, 0.5, 16] }),
            makeStroke({ id: "003-pencil-light", tool: "pencil", color: "#2c2c2e", width: 3, pressure: true, opacity: 0.85, points: [40, 180, 0.2, 0, 200, 190, 0.25, 24] }),
            makeStroke({ id: "004-unknown", tool: "future-tool" as "pen", color: "#000000", width: 4, points: [40, 240, 0.5, 0, 180, 240, 0.5, 16] }),
          ],
          { size: { width: 640, height: 480 } },
        ),
      ],
      [
        2,
        makeSlideInk(
          2,
          [makeStroke({ id: "005-pencil-heavy", tool: "pencil", color: "#1d4ed8", width: 3.5, pressure: true, opacity: 1, points: [50, 100, 0.9, 0, 260, 120, 0.95, 20] })],
          { size: { width: 640, height: 480 } },
        ),
      ],
    ]);

    const exportedBytes = await exportPdf(srcBytes, inkMap);
    const outDoc = await PDFDocument.load(exportedBytes);
    const pat1 = outDoc.getPage(0).node.Resources()?.lookup(PDFName.of("Pattern"));
    const pat2 = outDoc.getPage(1).node.Resources()?.lookup(PDFName.of("Pattern"));
    expect(pat1).toBeInstanceOf(PDFDict);
    expect(pat2).toBeInstanceOf(PDFDict);
    const pat1Ref = (pat1 as PDFDict).get(PDFName.of("SiPencilPat"));
    expect(pat1Ref).toBeDefined();
    expect(pat1Ref?.toString()).toBe((pat2 as PDFDict).get(PDFName.of("SiPencilPat"))?.toString());

    const caValues = readPageAlphas(outDoc, 0);
    expect(hasAlphaNear(caValues, 0.42)).toBe(true);
    expect(hasAlphaNear(caValues, 0.65)).toBe(true);
    expect(new TextDecoder("latin1").decode(exportedBytes).match(/\/PatternType\s+1/g) ?? []).toHaveLength(1);

    await withPdfJs(exportedBytes, async (verifyDoc) => {
      for (const [pageNum, minOps] of [
        [1, 15],
        [2, 10],
      ] as const) {
        const page = await verifyDoc.getPage(pageNum);
        expect((await page.getOperatorList()).fnArray.length).toBeGreaterThan(minOps);
        page.cleanup();
      }
    });
  });

  it("exports images and formatted text boxes in shared order, embeds a shared picture once, and skips missing pictures with a warning", async () => {
    const srcBytes = await makePdf([{ width: 600, height: 400 }, { width: 600, height: 400 }]);
    const image = makeImageObj("img-1", "photo.png", { width: 140, height: 90, rotation: 35, opacity: 0.5 });
    const caption = makeTextBox("txt-1", {
      text: "Rotated note",
      font: "serif",
      size: 18,
      color: "#dc2626",
      bold: true,
      italic: true,
      underline: true,
      bullets: true,
      align: "center",
      background: "#fef08a",
      x: 300,
      y: 80,
      width: 240,
      height: 70,
      rotation: 15,
      opacity: 0.8,
    });
    const inkMap = new Map<number, SlideInk>([
      [1, makeSlideInk(1, [], { size: { width: 600, height: 400 }, objects: [image, caption] })],
      [
        2,
        makeSlideInk(2, [], {
          size: { width: 600, height: 400 },
          objects: [{ ...image, id: "img-2" }, { ...image, id: "img-3", file: "missing.png" }],
        }),
      ],
    ]);

    const warnings: string[] = [];
    const exported = await exportPdf(srcBytes, inkMap, {
      readImageBytes: async (file) => (file === "photo.png" ? TINY_PNG : null),
      onWarning: (message) => warnings.push(message),
    });

    expect(warnings.some((w) => w.includes("missing.png"))).toBe(true);
    const outDoc = await PDFDocument.load(exported);
    expect(countImageXObjects(outDoc)).toBe(1);
    const alphas = readPageAlphas(outDoc, 0);
    expect(hasAlphaNear(alphas, 0.5)).toBe(true);
    expect(hasAlphaNear(alphas, 0.8)).toBe(true);

    await withPdfJs(exported, async (doc) => {
      const page = await doc.getPage(1);
      const item = (await page.getTextContent()).items.find(
        (entry) => "str" in entry && entry.str.includes("Rotated"),
      ) as { str: string; transform: number[] } | undefined;
      expect(item?.str).toBe("Rotated note");
      expect(Math.abs(item!.transform[1] ?? 0) > 0.01 || Math.abs(item!.transform[2] ?? 0) > 0.01).toBe(true);
      page.cleanup();
    });
  });

  it("draws non-Latin text as a picture and reports it when rasterizing is unavailable", async () => {
    const srcBytes = await makePdf([{ width: 600, height: 400 }]);
    const inkMap = new Map<number, SlideInk>([
      [
        1,
        makeSlideInk(1, [], {
          size: { width: 600, height: 400 },
          objects: [makeTextBox("txt-jp", { text: "こんにちは世界", color: "#1d4ed8", x: 40, y: 40, width: 260, height: 40 })],
        }),
      ],
    ]);

    const exported = await exportPdf(srcBytes, inkMap, { rasterizeTextBox: async () => TINY_PNG });
    expect(countImageXObjects(await PDFDocument.load(exported))).toBe(1);

    const warnings: string[] = [];
    const withoutRaster = await exportPdf(srcBytes, inkMap, {
      rasterizeTextBox: async () => null,
      onWarning: (message) => warnings.push(message),
    });
    expect(warnings.length).toBeGreaterThan(0);
    expect(countImageXObjects(await PDFDocument.load(withoutRaster))).toBe(0);
  });

  it("keeps one shared draw order across layers and leaves out hidden layers", () => {
    const strokes = [
      makeStroke({ id: "000000005-pen000001", width: 2, points: [0, 0, 0.5, 0] }),
      makeStroke({ id: "000000001-hl000001", tool: "highlighter", color: "#facc15", width: 10, points: [0, 0, 0.5, 0] }),
      makeStroke({ id: "000000003-pen000002", width: 2, z: 3, points: [0, 0, 0.5, 0] }),
    ];
    const objects = [
      makeImageObj("000000002-img000001", "a.png", { x: 0, y: 0, width: 10, height: 10, z: 4 }),
      makeImageObj("000000004-img000002", "a.png", { x: 0, y: 0, width: 10, height: 10, layer: "layer-hidden" }),
    ];
    const layers = [makeLayer("layer-1", 0), makeLayer("layer-hidden", 1, { name: "Hidden", hidden: true })];
    const ordered = orderSlideItemsForDraw(strokes, objects, layers, true);
    expect(ordered.map((item) => (item.kind === "stroke" ? item.stroke.id : item.object.id))).toEqual([
      "000000001-hl000001",
      "000000005-pen000001",
      "000000003-pen000002",
      "000000002-img000001",
    ]);
  });

  it("places object text at the same rotated and cropped page coordinates as strokes", async () => {
    const srcBytes = await makePdf([{ width: 700, height: 500, cropBox: [40, 50, 600, 400], rotate: 90 }]);
    const box = makeTextBox("rot-text", { text: "Here", size: 18, color: "#111827", x: 100, y: 150, width: 200, height: 50 });
    const exported = await exportPdf(
      srcBytes,
      new Map([[1, makeSlideInk(1, [], { size: { width: 400, height: 600 }, objects: [box] })]]),
    );
    const firstLine = layoutTextBox(box).lines[0]!;
    const expected = slidePointToPdfPoint(
      box.x + firstLine.x,
      box.y + firstLine.baselineY,
      { x: 40, y: 50, width: 600, height: 400 },
      90,
    );

    await withPdfJs(exported, async (doc) => {
      const pdfPage = await doc.getPage(1);
      const item = (await pdfPage.getTextContent()).items.find(
        (entry) => "str" in entry && entry.str === "Here",
      ) as { transform: number[] } | undefined;
      expect(item).toBeDefined();
      expect(item!.transform[4] ?? 0).toBeCloseTo(expected[0], 0);
      expect(item!.transform[5] ?? 0).toBeCloseTo(expected[1], 0);
      pdfPage.cleanup();
    });
  });

  it("exports inserted slides in order with ink matched by key and strips SlideInkPage entries and deck record", async () => {
    const srcBytes = await makePdf([{ width: 720, height: 450 }, { width: 720, height: 450 }]);
    const sStart = insertPage(createEmptyDeckPages(), [1, 2], {
      position: 1,
      width: 600,
      height: 400,
      style: "lined",
      nowMs: 1000,
    });
    const sMid = insertPage(sStart.file, orderPageKeys(2, sStart.file, () => false), {
      position: 3,
      width: 500,
      height: 350,
      style: "grid",
      nowMs: 2000,
    });
    const inkMap = new Map<number, SlideInk>([
      [
        sMid.key,
        makeSlideInk(sMid.key, [], {
          size: { width: 500, height: 350 },
          objects: [makeTextBox("txt-mid", { text: "InsertedText", size: 18, color: "#111827", x: 40, y: 60, height: 40 })],
        }),
      ],
      [
        2,
        makeSlideInk(2, [], {
          size: { width: 720, height: 450 },
          objects: [makeTextBox("txt-orig2", { text: "OriginalTwoText", size: 18, color: "#111827", x: 40, y: 60, width: 220, height: 40 })],
        }),
      ],
    ]);

    const built = await buildDeckPdf(srcBytes, sMid.file, () => false);
    if (built.status !== "ok") throw new Error(built.detail);
    const exported = await exportPdf(built.bytes, inkMap, { pageOrder: built.order });

    expect(readDeckRecord(exported)).toBeNull();
    expect(Buffer.from(exported).toString("latin1").includes("%SlideInk")).toBe(false);

    const outDoc = await PDFDocument.load(exported);
    expect(outDoc.getPageCount()).toBe(4);
    for (const page of outDoc.getPages()) {
      expect(page.node.get(PDFName.of(SLIDE_INK_PAGE_KEY))).toBeUndefined();
    }

    await withPdfJs(exported, async (jsDoc) => {
      expect(jsDoc.numPages).toBe(4);
      const p1 = await jsDoc.getPage(1);
      expect(p1.getViewport({ scale: 1 }).width).toBeCloseTo(600, 2);
      p1.cleanup();
      for (const [pageNum, expectedWidth, expectedText] of [
        [3, 500, "InsertedText"],
        [4, 720, "OriginalTwoText"],
      ] as const) {
        const p = await jsDoc.getPage(pageNum);
        expect(p.getViewport({ scale: 1 }).width).toBeCloseTo(expectedWidth, 2);
        expect((await p.getTextContent()).items.some((it) => "str" in it && it.str === expectedText)).toBe(true);
        p.cleanup();
      }
    });
  });
});
