import { createHash } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import type { SlideInk } from "../../src/contracts";
import { DECK_RECORD_PREFIX, readDeckRecord, writeDeckRecord } from "../../src/deck/deckRecord";
import { exportDeckWithInk } from "../../src/deck/exportPdf";
import { computeDeckId } from "../../src/deck/id";
import {
  DEFAULT_NEW_DECK_NAME,
  NEW_DECK_PAGE_HEIGHT,
  NEW_DECK_PAGE_WIDTH,
  createNewDeckPdf,
  rewriteDeckRecordId,
  sanitizeDeckName,
} from "../../src/deck/newDeck";
import { InkStorage } from "../../src/deck/storage";
import { PAGE_STYLES } from "../../src/deck/types";
import { inkModule } from "../../src/view/inkModule";
import { makeInkByIds, makePdf, withPdfJs } from "../helpers/builders";
import { MemoryStorageAdapter } from "../helpers/memoryAdapter";

const sha256Prefix16 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex").slice(0, 16);

const makeInk = (slide: number, ids: string[]): SlideInk =>
  makeInkByIds(slide, ids, { size: { width: NEW_DECK_PAGE_WIDTH, height: NEW_DECK_PAGE_HEIGHT } });

describe("newDeck PDF creation and %SlideInk trailer record", () => {
  it("creates 960x540 blank, lined and grid PDFs with trailing %SlideInk record", async () => {
    const seenIds = new Set<string>();
    const opCounts: Record<string, number> = {};

    for (const style of PAGE_STYLES) {
      const created = await createNewDeckPdf(style);
      expect(created.deckId).toMatch(/^[0-9a-f]{16}$/);
      expect(created.style).toBe(style);
      seenIds.add(created.deckId);

      const tail = Buffer.from(created.bytes).toString("latin1").trimEnd();
      expect(tail.endsWith(`%%EOF\n%SlideInk {"id":"${created.deckId}","style":"${style}"}`)).toBe(true);
      expect(readDeckRecord(created.bytes)).toEqual({ id: created.deckId, style });
      expect(await computeDeckId(created.bytes)).toBe(created.deckId);

      const loaded = await PDFDocument.load(created.bytes);
      expect(loaded.getPageCount()).toBe(1);
      expect(loaded.getPage(0).getSize()).toEqual({ width: NEW_DECK_PAGE_WIDTH, height: NEW_DECK_PAGE_HEIGHT });

      opCounts[style] = await withPdfJs(created.bytes, async (pdfDoc) => {
        const page = await pdfDoc.getPage(1);
        const len = (await page.getOperatorList()).fnArray.length;
        page.cleanup();
        return len;
      });
    }

    expect(seenIds.size).toBe(3);
    expect(opCounts.lined!).toBeGreaterThan(opCounts.blank!);
    expect(opCounts.grid!).toBeGreaterThan(opCounts.lined!);
  });

  it("supports optional ADR 0009 fields and trailing data appended by another app", async () => {
    const rec = { id: "0123456789abcdef", original: 4096, ink: "deadbeef1234", extraFlag: true };
    const withExtra = writeDeckRecord(await makePdf([{ width: 960, height: 540 }]), rec);
    expect(readDeckRecord(withExtra)).toEqual(rec);
    expect(await computeDeckId(withExtra)).toBe(rec.id);

    const appended = Buffer.concat([
      Buffer.from(withExtra),
      Buffer.from("%other-app-trailer\n0 0 obj\nendobj\n%%EOF\n", "latin1"),
    ]);
    expect(readDeckRecord(appended)).toEqual(rec);
  });

  it("keeps SHA-256 hash unchanged for ordinary PDFs", async () => {
    const bytes = await makePdf([{ width: 720, height: 540 }]);
    expect(readDeckRecord(bytes)).toBeNull();
    expect(await computeDeckId(bytes)).toBe(sha256Prefix16(bytes));
  });

  it("ignores stray markers in page text or lines not immediately after %%EOF", async () => {
    const bytes = await makePdf([{ width: 960, height: 540, text: '%SlideInk {"id":"0123456789abcdef","style":"lined"}' }]);
    const notRightAfterEof = Buffer.concat([
      Buffer.from(bytes),
      Buffer.from('\n%another comment\n%SlideInk {"id":"0123456789abcdef","style":"lined"}\n', "latin1"),
    ]);
    for (const candidate of [bytes, notRightAfterEof]) {
      expect(readDeckRecord(candidate)).toBeNull();
      expect(await computeDeckId(candidate)).toBe(sha256Prefix16(candidate));
    }
  });

  it("falls back to hash when the %SlideInk JSON or fields are malformed", async () => {
    const base = Buffer.from(await makePdf([{ width: 960, height: 540 }]));
    for (const payload of [
      "{not-json}",
      "[]",
      '{"id":"0123456789abcde","style":"blank"}',
      '{"id":"0123456789abcdef0","style":"blank"}',
      '{"id":"0123456789ABCDEF","style":"blank"}',
      '{"id":"zzzzzzzzzzzzzzzz","style":"lined"}',
      '{"id":"0123456789abcdef","style":"dotted"}',
      '{"id":"0123456789abcdef","original":-5}',
      '{"id":"0123456789abcdef","original":1.5}',
      '{"id":"0123456789abcdef","ink":""}',
    ]) {
      const candidate = Buffer.concat([base, Buffer.from(`\n${DECK_RECORD_PREFIX}${payload}\n`, "latin1")]);
      expect(readDeckRecord(candidate)).toBeNull();
      expect(await computeDeckId(candidate)).toBe(sha256Prefix16(candidate));
    }
  });

  it("scans a 50 MB PDF quickly by reading only the tail bytes", async () => {
    const base = await createNewDeckPdf("lined", { deckId: "abcdef0123456789" });
    const padSize = 50 * 1024 * 1024;
    const bigPdf = new Uint8Array(padSize + base.bytes.byteLength);
    bigPdf.fill(0x20, 0, padSize);
    bigPdf.set(base.bytes, padSize);

    const t0 = performance.now();
    expect(readDeckRecord(bigPdf)).toEqual({ id: "abcdef0123456789", style: "lined" });
    expect(performance.now() - t0).toBeLessThan(50);

    const t1 = performance.now();
    expect(await computeDeckId(bigPdf)).toBe("abcdef0123456789");
    expect(performance.now() - t1).toBeLessThan(50);
  });

  it("drops the %SlideInk record automatically on PDF export so ink is not shown twice", async () => {
    const created = await createNewDeckPdf("lined");
    const inkMap = new Map<number, SlideInk>([
      [1, makeInk(1, ["000000001-stroke0001"])],
      [4, makeInk(4, ["000000002-future0004"])],
    ]);
    const exported = await exportDeckWithInk(created.bytes, inkMap, inkModule.strokeOutline);
    expect(readDeckRecord(exported)).toBeNull();
    const exportedId = await computeDeckId(exported);
    expect(exportedId).not.toBe(created.deckId);
    expect(exportedId).toBe(sha256Prefix16(exported));
    expect(Buffer.from(exported).toString("latin1").includes("%SlideInk")).toBe(false);
  });

  it("remembers Share ink across alternating opens, prompts for new copies, and never prompts on rename", async () => {
    const adapter = new MemoryStorageAdapter();
    const storage = new InkStorage({ adapter, now: () => 1700000000000 });
    const created = await createNewDeckPdf("blank");

    adapter.seedBinary("Folder/Notes.pdf", created.bytes);
    expect((await storage.resolveDeck("Folder/Notes.pdf", created.bytes)).matchedBy).toBe("new");
    await storage.saveSlideInk(created.deckId, "Folder/Notes.pdf", makeInk(1, ["s-slide-1"]));
    await storage.saveSlideInk(created.deckId, "Folder/Notes.pdf", makeInk(3, ["s-slide-3-beyond"]));

    adapter.seedBinary("Folder/Notes copy.pdf", created.bytes);
    expect(await storage.resolveDeck("Folder/Notes copy.pdf", created.bytes)).toEqual({
      deckId: created.deckId,
      matchedBy: "duplicate",
      duplicateOfPath: "Folder/Notes.pdf",
    });
    expect((await storage.resolveDeck("Folder/Notes copy.pdf", created.bytes)).matchedBy).toBe("duplicate");

    await storage.recordSharedDeckPath(created.deckId, "Folder/Notes copy.pdf");
    for (const p of ["Folder/Notes.pdf", "Folder/Notes copy.pdf", "Folder/Notes.pdf", "Folder/Notes copy.pdf"]) {
      expect((await storage.resolveDeck(p, created.bytes)).matchedBy).toBe("hash");
    }

    adapter.seedBinary("Folder/Notes copy 2.pdf", created.bytes);
    expect((await storage.resolveDeck("Folder/Notes copy 2.pdf", created.bytes)).matchedBy).toBe("duplicate");

    const rewritten = rewriteDeckRecordId(created.bytes);
    expect(rewritten.deckId).not.toBe(created.deckId);
    expect(rewritten.style).toBe("blank");
    expect(readDeckRecord(rewritten.bytes)).toEqual({ id: rewritten.deckId, style: "blank" });
    expect(await storage.carryInkOver(created.deckId, rewritten.deckId, "Folder/Notes copy 2.pdf")).toBe(2);
    adapter.seedBinary("Folder/Notes copy 2.pdf", rewritten.bytes);
    expect(
      (await storage.loadSlideInk(rewritten.deckId, 3, { width: 960, height: 540 })).strokes.map((s) => s.id),
    ).toEqual(["s-slide-3-beyond"]);

    adapter.removeBinary("Folder/Notes copy.pdf");
    adapter.seedBinary("Archive/Shared Renamed.pdf", created.bytes);
    expect(await storage.resolveDeck("Archive/Shared Renamed.pdf", created.bytes)).toMatchObject({
      matchedBy: "hash",
      deckId: created.deckId,
    });

    adapter.removeBinary("Folder/Notes.pdf");
    adapter.removeBinary("Archive/Shared Renamed.pdf");
    adapter.seedBinary("Archive/Moved Only Copy.pdf", created.bytes);
    expect(await storage.resolveDeck("Archive/Moved Only Copy.pdf", created.bytes)).toMatchObject({
      matchedBy: "hash",
      deckId: created.deckId,
    });
  });

  it.each([
    ["", DEFAULT_NEW_DECK_NAME],
    ["   ", DEFAULT_NEW_DECK_NAME],
    ["///:::???", DEFAULT_NEW_DECK_NAME],
    ["Lecture 1.pdf", "Lecture 1"],
    ["Week 2: Notes / Draft? #1", "Week 2 Notes Draft 1"],
    ["..Leading and trailing..", "Leading and trailing"],
    ["CON", "CON deck"],
    ["[Draft]^1\u0000Notes\u001f.pdf", "Draft 1 Notes"],
    ["\u0000\u0007\u001f", DEFAULT_NEW_DECK_NAME],
    ["Slide\u0001/\u0002Deck[2]", "Slide Deck 2"],
  ])("sanitizes deck name %j -> %j", (input, expected) => {
    expect(sanitizeDeckName(input)).toBe(expected);
  });
});
