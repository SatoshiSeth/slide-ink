import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFObjectStream,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  StandardFonts,
  degrees,
  rgb,
} from "pdf-lib";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import { describe, expect, it } from "vitest";
import type { DeckLayer, SlideInk, Stroke } from "../../src/contracts";
import { inspectDeckRecord, readDeckRecord } from "../../src/deck/deckRecord";
import { exportDeckWithInk, getDisplayedSlideSize } from "../../src/deck/exportPdf";
import { computePdfSha256Hex } from "../../src/deck/id";
import { createDefaultDeckLayers } from "../../src/deck/layers";
import { createNewDeckPdf } from "../../src/deck/newDeck";
import {
  SLIDE_INK_ANNOT_PREFIX,
  computeInkHash,
  extractOriginalPdfBytes,
  inspectPdfWritability,
  preparePdfBytesForReading,
  removeInkFromPdfBytes,
  writeInkToPdfBytes,
} from "../../src/deck/pdfInk";
import { bytesEqual, makeLineStroke } from "../helpers/builders";
import { inkModule } from "../../src/view/inkModule";

const execFileAsync = promisify(execFile);

const makePenStroke = (id: string, x0: number, y0: number, x1: number, y1: number, color = "#dc2626"): Stroke => ({
  ...makeLineStroke(id, x0, y0, x1, y1, { color, width: 6 }),
  points: [x0, y0, 0.5, 0, (x0 + x1) / 2, (y0 + y1) / 2, 0.5, 16, x1, y1, 0.5, 32],
});

const makeHighlighterStroke = (id: string, x0: number, y0: number, x1: number, y1: number): Stroke =>
  makeLineStroke(id, x0, y0, x1, y1, { tool: "highlighter", color: "#facc15", width: 22 });

async function verifyWithPdfLibAndPdfJs(
  pdfBytes: Uint8Array,
  expectedPageCount: number,
  expectedSlideInkPages: readonly number[],
): Promise<void> {
  const doc = await PDFDocument.load(pdfBytes, { updateMetadata: false });
  expect(doc.getPageCount()).toBe(expectedPageCount);

  const task = pdfjsLib.getDocument({ data: new Uint8Array(pdfBytes) });
  const jsDoc = await task.promise;
  try {
    expect(jsDoc.numPages).toBe(expectedPageCount);
    for (const pageNum of expectedSlideInkPages) {
      const page = await jsDoc.getPage(pageNum);
      const annots = await page.getAnnotations();
      const own = annots.filter(
        (a: { id?: string; annotationName?: string; subtype?: string }) =>
          a.subtype === "Stamp",
      );
      expect(own.length).toBeGreaterThanOrEqual(1);
      page.cleanup();
    }
  } finally {
    await task.destroy();
  }
}

async function buildHybridReferencePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const page = doc.addPage([720, 450]);
  page.drawText("Hybrid reference page", { x: 40, y: 200, size: 22, font, color: rgb(0.1, 0.2, 0.6) });

  const classicBytes = await doc.save({ useObjectStreams: false });
  const parsed = await PDFDocument.load(classicBytes, { updateMetadata: false });
  const ctx = parsed.context;

  const extraObjNum = ctx.largestObjectNumber + 1;
  const objStmNum = extraObjNum + 1;
  const xrefStmNum = objStmNum + 1;

  const hiddenDict = ctx.obj({ Type: PDFName.of("SlideInkHybridMeta"), Note: PDFString.of("in-objstm") });
  const objStm = PDFObjectStream.withContextAndObjects(
    ctx,
    [[PDFRef.of(extraObjNum, 0), hiddenDict]],
    true,
  );
  const objStmBuf = new Uint8Array(objStm.sizeInBytes());
  objStm.copyBytesInto(objStmBuf, 0);

  const enc = new TextEncoder();
  const baseText = new TextDecoder("latin1").decode(classicBytes);
  const m = /startxref\s+(\d+)\s+%%EOF/.exec(baseText);
  const prevStartXRef = Number(m![1]);

  const chunks: Uint8Array[] = [classicBytes, enc.encode("\n")];
  let offset = classicBytes.byteLength + 1;

  const objStmOffset = offset;
  const h1 = enc.encode(`${objStmNum} 0 obj\n`);
  const t1 = enc.encode("\nendobj\n");
  chunks.push(h1, objStmBuf, t1);
  offset += h1.byteLength + objStmBuf.byteLength + t1.byteLength;

  const xrefStmOffset = offset;
  const rawXrefTable = new Uint8Array(3 * 7);
  const putRow = (idx: number, type: number, f2: number, f3: number) => {
    const p = idx * 7;
    rawXrefTable[p] = type;
    rawXrefTable[p + 1] = (f2 >>> 24) & 0xff;
    rawXrefTable[p + 2] = (f2 >>> 16) & 0xff;
    rawXrefTable[p + 3] = (f2 >>> 8) & 0xff;
    rawXrefTable[p + 4] = f2 & 0xff;
    rawXrefTable[p + 5] = (f3 >>> 8) & 0xff;
    rawXrefTable[p + 6] = f3 & 0xff;
  };
  putRow(0, 2, objStmNum, 0);
  putRow(1, 1, objStmOffset, 0);
  putRow(2, 1, xrefStmOffset, 0);

  const xrefStm = ctx.flateStream(rawXrefTable, {
    Type: PDFName.of("XRef"),
    Size: xrefStmNum + 1,
    W: [1, 4, 2],
    Index: [extraObjNum, 3],
    Root: ctx.trailerInfo.Root,
  });
  const xrefStmBuf = new Uint8Array(xrefStm.sizeInBytes());
  xrefStm.copyBytesInto(xrefStmBuf, 0);
  const h2 = enc.encode(`${xrefStmNum} 0 obj\n`);
  const t2 = enc.encode("\nendobj\n");
  chunks.push(h2, xrefStmBuf, t2);
  offset += h2.byteLength + xrefStmBuf.byteLength + t2.byteLength;

  const classicXrefOffset = offset;
  const hybridTable = enc.encode(
    `xref\n${objStmNum} 2\n` +
      `${String(objStmOffset).padStart(10, "0")} 00000 n \r\n` +
      `${String(xrefStmOffset).padStart(10, "0")} 00000 n \r\n` +
      `trailer\n<< /Size ${xrefStmNum + 1} /Root ${ctx.trailerInfo.Root!.toString()} /Prev ${prevStartXRef} /XRefStm ${xrefStmOffset} >>\n` +
      `startxref\n${classicXrefOffset}\n%%EOF\n`,
  );
  chunks.push(hybridTable);

  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

async function buildInheritedAttributesPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([700, 500]);
  page.drawText("Inherited page attrs", { x: 60, y: 200, size: 18, font, color: rgb(0, 0, 0) });

  const parentRef = page.node.get(PDFName.of("Parent"));
  const parent = doc.context.lookup(parentRef) as PDFDict;
  const mediaBox = page.node.get(PDFName.of("MediaBox"));
  const resources = page.node.get(PDFName.of("Resources"));
  if (mediaBox) {
    parent.set(PDFName.of("MediaBox"), mediaBox);
    page.node.delete(PDFName.of("MediaBox"));
  }
  parent.set(PDFName.of("CropBox"), doc.context.obj([30, 40, 630, 440]));
  parent.set(PDFName.of("Rotate"), PDFNumber.of(90));
  if (resources) {
    parent.set(PDFName.of("Resources"), resources);
    page.node.delete(PDFName.of("Resources"));
  }

  return doc.save({ useObjectStreams: false });
}

async function buildExistingAnnotsPdf(indirectAnnots: boolean): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([720, 450]);
  const existingAnnot = doc.context.obj({
    Type: PDFName.of("Annot"),
    Subtype: PDFName.of("Text"),
    Rect: [20, 20, 40, 40],
    Contents: PDFString.of("Keep me"),
    NM: PDFString.of("OtherApp-note-1"),
    F: 4,
  });
  const annotRef = doc.context.register(existingAnnot);
  const arr = PDFArray.withContext(doc.context);
  arr.push(annotRef);

  if (indirectAnnots) {
    const arrRef = doc.context.register(arr);
    page.node.set(PDFName.of("Annots"), arrRef);
  } else {
    page.node.set(PDFName.of("Annots"), arr);
  }

  return doc.save({ useObjectStreams: false });
}

async function buildSignedPdf(variant: "acroform" | "sigdict"): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([720, 450]);
  if (variant === "acroform") {
    const sigVal = doc.context.register(
      doc.context.obj({
        Type: PDFName.of("Sig"),
        Filter: PDFName.of("Adobe.PPKLite"),
        SubFilter: PDFName.of("adbe.pkcs7.detached"),
        ByteRange: [0, 10, 20, 30],
        Contents: PDFString.of("deadbeef"),
      }),
    );
    const sigField = doc.context.register(
      doc.context.obj({
        FT: PDFName.of("Sig"),
        T: PDFString.of("Signature1"),
        V: sigVal,
      }),
    );
    doc.catalog.set(
      PDFName.of("AcroForm"),
      doc.context.obj({
        SigFlags: 3,
        Fields: [sigField],
      }),
    );
  } else {
    doc.context.register(
      doc.context.obj({
        Type: PDFName.of("Sig"),
        ByteRange: [0, 10, 20, 30],
        Contents: PDFString.of("0000"),
      }),
    );
  }
  return doc.save({ useObjectStreams: false });
}

async function buildEncryptedMarkerPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage([720, 450]);
  const bytes = await doc.save({ useObjectStreams: false });
  const text = Buffer.from(bytes).toString("latin1");
  const patched = text.replace(
    /trailer\s*<<([\s\S]*?)>>/,
    "trailer\n<<$1/Encrypt << /Filter /Standard /V 2 /R 3 /Length 128 >> >>",
  );
  return new Uint8Array(Buffer.from(patched, "latin1"));
}

describe("pdfInk incremental annotation writer", () => {
  it("handles classic xref, xref stream + object streams, and hybrid-reference PDFs with exact original prefix and round-trip removal", async () => {
    const classicDoc = await PDFDocument.create();
    classicDoc.addPage([720, 450]);
    const classicBytes = await classicDoc.save({ useObjectStreams: false });

    const streamDoc = await PDFDocument.create();
    streamDoc.addPage([720, 450]);
    const streamBytes = await streamDoc.save({ useObjectStreams: true });

    const hybridBytes = await buildHybridReferencePdf();

    const ink = new Map<number, SlideInk>([
      [
        1,
        {
          version: 1,
          slide: 1,
          size: { width: 720, height: 450 },
          strokes: [
            makeHighlighterStroke("000000001-hl000001", 60, 100, 320, 100),
            makePenStroke("000000002-pen00001", 80, 180, 360, 260),
          ],
          deleted: [],
        },
      ],
    ]);

    for (const [label, original] of [
      ["classic", classicBytes],
      ["xref-stream", streamBytes],
      ["hybrid", hybridBytes],
    ] as const) {
      const result = await writeInkToPdfBytes(original, ink, inkModule.strokeOutline);
      expect(result.status, label).toBe("written");
      if (result.status !== "written") continue;

      expect(result.originalLength, label).toBe(original.byteLength);
      expect(bytesEqual(result.bytes.subarray(0, original.byteLength), original), label).toBe(true);

      const rec = readDeckRecord(result.bytes);
      expect(rec?.original, label).toBe(original.byteLength);
      expect(rec?.ink, label).toBe(result.inkHash);

      await verifyWithPdfLibAndPdfJs(result.bytes, 1, [1]);

      const second = await writeInkToPdfBytes(result.bytes, ink, inkModule.strokeOutline);
      expect(second.status, label).toBe("unchanged");

      const removed = await removeInkFromPdfBytes(result.bytes);
      expect(removed.status, label).toBe("removed");
      if (removed.status === "removed") {
        expect(bytesEqual(removed.bytes, original), label).toBe(true);
      }

      const emptyWrite = await writeInkToPdfBytes(result.bytes, new Map(), inkModule.strokeOutline);
      expect(emptyWrite.status, label).toBe("removed");
      if (emptyWrite.status === "removed") {
        expect(bytesEqual(emptyWrite.bytes, original), label).toBe(true);
      }
    }
  });

  it("produces 100% byte-identical output across devices regardless of input stroke order", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([720, 450]);
    const original = await doc.save({ useObjectStreams: true });

    const s1 = makePenStroke("000000001-aaaa0001", 40, 40, 200, 120, "#1d4ed8");
    const s2 = makeHighlighterStroke("000000002-bbbb0002", 60, 160, 300, 160);
    const s3 = makePenStroke("000000003-cccc0003", 100, 220, 400, 300, "#dc2626");

    const deviceA = new Map<number, SlideInk>([
      [1, { version: 1, slide: 1, size: { width: 720, height: 450 }, strokes: [s1, s2, s3], deleted: [] }],
    ]);
    const deviceB = new Map<number, SlideInk>([
      [1, { version: 1, slide: 1, size: { width: 720, height: 450 }, strokes: [s3, s1, s2], deleted: ["old-del"] }],
    ]);

    expect(await computeInkHash(deviceA)).toBe(await computeInkHash(deviceB));

    const outA = await writeInkToPdfBytes(original, deviceA, inkModule.strokeOutline);
    const outB = await writeInkToPdfBytes(original, deviceB, inkModule.strokeOutline);
    expect(outA.status).toBe("written");
    expect(outB.status).toBe("written");
    if (outA.status === "written" && outB.status === "written") {
      expect(bytesEqual(outA.bytes, outB.bytes)).toBe(true);
    }
  });

  it("preserves existing direct and indirect /Annots arrays and handles inherited page attributes", async () => {
    const ink = new Map<number, SlideInk>([
      [
        1,
        {
          version: 1,
          slide: 1,
          size: { width: 720, height: 450 },
          strokes: [makePenStroke("000000001-p1", 50, 50, 250, 150)],
          deleted: [],
        },
      ],
    ]);

    for (const indirect of [false, true]) {
      const original = await buildExistingAnnotsPdf(indirect);
      const written = await writeInkToPdfBytes(original, ink, inkModule.strokeOutline);
      expect(written.status).toBe("written");
      if (written.status !== "written") continue;

      expect(bytesEqual(written.bytes.subarray(0, original.byteLength), original)).toBe(true);
      const loaded = await PDFDocument.load(written.bytes, { updateMetadata: false });
      const annots = loaded.getPage(0).node.Annots();
      expect(annots?.size()).toBe(2);
      const names: string[] = [];
      for (let i = 0; i < (annots?.size() ?? 0); i++) {
        const d = loaded.context.lookup(annots!.get(i)) as PDFDict;
        const nm = d.lookup(PDFName.of("NM")) as PDFString;
        names.push(nm.decodeText());
      }
      expect(names).toEqual(["OtherApp-note-1", `${SLIDE_INK_ANNOT_PREFIX}page-1`]);
      await verifyWithPdfLibAndPdfJs(written.bytes, 1, [1]);
    }

    const inheritedBytes = await buildInheritedAttributesPdf();
    const inheritedInk = new Map<number, SlideInk>([
      [
        1,
        {
          version: 1,
          slide: 1,
          size: { width: 400, height: 600 },
          strokes: [makePenStroke("000000001-inh1", 50, 60, 250, 260)],
          deleted: [],
        },
      ],
    ]);
    const writtenInh = await writeInkToPdfBytes(inheritedBytes, inheritedInk, inkModule.strokeOutline);
    expect(writtenInh.status).toBe("written");
    if (writtenInh.status === "written") {
      expect(bytesEqual(writtenInh.bytes.subarray(0, inheritedBytes.byteLength), inheritedBytes)).toBe(true);
      await verifyWithPdfLibAndPdfJs(writtenInh.bytes, 1, [1]);
    }
  });

  it("keeps foreign data appended after our record and strips our old annotation so ink is not doubled", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([720, 450]);
    const orig = await doc.save({ useObjectStreams: false });

    const ink1 = new Map<number, SlideInk>([
      [1, { version: 1, slide: 1, size: { width: 720, height: 450 }, strokes: [makePenStroke("000000001-s1", 30, 30, 180, 90)], deleted: [] }],
    ]);
    const withInk1 = await writeInkToPdfBytes(orig, ink1, inkModule.strokeOutline);
    expect(withInk1.status).toBe("written");
    if (withInk1.status !== "written") return;

    const loadedWithInk = await PDFDocument.load(withInk1.bytes, { updateMetadata: false });
    const ctx = loadedWithInk.context;
    const foreignAnnot = ctx.obj({
      Type: PDFName.of("Annot"),
      Subtype: PDFName.of("Text"),
      Rect: [500, 300, 520, 320],
      Contents: PDFString.of("Preview comment"),
      NM: PDFString.of("Preview-comment-1"),
      F: 4,
    });
    const page0 = loadedWithInk.getPage(0);
    const existingAnnots = page0.node.Annots()!;
    const nextArr = PDFArray.withContext(ctx);
    for (let i = 0; i < existingAnnots.size(); i++) nextArr.push(existingAnnots.get(i));
    const foreignRefNum = ctx.largestObjectNumber + 1;
    const foreignRef = PDFRef.of(foreignRefNum, 0);
    nextArr.push(foreignRef);
    page0.node.set(PDFName.of("Annots"), nextArr);

    const enc = new TextEncoder();
    const prevTail = new TextDecoder("latin1").decode(withInk1.bytes.subarray(Math.max(0, withInk1.bytes.byteLength - 4096)));
    const prevMatch = /startxref\s+(\d+)\s+%%EOF/g;
    let prevStart = 0;
    let m: RegExpExecArray | null;
    while ((m = prevMatch.exec(prevTail)) !== null) prevStart = Number(m[1]);

    const chunks: Uint8Array[] = [withInk1.bytes, enc.encode("\n")];
    let offset = withInk1.bytes.byteLength + 1;
    const fOff = offset;
    const fBody = new Uint8Array(foreignAnnot.sizeInBytes());
    foreignAnnot.copyBytesInto(fBody, 0);
    const fHead = enc.encode(`${foreignRefNum} 0 obj\n`);
    const endObj = enc.encode("\nendobj\n");
    chunks.push(fHead, fBody, endObj);
    offset += fHead.byteLength + fBody.byteLength + endObj.byteLength;

    const pOff = offset;
    const pBody = new Uint8Array(page0.node.sizeInBytes());
    page0.node.copyBytesInto(pBody, 0);
    const pHead = enc.encode(`${page0.ref.objectNumber} 0 obj\n`);
    chunks.push(pHead, pBody, endObj);
    offset += pHead.byteLength + pBody.byteLength + endObj.byteLength;

    const xrefOff = offset;
    const xrefTail = enc.encode(
      `xref\n${page0.ref.objectNumber} 1\n${String(pOff).padStart(10, "0")} 00000 n \r\n` +
        `${foreignRefNum} 1\n${String(fOff).padStart(10, "0")} 00000 n \r\n` +
        `trailer\n<< /Size ${foreignRefNum + 1} /Root ${ctx.trailerInfo.Root!.toString()} /Prev ${prevStart} >>\n` +
        `startxref\n${xrefOff}\n%%EOF\n`,
    );
    chunks.push(xrefTail);
    const foreignModified = new Uint8Array(chunks.reduce((s, c) => s + c.byteLength, 0));
    let pos = 0;
    for (const c of chunks) {
      foreignModified.set(c, pos);
      pos += c.byteLength;
    }

    const inspected = inspectDeckRecord(foreignModified);
    expect(inspected.isTrailing).toBe(false);
    const extracted = extractOriginalPdfBytes(foreignModified);
    expect(extracted.hasForeignTrailingData).toBe(true);
    expect(extracted.originalBytes.byteLength).toBe(foreignModified.byteLength);

    const forReading = await preparePdfBytesForReading(foreignModified);
    const readDoc = await PDFDocument.load(forReading, { updateMetadata: false });
    const readAnnots = readDoc.getPage(0).node.Annots()!;
    expect(readAnnots.size()).toBe(1);
    const remainingAnnot = readDoc.context.lookup(readAnnots.get(0)) as PDFDict;
    expect((remainingAnnot.lookup(PDFName.of("NM")) as PDFString).decodeText()).toBe("Preview-comment-1");

    const ink2 = new Map<number, SlideInk>([
      [1, { version: 1, slide: 1, size: { width: 720, height: 450 }, strokes: [makePenStroke("000000002-s2", 100, 100, 300, 200)], deleted: [] }],
    ]);
    const rewritten = await writeInkToPdfBytes(foreignModified, ink2, inkModule.strokeOutline);
    expect(rewritten.status).toBe("written");
    if (rewritten.status === "written") {
      expect(bytesEqual(rewritten.bytes.subarray(0, foreignModified.byteLength), foreignModified)).toBe(true);
      const afterDoc = await PDFDocument.load(rewritten.bytes, { updateMetadata: false });
      const afterAnnots = afterDoc.getPage(0).node.Annots()!;
      expect(afterAnnots.size()).toBe(2);
      const nms = [0, 1].map((idx) =>
        ((afterDoc.context.lookup(afterAnnots.get(idx)) as PDFDict).lookup(PDFName.of("NM")) as PDFString).decodeText(),
      );
      expect(nms).toEqual(["Preview-comment-1", `${SLIDE_INK_ANNOT_PREFIX}page-1`]);
    }
  });

  it("blocks encrypted, signed and truncated/damaged PDFs without modifying them", async () => {
    const encrypted = await buildEncryptedMarkerPdf();
    expect((await inspectPdfWritability(encrypted)).ok).toBe(false);
    expect(await writeInkToPdfBytes(encrypted, new Map(), inkModule.strokeOutline)).toEqual({
      status: "unchanged",
      inkHash: "",
    });
    const ink = new Map<number, SlideInk>([
      [1, { version: 1, slide: 1, size: { width: 720, height: 450 }, strokes: [makePenStroke("000000001-e1", 10, 10, 50, 50)], deleted: [] }],
    ]);
    const encRes = await writeInkToPdfBytes(encrypted, ink, inkModule.strokeOutline);
    expect(encRes.status).toBe("blocked");
    if (encRes.status === "blocked") expect(encRes.reason).toBe("encrypted");

    for (const variant of ["acroform", "sigdict"] as const) {
      const signed = await buildSignedPdf(variant);
      const sigRes = await writeInkToPdfBytes(signed, ink, inkModule.strokeOutline);
      expect(sigRes.status).toBe("blocked");
      if (sigRes.status === "blocked") expect(sigRes.reason).toBe("signed");
    }

    const doc = await PDFDocument.create();
    doc.addPage([720, 450]);
    const valid = await doc.save();
    const truncated = valid.subarray(0, Math.floor(valid.byteLength * 0.6));
    const truncRes = await writeInkToPdfBytes(truncated, ink, inkModule.strokeOutline);
    expect(truncRes.status).toBe("blocked");
    if (truncRes.status === "blocked") expect(truncRes.reason).toBe("damaged");
  });

  it("preserves Slide Ink created deck id and style across write and remove", async () => {
    const created = await createNewDeckPdf("lined");
    const ink = new Map<number, SlideInk>([
      [1, { version: 1, slide: 1, size: { width: 960, height: 540 }, strokes: [makePenStroke("000000001-c1", 60, 60, 300, 180)], deleted: [] }],
    ]);
    const written = await writeInkToPdfBytes(created.bytes, ink, inkModule.strokeOutline);
    expect(written.status).toBe("written");
    if (written.status !== "written") return;

    expect(bytesEqual(written.bytes.subarray(0, created.bytes.byteLength), created.bytes)).toBe(true);
    const rec = readDeckRecord(written.bytes);
    expect(rec?.id).toBe(created.deckId);
    expect(rec?.style).toBe("lined");
    expect(rec?.original).toBe(created.bytes.byteLength);

    const removed = await removeInkFromPdfBytes(written.bytes);
    expect(removed.status).toBe("removed");
    if (removed.status === "removed") {
      expect(bytesEqual(removed.bytes, created.bytes)).toBe(true);
      expect(readDeckRecord(removed.bytes)).toEqual({ id: created.deckId, style: "lined" });
    }
  });

  it("handles a 60-page PDF with 1,000 strokes cleanly", async () => {
    const doc = await PDFDocument.create();
    for (let i = 0; i < 60; i++) {
      doc.addPage([720, 450]);
    }
    const bytes = await doc.save({ useObjectStreams: true });
    const inkMap = new Map<number, SlideInk>();
    for (let s = 1; s <= 10; s++) {
      const strokes: Stroke[] = [];
      for (let k = 0; k < 100; k++) {
        const id = `${String(100000000 + s * 1000 + k).padStart(9, "0")}-s${String(s).padStart(2, "0")}k${String(k).padStart(3, "0")}`;
        strokes.push(makePenStroke(id, 20 + (k % 20) * 30, 20 + Math.floor(k / 20) * 60, 45 + (k % 20) * 30, 40 + Math.floor(k / 20) * 60));
      }
      inkMap.set(s, { version: 1, slide: s, size: { width: 720, height: 450 }, strokes, deleted: [] });
    }

    const res = await writeInkToPdfBytes(bytes, inkMap, inkModule.strokeOutline);
    expect(res.status).toBe("written");
    if (res.status === "written") {
      expect(res.slidesWithInk).toBe(10);
      expect(res.strokeCount).toBe(1000);
      expect(bytesEqual(res.bytes.subarray(0, bytes.byteLength), bytes)).toBe(true);
      await verifyWithPdfLibAndPdfJs(res.bytes, 60, [1, 5, 10]);
    }
  });

  it("matches PDF export ink position and color across all rotations and crop boxes in macOS PDFKit and Poppler", async () => {
    if (process.platform !== "darwin") return;

    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.HelveticaBold);
    const rotations = [0, 90, 180, 270] as const;
    for (const [idx, rot] of rotations.entries()) {
      const page = doc.addPage([700, 500]);
      page.setCropBox(40, 50, 600, 400);
      page.setRotation(degrees(rot));
      page.drawRectangle({ x: 40, y: 50, width: 600, height: 400, color: rgb(0.96, 0.97, 0.99) });
      page.drawRectangle({ x: 120, y: 120, width: 220, height: 110, color: rgb(0.18, 0.38, 0.78) });
      page.drawText(`Slide ${idx + 1} rot=${rot}`, { x: 140, y: 165, size: 18, font, color: rgb(1, 1, 1) });
    }
    const origBytes = await doc.save({ useObjectStreams: false });

    const inkMap = new Map<number, SlideInk>();
    for (const [idx, rot] of rotations.entries()) {
      const disp = getDisplayedSlideSize({ x: 40, y: 50, width: 600, height: 400 }, rot);
      inkMap.set(idx + 1, {
        version: 1,
        slide: idx + 1,
        size: disp,
        strokes: [
          makeHighlighterStroke(`000000001-hl${idx}`, 50, 90, disp.width - 50, 90),
          makePenStroke(`000000002-pen${idx}`, 50, 150, disp.width - 50, 260, "#dc2626"),
        ],
        objects: [
          {
            id: `000000003-img${idx}`,
            type: "image",
            file: "rot.png",
            x: 40,
            y: 300,
            width: 90,
            height: 66,
            rotation: 30,
            opacity: 0.8,
          },
          {
            id: `000000004-txt${idx}`,
            type: "text",
            text: "Rotated note",
            font: "serif",
            size: 14,
            color: "#1d4ed8",
            bold: true,
            italic: true,
            underline: true,
            x: 180,
            y: 300,
            width: 200,
            height: 50,
            rotation: -15,
          },
        ],
        deleted: [],
      });
    }

    const rotPng = Uint8Array.from([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2,
      0, 0, 0, 144, 119, 83, 222, 0, 0, 0, 12, 73, 68, 65, 84, 8, 215, 99, 248, 207, 192, 0, 0,
      3, 1, 1, 0, 24, 221, 141, 176, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ]);
    const exported = await exportDeckWithInk(origBytes, inkMap, inkModule.strokeOutline, {
      readImageBytes: async () => rotPng,
    });
    const incRes = await writeInkToPdfBytes(origBytes, inkMap, inkModule.strokeOutline, {
      readImageBytes: async () => rotPng,
    });
    expect(incRes.status).toBe("written");
    if (incRes.status !== "written") return;

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "slide-ink-pdfkit-"));
    try {
      const expPdf = path.join(tmpDir, "exported.pdf");
      const incPdf = path.join(tmpDir, "incremental.pdf");
      await writeFile(expPdf, exported);
      await writeFile(incPdf, incRes.bytes);

      const swiftCompare = `
import Foundation
import PDFKit
import AppKit

func renderRaw(_ pdfPath: String, _ pageIdx: Int) -> (Int, Int, [UInt8]) {
  let doc = PDFDocument(url: URL(fileURLWithPath: pdfPath))!
  let page = doc.page(at: pageIdx)!
  let bounds = page.bounds(for: .cropBox)
  let rot = page.rotation
  let size = (rot == 90 || rot == 270) ? NSSize(width: bounds.height, height: bounds.width) : bounds.size
  let w = Int(size.width)
  let h = Int(size.height)
  let cs = CGColorSpaceCreateDeviceRGB()
  var buf = [UInt8](repeating: 255, count: w * h * 4)
  let ctx = CGContext(data: &buf, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
  ctx.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
  ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
  page.draw(with: .cropBox, to: ctx)
  return (w, h, buf)
}

var results: [[String: Any]] = []
for i in 0..<4 {
  let (w1, h1, b1) = renderRaw("${expPdf}", i)
  let (w2, h2, b2) = renderRaw("${incPdf}", i)
  var maxDiff = 0
  var diffPixels = 0
  var redPixels = 0
  var yellowPixels = 0
  if w1 == w2 && h1 == h2 {
    for p in stride(from: 0, to: b1.count, by: 4) {
      let dr = abs(Int(b1[p]) - Int(b2[p]))
      let dg = abs(Int(b1[p+1]) - Int(b2[p+1]))
      let db = abs(Int(b1[p+2]) - Int(b2[p+2]))
      let m = max(dr, max(dg, db))
      if m > maxDiff { maxDiff = m }
      if m > 4 { diffPixels += 1 }
      if b2[p] > 180 && b2[p+1] < 80 && b2[p+2] < 80 { redPixels += 1 }
      if b2[p] > 220 && b2[p+1] > 190 && b2[p+2] < 190 { yellowPixels += 1 }
    }
  }
  results.append(["page": i + 1, "sameSize": w1 == w2 && h1 == h2, "maxDiff": maxDiff, "diffPixels": diffPixels, "redPixels": redPixels, "yellowPixels": yellowPixels])
}
let data = try! JSONSerialization.data(withJSONObject: results)
print(String(data: data, encoding: .utf8)!)
`;
      const { stdout } = await execFileAsync("swift", ["-e", swiftCompare], { timeout: 30_000 });
      const parsed = JSON.parse(stdout.trim()) as Array<{
        page: number;
        sameSize: boolean;
        maxDiff: number;
        diffPixels: number;
        redPixels: number;
        yellowPixels: number;
      }>;
      expect(parsed.length).toBe(4);
      for (const row of parsed) {
        expect(row.sameSize, `page ${row.page}`).toBe(true);
        expect(row.diffPixels, `page ${row.page} maxDiff=${row.maxDiff}`).toBe(0);
        expect(row.redPixels, `page ${row.page} red ink visible`).toBeGreaterThan(200);
        expect(row.yellowPixels, `page ${row.page} yellow highlighter visible`).toBeGreaterThan(500);
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("matches exported PDF for pencil texture, see-through opacity and layer/z draw order, and includes layer and z in computeInkHash", async () => {
    const baseStroke: Stroke = {
      id: "000000001-order001",
      tool: "pen",
      color: "#dc2626",
      width: 10,
      pressure: false,
      opacity: 0.45,
      layer: "layer-a",
      z: 1,
      points: [80, 120, 0.5, 0, 320, 120, 0.5, 16],
    };
    const overStroke: Stroke = {
      id: "000000000-earlierid",
      tool: "pen",
      color: "#1d4ed8",
      width: 10,
      pressure: false,
      opacity: 0.5,
      layer: "layer-b",
      z: 2,
      points: [200, 70, 0.5, 0, 200, 170, 0.5, 16],
    };
    const pencilStroke: Stroke = {
      id: "000000002-pencil01",
      tool: "pencil",
      color: "#1c1c1e",
      width: 14,
      pressure: true,
      opacity: 0.72,
      points: [80, 240, 0.65, 0, 340, 250, 0.75, 24],
    };

    const hBase = await computeInkHash(
      new Map([[1, { version: 1, slide: 1, size: { width: 600, height: 400 }, strokes: [baseStroke], deleted: [] }]]),
    );
    const hDiffLayer = await computeInkHash(
      new Map([[1, { version: 1, slide: 1, size: { width: 600, height: 400 }, strokes: [{ ...baseStroke, layer: "layer-z" }], deleted: [] }]]),
    );
    const hDiffZ = await computeInkHash(
      new Map([[1, { version: 1, slide: 1, size: { width: 600, height: 400 }, strokes: [{ ...baseStroke, z: 9 }], deleted: [] }]]),
    );
    expect(hDiffLayer).not.toBe(hBase);
    expect(hDiffZ).not.toBe(hBase);

    if (process.platform !== "darwin") return;

    const doc = await PDFDocument.create();
    const page = doc.addPage([600, 400]);
    page.drawRectangle({ x: 0, y: 0, width: 600, height: 400, color: rgb(0.97, 0.98, 0.99) });
    const origBytes = await doc.save({ useObjectStreams: false });

    const inkMap = new Map<number, SlideInk>([
      [
        1,
        {
          version: 1,
          slide: 1,
          size: { width: 600, height: 400 },
          strokes: [baseStroke, overStroke, pencilStroke],
          deleted: [],
        },
      ],
    ]);

    const exported = await exportDeckWithInk(origBytes, inkMap, inkModule.strokeOutline);
    const incRes = await writeInkToPdfBytes(origBytes, inkMap, inkModule.strokeOutline);
    expect(incRes.status).toBe("written");
    if (incRes.status !== "written") return;

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "slide-ink-pencil-"));
    try {
      const expPdf = path.join(tmpDir, "exported.pdf");
      const incPdf = path.join(tmpDir, "incremental.pdf");
      await writeFile(expPdf, exported);
      await writeFile(incPdf, incRes.bytes);

      const swiftCompare = `
import Foundation
import PDFKit
import AppKit

func renderRaw(_ pdfPath: String) -> (Int, Int, [UInt8]) {
  let doc = PDFDocument(url: URL(fileURLWithPath: pdfPath))!
  let page = doc.page(at: 0)!
  let bounds = page.bounds(for: .cropBox)
  let w = Int(bounds.width)
  let h = Int(bounds.height)
  let cs = CGColorSpaceCreateDeviceRGB()
  var buf = [UInt8](repeating: 255, count: w * h * 4)
  let ctx = CGContext(data: &buf, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
  ctx.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
  ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
  page.draw(with: .cropBox, to: ctx)
  return (w, h, buf)
}

let (w1, h1, b1) = renderRaw("${expPdf}")
let (w2, h2, b2) = renderRaw("${incPdf}")
var maxDiff = 0
var diffPixels = 0
var pencilNonBg = 0
for p in stride(from: 0, to: b1.count, by: 4) {
  let dr = abs(Int(b1[p]) - Int(b2[p]))
  let dg = abs(Int(b1[p+1]) - Int(b2[p+1]))
  let db = abs(Int(b1[p+2]) - Int(b2[p+2]))
  let m = max(dr, max(dg, db))
  if m > maxDiff { maxDiff = m }
  if m > 4 { diffPixels += 1 }
  let idx = p / 4
  let py = idx / w1
  if py > 200 && py < 300 && b2[p] < 210 { pencilNonBg += 1 }
}
let out: [String: Any] = ["sameSize": w1 == w2 && h1 == h2, "maxDiff": maxDiff, "diffPixels": diffPixels, "pencilNonBg": pencilNonBg]
let data = try! JSONSerialization.data(withJSONObject: out)
print(String(data: data, encoding: .utf8)!)
`;
      const { stdout } = await execFileAsync("swift", ["-e", swiftCompare], { timeout: 30_000 });
      const parsed = JSON.parse(stdout.trim()) as {
        sameSize: boolean;
        maxDiff: number;
        diffPixels: number;
        pencilNonBg: number;
      };
      expect(parsed.sameSize).toBe(true);
      expect(parsed.diffPixels, `maxDiff=${parsed.maxDiff}`).toBe(0);
      expect(parsed.pencilNonBg).toBeGreaterThan(500);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps the strokes-only hash identical to the previous format and changes it for objects, layer order, visibility and picture availability", async () => {
    const stroke = makePenStroke("000000001-hash0001", 40, 40, 200, 120);
    const baseInk: SlideInk = {
      version: 1,
      slide: 1,
      size: { width: 720, height: 450 },
      strokes: [stroke],
      deleted: [],
    };
    const oldCanonical = [
      [
        1,
        720,
        450,
        [
          [
            stroke.id,
            stroke.tool,
            stroke.color,
            stroke.width,
            stroke.pressure,
            stroke.opacity ?? null,
            stroke.layer ?? null,
            stroke.z ?? null,
            stroke.points,
          ],
        ],
      ],
    ];
    const oldHash = (await computePdfSha256Hex(
      new TextEncoder().encode(JSON.stringify(oldCanonical)),
    )).slice(0, 32);

    const defaultLayers = createDefaultDeckLayers(0).layers;
    const strokesOnly = new Map([[1, baseInk]]);
    expect(await computeInkHash(strokesOnly)).toBe(oldHash);
    expect(await computeInkHash(strokesOnly, { layers: defaultLayers })).toBe(oldHash);

    const textObject = {
      id: "000000002-text0001",
      type: "text" as const,
      text: "Hello",
      font: "sans" as const,
      size: 18,
      color: "#111827",
      x: 40,
      y: 200,
      width: 200,
      height: 40,
    };
    const withObject = new Map([[1, { ...baseInk, objects: [textObject] }]]);
    const objectHash = await computeInkHash(withObject);
    expect(objectHash).not.toBe(oldHash);

    const moved = new Map([[1, { ...baseInk, objects: [{ ...textObject, x: 41 }] }]]);
    expect(await computeInkHash(moved)).not.toBe(objectHash);

    const layersA: DeckLayer[] = [
      { id: "layer-1", name: "One", order: 0, hidden: false, locked: false, updatedAt: 1 },
      { id: "layer-2", name: "Two", order: 1, hidden: false, locked: false, updatedAt: 1 },
    ];
    const layersSwapped: DeckLayer[] = [
      { id: "layer-1", name: "One", order: 1, hidden: false, locked: false, updatedAt: 2 },
      { id: "layer-2", name: "Two", order: 0, hidden: false, locked: false, updatedAt: 2 },
    ];
    expect(await computeInkHash(withObject, { layers: layersA })).not.toBe(
      await computeInkHash(withObject, { layers: layersSwapped }),
    );
    const layersRenamed: DeckLayer[] = [
      { id: "layer-1", name: "Renamed", order: 0, hidden: false, locked: true, updatedAt: 9 },
      { id: "layer-2", name: "Two", order: 1, hidden: false, locked: false, updatedAt: 9 },
    ];
    expect(await computeInkHash(withObject, { layers: layersRenamed })).toBe(
      await computeInkHash(withObject, { layers: layersA }),
    );
    const layersHidden: DeckLayer[] = [
      { id: "layer-1", name: "One", order: 0, hidden: false, locked: false, updatedAt: 1 },
      { id: "layer-2", name: "Two", order: 1, hidden: true, locked: false, updatedAt: 1 },
    ];
    const onSecondLayer = new Map([
      [1, { ...baseInk, objects: [{ ...textObject, layer: "layer-2" }] }],
    ]);
    expect(await computeInkHash(onSecondLayer, { layers: layersA })).not.toBe(
      await computeInkHash(onSecondLayer, { layers: layersHidden }),
    );

    const imageObject = {
      id: "000000003-img00001",
      type: "image" as const,
      file: "photo.png",
      x: 10,
      y: 10,
      width: 120,
      height: 80,
    };
    const withImage = new Map([[1, { ...baseInk, objects: [imageObject] }]]);
    const missingHash = await computeInkHash(withImage);
    const availableHash = await computeInkHash(withImage, {
      availableImages: new Set(["photo.png"]),
    });
    expect(availableHash).not.toBe(missingHash);
  });

  it("writes object-only slides into the PDF and restores the exact original bytes on removal", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([600, 400]);
    const original = await doc.save({ useObjectStreams: false });
    const inkMap = new Map<number, SlideInk>([
      [
        1,
        {
          version: 1,
          slide: 1,
          size: { width: 600, height: 400 },
          strokes: [],
          objects: [
            {
              id: "000000001-text0001",
              type: "text",
              text: "Only a text box",
              font: "mono",
              size: 16,
              color: "#15803d",
              bold: true,
              x: 50,
              y: 60,
              width: 240,
              height: 40,
            },
            {
              id: "000000002-img00001",
              type: "image",
              file: "missing.png",
              x: 60,
              y: 200,
              width: 120,
              height: 90,
            },
          ],
          deleted: [],
        },
      ],
    ]);

    const written = await writeInkToPdfBytes(original, inkMap, inkModule.strokeOutline, {
      readImageBytes: async () => null,
    });
    expect(written.status).toBe("written");
    if (written.status !== "written") return;
    expect(written.slidesWithInk).toBe(1);
    expect(written.strokeCount).toBe(0);
    expect(bytesEqual(written.bytes.subarray(0, original.byteLength), original)).toBe(true);

    const second = await writeInkToPdfBytes(written.bytes, inkMap, inkModule.strokeOutline, {
      readImageBytes: async () => null,
    });
    expect(second.status).toBe("unchanged");

    await verifyWithPdfLibAndPdfJs(written.bytes, 1, [1]);

    const removed = await removeInkFromPdfBytes(written.bytes);
    expect(removed.status).toBe("removed");
    if (removed.status === "removed") {
      expect(bytesEqual(removed.bytes, original)).toBe(true);
    }
  });

  it("leaves a slide whose only objects sit on a hidden layer without an annotation", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([600, 400]);
    const original = await doc.save({ useObjectStreams: false });
    const layers: DeckLayer[] = [
      { id: "layer-1", name: "One", order: 0, hidden: false, locked: false, updatedAt: 1 },
      { id: "layer-2", name: "Two", order: 1, hidden: true, locked: false, updatedAt: 1 },
    ];
    const inkMap = new Map<number, SlideInk>([
      [
        1,
        {
          version: 1,
          slide: 1,
          size: { width: 600, height: 400 },
          strokes: [],
          objects: [
            {
              id: "000000001-text0001",
              type: "text",
              text: "Hidden",
              font: "sans",
              size: 16,
              color: "#111827",
              layer: "layer-2",
              x: 20,
              y: 20,
              width: 160,
              height: 40,
            },
          ],
          deleted: [],
        },
      ],
    ]);
    expect(await computeInkHash(inkMap, { layers })).toBe("");
    const result = await writeInkToPdfBytes(original, inkMap, inkModule.strokeOutline, {
      layers,
    });
    expect(result.status).toBe("unchanged");
    if (result.status === "unchanged") expect(result.inkHash).toBe("");
  });

  it("embeds one shared picture and real text inside the written annotation appearances", async () => {
    const doc = await PDFDocument.create();
    doc.addPage([600, 400]);
    doc.addPage([600, 400]);
    const original = await doc.save({ useObjectStreams: false });
    const tinyPng = Uint8Array.from([
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2,
      0, 0, 0, 144, 119, 83, 222, 0, 0, 0, 12, 73, 68, 65, 84, 8, 215, 99, 248, 207, 192, 0, 0,
      3, 1, 1, 0, 24, 221, 141, 176, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ]);
    const inkMap = new Map<number, SlideInk>([
      [
        1,
        {
          version: 1,
          slide: 1,
          size: { width: 600, height: 400 },
          strokes: [],
          objects: [
            {
              id: "000000001-text0001",
              type: "text",
              text: "Caption",
              font: "serif",
              size: 16,
              color: "#1d4ed8",
              x: 60,
              y: 60,
              width: 200,
              height: 40,
            },
            {
              id: "000000002-img00001",
              type: "image",
              file: "photo.png",
              x: 80,
              y: 160,
              width: 120,
              height: 90,
              rotation: 20,
              opacity: 0.8,
            },
          ],
          deleted: [],
        },
      ],
      [
        2,
        {
          version: 1,
          slide: 2,
          size: { width: 600, height: 400 },
          strokes: [],
          objects: [
            {
              id: "000000003-img00002",
              type: "image",
              file: "photo.png",
              x: 200,
              y: 120,
              width: 110,
              height: 80,
            },
          ],
          deleted: [],
        },
      ],
    ]);

    const written = await writeInkToPdfBytes(original, inkMap, inkModule.strokeOutline, {
      readImageBytes: async () => tinyPng,
    });
    expect(written.status).toBe("written");
    if (written.status !== "written") return;

    const loaded = await PDFDocument.load(written.bytes);
    let imageStreams = 0;
    for (const [, object] of loaded.context.enumerateIndirectObjects()) {
      if (object instanceof PDFRawStream || object instanceof PDFStream) {
        if (object.dict.lookup(PDFName.of("Subtype")) === PDFName.of("Image")) imageStreams++;
      }
    }
    expect(imageStreams).toBe(1);

    for (let pageIndex = 0; pageIndex < 2; pageIndex++) {
      const annots = loaded.getPage(pageIndex).node.Annots();
      expect(annots?.size()).toBe(1);
      const annot = loaded.context.lookup(annots!.get(0));
      expect(annot).toBeInstanceOf(PDFDict);
      const ap = (annot as PDFDict).lookup(PDFName.of("AP"));
      expect(ap).toBeInstanceOf(PDFDict);
      const formRef = (ap as PDFDict).get(PDFName.of("N"));
      const form = loaded.context.lookup(formRef);
      expect(form).toBeInstanceOf(PDFStream);
      const resources = (form as PDFStream).dict.lookup(PDFName.of("Resources"));
      expect(resources).toBeInstanceOf(PDFDict);
      const xObjects = (resources as PDFDict).lookup(PDFName.of("XObject"));
      expect(xObjects).toBeInstanceOf(PDFDict);
      for (const [, ref] of (xObjects as PDFDict).entries()) {
        const image = loaded.context.lookup(ref);
        expect(image).toBeInstanceOf(PDFStream);
        expect((image as PDFStream).dict.lookup(PDFName.of("Subtype"))).toBe(
          PDFName.of("Image"),
        );
      }
    }

    const removed = await removeInkFromPdfBytes(written.bytes);
    expect(removed.status).toBe("removed");
    if (removed.status === "removed") {
      expect(bytesEqual(removed.bytes, original)).toBe(true);
    }
  });
});