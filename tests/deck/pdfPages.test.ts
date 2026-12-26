import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFPageTree,
  PDFRef,
  PDFString,
  StandardFonts,
} from "pdf-lib";
import { describe, expect, it } from "vitest";
import type { SlideInk } from "../../src/contracts";
import { inspectDeckRecord, readDeckRecord, validateDeckRecord } from "../../src/deck/deckRecord";
import { computeDeckId } from "../../src/deck/id";
import { createNewDeckPdf } from "../../src/deck/newDeck";
import {
  createEmptyDeckPages,
  insertPage,
  mergeDeckPages,
  orderPageKeys,
  setPageRemoved,
  type DeckPagesFile,
  type InsertedPage,
} from "../../src/deck/pages";
import {
  SLIDE_INK_ANNOT_PREFIX,
  computeInkHash,
  extractOriginalPdfBytes,
  inspectPdfWritability,
  removeInkFromPdfBytes,
  serializeIncrementalUpdate,
  writeInkToPdfBytes,
} from "../../src/deck/pdfInk";
import {
  SLIDE_INK_PAGE_KEY,
  buildDeckPdf,
  computePagesHash,
  displayedPageSize,
  readEmbeddedDeckPages,
  readPhysicalPageKeys,
} from "../../src/deck/pdfPages";
import { inkModule } from "../../src/view/inkModule";
import { bytesEqual, makeLineStroke, makePdf, makeSlideInk, withPdfJs } from "../helpers/builders";

const none = (): boolean => false;

const makeInk = (key: number, strokeId: string, width = 720, height = 450): SlideInk =>
  makeSlideInk(
    key,
    [makeLineStroke(strokeId, 40, 40, 220, 140, { color: "#dc2626", width: 4 })],
    { size: { width, height } },
  );

const addSlide = (
  file: DeckPagesFile,
  order: number[],
  position: number,
  opts: Partial<{ width: number; height: number; style: "blank" | "lined" | "grid"; nowMs: number }> = {},
) =>
  insertPage(file, order, {
    position,
    width: opts.width ?? 720,
    height: opts.height ?? 450,
    style: opts.style ?? "blank",
    nowMs: opts.nowMs ?? 1000,
  });

async function buildOk(bytes: Uint8Array, file: DeckPagesFile, baseCount?: number) {
  const res = await buildDeckPdf(bytes, file, none, baseCount);
  if (res.status !== "ok") throw new Error(res.detail);
  return res;
}

async function writeOk(bytes: Uint8Array, ink: Map<number, SlideInk>, pages: DeckPagesFile) {
  const res = await writeInkToPdfBytes(bytes, ink, inkModule.strokeOutline, { pages });
  if (res.status !== "written") throw new Error(`expected written, got ${res.status}`);
  return res;
}

async function createNestedInheritedTreePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const pages = [1, 2, 3].map((i) => {
    const p = doc.addPage([800, 600]);
    p.drawText(`Nested ${i}`, { x: 50, y: 200, size: 20, font });
    return p;
  });
  const ctx = doc.context;
  const rootPagesRef = doc.catalog.get(PDFName.of("Pages")) as PDFRef;
  const sharedResources = pages[0]!.node.get(PDFName.of("Resources"));
  const makeBranch = (box: number[], rot: number, kids: PDFRef[]) => {
    const tree = PDFPageTree.withContext(ctx, rootPagesRef);
    tree.set(PDFName.of("MediaBox"), ctx.obj(box));
    tree.set(PDFName.of("Rotate"), PDFNumber.of(rot));
    if (sharedResources) tree.set(PDFName.of("Resources"), sharedResources);
    tree.set(PDFName.of("Kids"), ctx.obj(kids));
    tree.set(PDFName.of("Count"), PDFNumber.of(kids.length));
    return ctx.register(tree);
  };
  const subLeft = makeBranch([0, 0, 800, 600], 90, [pages[0]!.ref, pages[1]!.ref]);
  const subRight = makeBranch([0, 0, 640, 480], 180, [pages[2]!.ref]);
  for (const [leaf, parent] of [
    [pages[0]!, subLeft],
    [pages[1]!, subLeft],
    [pages[2]!, subRight],
  ] as const) {
    for (const k of ["MediaBox", "Rotate", "Resources"]) leaf.node.delete(PDFName.of(k));
    leaf.node.set(PDFName.of("Parent"), parent);
  }
  const rootPages = doc.catalog.Pages();
  rootPages.set(PDFName.of("Kids"), ctx.obj([subLeft, subRight]));
  rootPages.set(PDFName.of("Count"), PDFNumber.of(3));
  return doc.save({ useObjectStreams: false });
}

const createRotatedCroppedUserUnitPdf = () =>
  makePdf([
    { width: 700, height: 500, cropBox: [40, 50, 500, 360], rotate: 90, userUnit: 2 },
    { width: 600, height: 400, cropBox: [20, 30, 480, 320], rotate: 270 },
    { width: 500, height: 700, cropBox: [10, 20, 460, 620], rotate: 180 },
  ]);

const inspectWithPdfJs = (pdfBytes: Uint8Array) =>
  withPdfJs(pdfBytes, async (jsDoc) => {
    const sizes: Array<{ width: number; height: number }> = [];
    const annotCounts: number[] = [];
    for (let i = 1; i <= jsDoc.numPages; i++) {
      const page = await jsDoc.getPage(i);
      const vp = page.getViewport({ scale: 1 });
      sizes.push({ width: vp.width, height: vp.height });
      const annots = await page.getAnnotations();
      annotCounts.push(annots.filter((a: { subtype?: string }) => a.subtype === "Stamp").length);
      page.cleanup();
    }
    return { numPages: jsDoc.numPages, sizes, annotCounts };
  });

const pageTexts = (bytes: Uint8Array) =>
  withPdfJs(bytes, async (doc) => {
    const texts: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const content = await (await doc.getPage(i)).getTextContent();
      texts.push(content.items.map((item) => ("str" in item ? item.str : "")).join(""));
    }
    return texts;
  });

function makeStartMiddleEndInserts(
  baseCount: number,
  sizes: Array<{ width: number; height: number }>,
  style: "blank" | "lined" | "grid" = "lined",
) {
  const empty = createEmptyDeckPages();
  const s1 = addSlide(empty, orderPageKeys(baseCount, empty, none), 1, { ...sizes[0]!, style, nowMs: 1000 });
  const s2 = addSlide(s1.file, orderPageKeys(baseCount, s1.file, none), 3, {
    ...(sizes[1] ?? sizes[0]!),
    style: "grid",
    nowMs: 2000,
  });
  const cur = orderPageKeys(baseCount, s2.file, none);
  const s3 = addSlide(s2.file, cur, cur.length + 1, { ...sizes[sizes.length - 1]!, style: "blank", nowMs: 3000 });
  return { file: s3.file, startKey: s1.key, middleKey: s2.key, endKey: s3.key };
}

async function threeWithInserted(): Promise<{ bytes: Uint8Array; file: DeckPagesFile; key: number }> {
  const { file, key } = addSlide(createEmptyDeckPages(), [1, 2, 3], 2);
  const built = await buildOk(await makePdf(3), file);
  return { bytes: built.bytes, file, key };
}

describe("pdfPages and incremental slide insertion with ink", () => {
  it("matches pdf.js viewport size for cropped, rotated and UserUnit pages", async () => {
    const bytes = await createRotatedCroppedUserUnitPdf();
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    const jsInfo = await inspectWithPdfJs(bytes);
    expect(doc.getPageCount()).toBe(jsInfo.numPages);
    for (let i = 0; i < doc.getPageCount(); i++) {
      const size = displayedPageSize(doc.getPage(i));
      expect(size.width).toBeCloseTo(jsInfo.sizes[i]!.width, 4);
      expect(size.height).toBeCloseTo(jsInfo.sizes[i]!.height, 4);
    }
  });

  it("inserts at start, middle and end across flat, nested-inherited, rotated/cropped, xref-stream+objstm, and styled new decks", async () => {
    const variants = [
      { name: "flat", bytes: await makePdf(3), baseCount: 3 },
      { name: "nested-inherited", bytes: await createNestedInheritedTreePdf(), baseCount: 3 },
      { name: "rotated-cropped-userunit", bytes: await createRotatedCroppedUserUnitPdf(), baseCount: 3 },
      { name: "xref-stream-objstm", bytes: await makePdf(3, { useObjectStreams: true }), baseCount: 3 },
      { name: "new-deck-lined", bytes: (await createNewDeckPdf("lined", { pageCount: 2 })).bytes, baseCount: 2 },
    ];

    for (const variant of variants) {
      const origDeckId = await computeDeckId(variant.bytes);
      const origDoc = await PDFDocument.load(variant.bytes, { updateMetadata: false });
      const origSizes = origDoc.getPages().map((p) => displayedPageSize(p));
      const { file: pagesFile, startKey, middleKey, endKey } = makeStartMiddleEndInserts(
        variant.baseCount,
        origSizes,
        "lined",
      );
      const expectedOrder =
        variant.baseCount === 3
          ? [startKey, 1, middleKey, 2, 3, endKey]
          : [startKey, 1, middleKey, 2, endKey];

      const built = await buildOk(variant.bytes, pagesFile);
      expect(built.basePages, variant.name).toBe(variant.baseCount);
      expect(built.order, variant.name).toEqual(expectedOrder);
      expect(bytesEqual(built.bytes.subarray(0, variant.bytes.byteLength), variant.bytes)).toBe(true);

      const builtDoc = await PDFDocument.load(built.bytes, { updateMetadata: false });
      expect(readPhysicalPageKeys(builtDoc), variant.name).toEqual(expectedOrder);
      for (const idx of [0, 2, expectedOrder.length - 1]) {
        const page = builtDoc.getPage(idx);
        for (const key of ["MediaBox", "CropBox", "Resources", SLIDE_INK_PAGE_KEY]) {
          expect(page.node.get(PDFName.of(key))).toBeDefined();
        }
        expect(page.getRotation().angle).toBe(0);
        expect(page.node.lookupMaybe(PDFName.of("UserUnit"), PDFNumber)?.asNumber()).toBe(1);
      }

      const jsBuilt = await inspectWithPdfJs(built.bytes);
      expect(jsBuilt.numPages).toBe(expectedOrder.length);
      for (let i = 0; i < expectedOrder.length; i++) {
        const key = expectedOrder[i]!;
        const expected = key <= variant.baseCount ? origSizes[key - 1]! : pagesFile.pages.find((p) => p.key === key)!;
        expect(jsBuilt.sizes[i]!.width).toBeCloseTo(expected.width, 3);
        expect(jsBuilt.sizes[i]!.height).toBeCloseTo(expected.height, 3);
      }

      const lastSize = origSizes[variant.baseCount - 1]!;
      const inkMap = new Map<number, SlideInk>([
        [variant.baseCount, makeInk(variant.baseCount, "000000001-origlast", lastSize.width, lastSize.height)],
        [middleKey, makeInk(middleKey, "000000002-insertedmid", origSizes[1]!.width, origSizes[1]!.height)],
      ]);

      const writtenA = await writeOk(variant.bytes, inkMap, pagesFile);
      const writtenB = await writeOk(variant.bytes, inkMap, pagesFile);
      expect(bytesEqual(writtenA.bytes, writtenB.bytes)).toBe(true);
      expect(bytesEqual(writtenA.bytes.subarray(0, variant.bytes.byteLength), variant.bytes)).toBe(true);
      expect(await computeDeckId(writtenA.bytes)).toBe(origDeckId);

      const rec = readDeckRecord(writtenA.bytes);
      expect(rec).toMatchObject({
        id: origDeckId,
        original: variant.bytes.byteLength,
        ink: writtenA.inkHash,
        pages: await computePagesHash(pagesFile, expectedOrder),
      });

      const jsWritten = await inspectWithPdfJs(writtenA.bytes);
      expect(jsWritten.numPages).toBe(expectedOrder.length);
      expect(jsWritten.annotCounts[expectedOrder.indexOf(middleKey)]).toBe(1);
      expect(jsWritten.annotCounts[expectedOrder.indexOf(variant.baseCount)]).toBe(1);
      expect(jsWritten.annotCounts[0]).toBe(0);

      expect(
        (await writeInkToPdfBytes(writtenA.bytes, inkMap, inkModule.strokeOutline, { pages: pagesFile })).status,
      ).toBe("unchanged");
      expect((await readEmbeddedDeckPages(writtenA.bytes)).pages.map((p) => p.key).sort((a, b) => a - b)).toEqual(
        pagesFile.pages.map((p) => p.key).sort((a, b) => a - b),
      );

      const removedInk = await removeInkFromPdfBytes(writtenA.bytes, { pages: pagesFile });
      if (removedInk.status !== "removed") throw new Error(variant.name);
      expect(bytesEqual(removedInk.bytes.subarray(0, variant.bytes.byteLength), variant.bytes)).toBe(true);
      expect(readDeckRecord(removedInk.bytes)).toMatchObject({
        pages: rec?.pages,
        original: variant.bytes.byteLength,
      });
      expect(readDeckRecord(removedInk.bytes)?.ink).toBeUndefined();
      expect(await computeDeckId(removedInk.bytes)).toBe(origDeckId);

      const jsAfterRemove = await inspectWithPdfJs(removedInk.bytes);
      expect(jsAfterRemove.numPages).toBe(expectedOrder.length);
      expect(jsAfterRemove.annotCounts.every((c) => c === 0)).toBe(true);
      expect((await removeInkFromPdfBytes(removedInk.bytes, { pages: pagesFile })).status).toBe("unchanged");

      const allRemoved = pagesFile.pages.reduce((acc, p) => setPageRemoved(acc, p.key, true, 9000), pagesFile);
      const restoreOrig = await writeInkToPdfBytes(removedInk.bytes, new Map(), inkModule.strokeOutline, {
        pages: allRemoved,
      });
      expect(restoreOrig.status).toBe("removed");
      if (restoreOrig.status === "removed") expect(bytesEqual(restoreOrig.bytes, variant.bytes)).toBe(true);
    }
  });

  it("draws unknown future page styles as blank pages and preserves unknown fields in SlideInkPage", async () => {
    const base = addSlide(createEmptyDeckPages(), [1], 2);
    const futureEntry: InsertedPage = {
      ...base.file.pages[0]!,
      style: "dotted" as InsertedPage["style"],
      futureLabel: "Slide (1) \\ \u2605",
      nestedMeta: { b: 2, a: 1 },
    };
    const built = await buildOk(await makePdf(1), { version: 1, pages: [futureEntry] });
    expect((await readEmbeddedDeckPages(built.bytes)).pages).toEqual([futureEntry]);
    expect(await inspectWithPdfJs(built.bytes)).toMatchObject({
      numPages: 2,
      sizes: [expect.anything(), { width: 720, height: 450 }],
    });
  });

  it("satisfies 0.1.4 extractOriginalPdfBytes and computeInkHash compatibility", async () => {
    const original = await makePdf(2);
    const ins = addSlide(createEmptyDeckPages(), [1, 2], 2);
    const slidesOnly = await writeOk(original, new Map(), ins.file);
    const oldRec = inspectDeckRecord(slidesOnly.bytes);
    expect(oldRec.isTrailing).toBe(true);
    expect(oldRec.record?.ink).toBeUndefined();
    expect(oldRec.record?.pages).toBeDefined();
    expect(oldRec.record?.original).toBe(original.byteLength);
    expect(validateDeckRecord(oldRec.record)).not.toBeNull();
    const extracted = extractOriginalPdfBytes(slidesOnly.bytes);
    expect(extracted.hasAppendedInk).toBe(true);
    expect(bytesEqual(extracted.originalBytes, original)).toBe(true);

    const ink = new Map<number, SlideInk>([
      [1, makeInk(1, "000000001-v014")],
      [2, makeInk(2, "000000002-v014")],
    ]);
    const slidesAndInk = await writeOk(original, ink, ins.file);
    expect(slidesAndInk.inkHash).toBe(await computeInkHash(ink));
    expect(bytesEqual(extractOriginalPdfBytes(slidesAndInk.bytes).originalBytes, original)).toBe(true);
  });

  it("blocks encrypted, signed and damaged PDFs on insert while opening encrypted PDFs untouched when nothing is inserted", async () => {
    const encrypted = await makePdf(1, { encrypted: true });
    expect(await buildDeckPdf(encrypted, createEmptyDeckPages(), none)).toMatchObject({
      status: "ok",
      bytes: encrypted,
      order: [1],
      basePages: 1,
    });

    const ins = addSlide(createEmptyDeckPages(), [1], 2);
    expect(await buildDeckPdf(encrypted, ins.file, none)).toMatchObject({ status: "blocked", reason: "encrypted" });
    expect(await buildDeckPdf(await makePdf(1, { signed: true }), ins.file, none)).toMatchObject({
      status: "blocked",
      reason: "signed",
    });
    const valid = await makePdf(1);
    expect(
      await buildDeckPdf(valid.subarray(0, Math.floor(valid.byteLength * 0.5)), ins.file, none),
    ).toMatchObject({ status: "blocked", reason: "damaged" });
  });

  it("produces byte-identical PDFs on two offline devices after merging their page lists", async () => {
    const original = await makePdf(2, { useObjectStreams: true });
    const devA = addSlide(createEmptyDeckPages(), [1, 2], 2, { style: "lined", nowMs: 1000 });
    const devB = addSlide(createEmptyDeckPages(), [1, 2], 2, { style: "grid", nowMs: 2000 });
    const inkA = new Map<number, SlideInk>([
      [devA.key, makeInk(devA.key, "000000001-deva")],
      [devB.key, makeInk(devB.key, "000000002-devb")],
    ]);
    const inkB = new Map<number, SlideInk>([
      [devB.key, makeInk(devB.key, "000000002-devb")],
      [devA.key, makeInk(devA.key, "000000001-deva")],
    ]);

    const resA = await writeOk(original, inkA, mergeDeckPages(devA.file, devB.file));
    const resB = await writeOk(original, inkB, mergeDeckPages(devB.file, devA.file));
    expect(bytesEqual(resA.bytes, resB.bytes)).toBe(true);
    expect((await inspectWithPdfJs(resA.bytes)).numPages).toBe(4);
  });

  it("recognises slides already in the file after a foreign app appends data and does not duplicate them", async () => {
    const ins1 = addSlide(createEmptyDeckPages(), [1, 2], 2, { style: "lined" });
    const written1 = await writeOk(
      await makePdf(2),
      new Map([
        [1, makeInk(1, "000000001-s1")],
        [ins1.key, makeInk(ins1.key, "000000002-ins1")],
      ]),
      ins1.file,
    );

    const wCheck = await inspectPdfWritability(written1.bytes);
    if (!wCheck.ok) throw new Error("not writable");
    const fCtx = wCheck.doc.context;
    const foreignRef = PDFRef.of(wCheck.trailerSize, 0);
    const foreignAnnot = fCtx.obj({
      Type: PDFName.of("Annot"),
      Subtype: PDFName.of("Text"),
      Rect: [10, 10, 30, 30],
      Contents: PDFString.of("Foreign note"),
      NM: PDFString.of("Foreign-note-1"),
      F: 4,
    });
    const page0 = wCheck.doc.getPage(0);
    const curAnnots = page0.node.Annots()!;
    const nextAnnots = PDFArray.withContext(fCtx);
    for (let i = 0; i < curAnnots.size(); i++) nextAnnots.push(curAnnots.get(i));
    nextAnnots.push(foreignRef);
    page0.node.set(PDFName.of("Annots"), nextAnnots);

    const foreignModified = serializeIncrementalUpdate(
      written1.bytes,
      wCheck,
      [
        [foreignRef, foreignAnnot],
        [page0.ref, page0.node],
      ],
      wCheck.trailerSize + 1,
    );
    expect(extractOriginalPdfBytes(foreignModified).hasForeignTrailingData).toBe(true);
    expect(await buildDeckPdf(foreignModified, ins1.file, none)).toMatchObject({
      status: "ok",
      bytes: foreignModified,
      order: [1, ins1.key, 2],
      basePages: 2,
    });

    const ins2 = addSlide(ins1.file, [1, ins1.key, 2], 4, { style: "grid", nowMs: 2000 });
    const rewritten = await writeOk(
      foreignModified,
      new Map([
        [1, makeInk(1, "000000003-s1-new")],
        [ins1.key, makeInk(ins1.key, "000000004-ins1-new")],
        [ins2.key, makeInk(ins2.key, "000000005-ins2")],
      ]),
      ins2.file,
    );

    const afterDoc = await PDFDocument.load(rewritten.bytes, { updateMetadata: false });
    expect(readPhysicalPageKeys(afterDoc)).toEqual([1, ins1.key, 2, ins2.key]);
    expect(afterDoc.getPageCount()).toBe(4);
    const p0Annots = afterDoc.getPage(0).node.Annots()!;
    const p0Names = Array.from({ length: p0Annots.size() }, (_, i) => {
      const d = afterDoc.context.lookup(p0Annots.get(i)) as PDFDict;
      return (d.lookup(PDFName.of("NM")) as PDFString).decodeText();
    });
    expect(p0Names).toEqual(["Foreign-note-1", `${SLIDE_INK_ANNOT_PREFIX}page-1`]);
    expect(await inspectWithPdfJs(rewritten.bytes)).toMatchObject({ numPages: 4, annotCounts: [1, 1, 0, 1] });
  });

  it("reports the order that is really in the file after another app moved an inserted slide", async () => {
    const { bytes, file, key } = await threeWithInserted();
    const doc = await PDFDocument.load(bytes);
    const kids = doc.catalog.Pages().Kids();
    const refs = [0, 1, 2, 3].map((i) => kids.get(i));
    [refs[0], refs[2], refs[3], refs[1]].forEach((ref, i) => kids.set(i, ref!));
    const moved = await doc.save({ useObjectStreams: false });
    const next = addSlide(file, [1, 2, 3, key], 3, { nowMs: 2000 });

    expect((await buildOk(moved, file)).order).toEqual([1, 2, 3, key]);
    const built = await buildOk(moved, next.file);
    expect(built.order).toEqual([1, 2, next.key, 3, key]);
    expect(readPhysicalPageKeys(await PDFDocument.load(built.bytes))).toEqual(built.order);
    expect(await pageTexts(built.bytes)).toEqual(["Original 1", "Original 2", "", "Original 3", ""]);
  });

  it("gives a copied inserted slide its own key, the same on every device", async () => {
    const { bytes, file, key } = await threeWithInserted();
    const doc = await PDFDocument.load(bytes);
    const pagesNode = doc.catalog.Pages();
    pagesNode.Kids().insert(2, doc.context.register(doc.getPage(1).node.clone(doc.context)));
    pagesNode.set(PDFName.of("Count"), PDFNumber.of(5));
    const copied = await doc.save({ useObjectStreams: false });
    const first = await buildOk(copied, file);
    const second = await buildOk(copied, createEmptyDeckPages());
    expect(first.order).toEqual(second.order);
    expect(first.order).toHaveLength(5);
    expect(first.order.filter((k) => k <= 3)).toEqual([1, 2, 3]);
    expect(first.order[1]).toBe(key);
    expect(new Set(first.order).size).toBe(5);
    expect(await pageTexts(first.bytes)).toEqual(["Original 1", "", "", "Original 2", "Original 3"]);
  });

  it("never counts an inserted slide it cannot read as an original page", async () => {
    const { bytes } = await threeWithInserted();
    for (const entry of ['{"key":7777777777,"form":"later"}', "not json"]) {
      const doc = await PDFDocument.load(bytes);
      doc.getPage(1).node.set(PDFName.of(SLIDE_INK_PAGE_KEY), PDFString.of(entry));
      const built = await buildOk(await doc.save({ useObjectStreams: false }), createEmptyDeckPages());
      expect(built.basePages).toBe(3);
      expect([built.order[0], built.order[2], built.order[3]]).toEqual([1, 2, 3]);
      expect(built.order[1]).toBeGreaterThanOrEqual(1_000_000_000);
      if (entry.startsWith("{")) expect(built.order[1]).toBe(7_777_777_777);
    }
  });

  it("does not parse the PDF when there is nothing to insert and the page count is known", async () => {
    expect((await buildOk(new Uint8Array([1, 2, 3]), createEmptyDeckPages(), 3)).order).toEqual([1, 2, 3]);
  });
});
