import { describe, expect, it } from "vitest";
import type { SlideInk } from "../../src/contracts";
import { serializeSlideInk } from "../../src/deck/merge";
import { toArrayBuffer } from "../../src/deck/newDeck";
import {
  createEmptyDeckPages,
  insertPage,
  orderPageKeys,
  parseDeckPages,
  serializeDeckPages,
  type DeckPagesFile,
} from "../../src/deck/pages";
import { buildDeckPdf } from "../../src/deck/pdfPages";
import { InkStorage, type CorruptFileNotice } from "../../src/deck/storage";
import { makeInkByIds, makePdf } from "../helpers/builders";
import { MemoryStorageAdapter } from "../helpers/memoryAdapter";

const SIZE = { width: 800, height: 600 };
const makeInk = (slide: number, strokeIds: string[], deleted: string[] = []): SlideInk =>
  makeInkByIds(slide, strokeIds, { size: SIZE, deleted });

const sortedNums = (xs: number[]) => [...xs].sort((a, b) => a - b);
const pageKeys = (file: DeckPagesFile) => sortedNums(file.pages.map((p) => p.key));

function makeStorage(nowMs = 1700000000000) {
  const adapter = new MemoryStorageAdapter();
  const notices: CorruptFileNotice[] = [];
  const storage = new InkStorage({ adapter, now: () => nowMs, onCorruptBackup: (n) => notices.push(n) });
  return { adapter, storage, notices };
}

const addPage = (
  position: number,
  style: "blank" | "lined" | "grid",
  nowMs: number,
  file = createEmptyDeckPages(),
) => insertPage(file, orderPageKeys(2, file, () => false), { position, width: 720, height: 450, style, nowMs });

describe("InkStorage", () => {
  it("merges disk changes before saving so concurrent edits are never lost", async () => {
    const { adapter, storage } = makeStorage();
    const deckId = "0123456789abcdef";

    await adapter.write(
      `Slide Ink/${deckId}/slide-0001.json`,
      serializeSlideInk(makeInk(1, ["remote-1", "shared-deleted"], ["local-deleted"])),
    );
    const saved = await storage.saveSlideInk(
      deckId,
      "Lecture.pdf",
      makeInk(1, ["local-1", "local-deleted"], ["shared-deleted"]),
    );
    expect(saved.strokes.map((s) => s.id).sort()).toEqual(["local-1", "remote-1"]);
    expect(saved.deleted).toEqual(["local-deleted", "shared-deleted"]);

    const onDisk = JSON.parse(await adapter.read(`Slide Ink/${deckId}/slide-0001.json`)) as SlideInk;
    expect(onDisk.strokes.map((s) => s.id).sort()).toEqual(["local-1", "remote-1"]);
  });

  it("merges iCloud conflict copies and removes them once canonical file is updated", async () => {
    const { adapter, storage } = makeStorage();
    const deckId = "abcdef0123456789";

    await adapter.write(`Slide Ink/${deckId}/slide-0001.json`, serializeSlideInk(makeInk(1, ["ipad-1"])));
    await adapter.write(`Slide Ink/${deckId}/slide-0001 2.json`, serializeSlideInk(makeInk(1, ["mac-1"])));
    await adapter.write(`Slide Ink/${deckId}/slide-0001 3.json`, serializeSlideInk(makeInk(1, ["mac-2"], ["ipad-1"])));

    const loaded = await storage.loadSlideInk(deckId, 1, SIZE);
    expect(loaded.strokes.map((s) => s.id).sort()).toEqual(["mac-1", "mac-2"]);
    expect(loaded.deleted).toEqual(["ipad-1"]);
    expect(await adapter.exists(`Slide Ink/${deckId}/slide-0001 2.json`)).toBe(false);
    expect(await adapter.exists(`Slide Ink/${deckId}/slide-0001 3.json`)).toBe(false);
  });

  it("copies unparseable ink files aside before writing and never silently overwrites", async () => {
    const { adapter, storage, notices } = makeStorage(1700000001234);
    const deckId = "fedcba9876543210";
    const corruptRaw = "{corrupted truncated json";
    await adapter.write(`Slide Ink/${deckId}/slide-0002.json`, corruptRaw);

    const saved = await storage.saveSlideInk(deckId, "Slides.pdf", makeInk(2, ["fresh-1"]));
    expect(saved.strokes.map((s) => s.id)).toEqual(["fresh-1"]);
    expect(notices).toHaveLength(1);
    const backupPath = notices[0]!.backupPath;
    expect(backupPath).toBe(`Slide Ink/${deckId}/slide-0002.corrupt-1700000001234.json`);
    expect(await adapter.read(backupPath)).toBe(corruptRaw);
  });

  it("aborts save without touching original corrupt file if backup fails", async () => {
    const { adapter, storage } = makeStorage(1700000009999);
    const deckId = "1111222233334444";
    await adapter.write(`Slide Ink/${deckId}/slide-0001.json`, "NOT_JSON_AT_ALL");
    adapter.failWritePrefix = ".corrupt-";

    await expect(storage.saveSlideInk(deckId, "Slides.pdf", makeInk(1, ["s1"]))).rejects.toThrow(
      "Simulated write failure",
    );
    expect(await adapter.read(`Slide Ink/${deckId}/slide-0001.json`)).toBe("NOT_JSON_AT_ALL");
  });

  it("matches renamed decks by hash and detects changed PDF bytes by deck.json path", async () => {
    const { storage } = makeStorage();
    const v1 = new TextEncoder().encode("%PDF-1.7 version 1");
    const v2 = new TextEncoder().encode("%PDF-1.7 version 2");

    const first = await storage.resolveDeck("Week1.pdf", v1);
    expect(first.matchedBy).toBe("new");
    await storage.saveSlideInk(first.deckId, "Week1.pdf", makeInk(1, ["note-1"]));

    expect(await storage.resolveDeck("Archive/Week1-renamed.pdf", v1)).toMatchObject({
      matchedBy: "hash",
      deckId: first.deckId,
    });

    const updated = await storage.resolveDeck("Archive/Week1-renamed.pdf", v2);
    expect(updated).toMatchObject({ matchedBy: "path", previousDeckId: first.deckId });
    expect(updated.deckId).not.toBe(first.deckId);

    expect(await storage.carryInkOver(first.deckId, updated.deckId, "Archive/Week1-renamed.pdf")).toBe(1);
    expect((await storage.loadSlideInk(updated.deckId, 1, SIZE)).strokes.map((s) => s.id)).toEqual(["note-1"]);
  });

  it("merges pages.json conflict copies on open, on external change, and before save using real files", async () => {
    const { adapter, storage } = makeStorage();
    const deckId = "aaaa1111bbbb2222";
    const [a, b] = [addPage(2, "lined", 1000), addPage(3, "grid", 2000)];
    await adapter.write(`Slide Ink/${deckId}/pages.json`, serializeDeckPages(a.file));
    await adapter.write(`Slide Ink/${deckId}/pages 2.json`, serializeDeckPages(b.file));

    const opened = await storage.loadDeckPages(deckId);
    expect(pageKeys(opened)).toEqual(sortedNums([a.key, b.key]));
    expect(await adapter.exists(`Slide Ink/${deckId}/pages 2.json`)).toBe(false);

    const c = addPage(1, "blank", 3000);
    await adapter.write(`Slide Ink/${deckId}/pages (conflict).json`, serializeDeckPages(c.file));
    const ext = await storage.mergeExternalDeckPages(deckId, opened);
    expect(ext.changedInMemory).toBe(true);
    expect(pageKeys(ext.merged)).toEqual(sortedNums([a.key, b.key, c.key]));
    expect(await adapter.exists(`Slide Ink/${deckId}/pages (conflict).json`)).toBe(false);

    const [d, e] = [addPage(2, "lined", 4000), addPage(2, "grid", 5000, ext.merged)];
    await adapter.write(`Slide Ink/${deckId}/pages.sync-conflict-20261225.json`, serializeDeckPages(d.file));
    const saved = await storage.saveDeckPages(deckId, "Deck.pdf", e.file);
    expect(pageKeys(saved)).toEqual(sortedNums([a.key, b.key, c.key, d.key, e.key]));
    expect(await adapter.exists(`Slide Ink/${deckId}/pages.sync-conflict-20261225.json`)).toBe(false);
    expect(await storage.getNewestInkMtimeMs(deckId)).toBe(adapter.mtimes.get(storage.pagesFilePath(deckId)));
  });

  it("writes pages.json with serializeDeckPages keeping unreadable entries, and backs up and rebuilds corrupt pages.json from conflicts and PDF", async () => {
    const { adapter, storage, notices } = makeStorage(1700000055555);
    const deckId = "cccc3333dddd4444";

    const s1 = addPage(2, "lined", 1000);
    const futureEntry = { key: "future-v2", after: 1, mode: "duplicate" };
    await storage.saveDeckPages(deckId, "Deck.pdf", { ...s1.file, basePages: 2, unreadable: [futureEntry] });
    const rawSaved = JSON.parse(await adapter.read(storage.pagesFilePath(deckId))) as {
      pages: unknown[];
      unreadable?: unknown;
    };
    expect(rawSaved.unreadable).toBeUndefined();
    expect(rawSaved.pages).toContainEqual(futureEntry);
    expect(parseDeckPages(rawSaved)?.unreadable).toEqual([futureEntry]);

    const built = await buildDeckPdf(await makePdf(2), s1.file, () => false);
    if (built.status !== "ok") throw new Error("blocked");
    await adapter.writeBinary("Deck.pdf", toArrayBuffer(built.bytes));
    await storage.writeDeckMeta(deckId, "Deck.pdf");

    const s2 = addPage(1, "grid", 2000);
    const corruptRaw = "{truncated corrupt pages json";
    await adapter.write(storage.pagesFilePath(deckId), corruptRaw);
    await adapter.write(`Slide Ink/${deckId}/pages 2.json`, serializeDeckPages(s2.file));

    expect(pageKeys(await storage.loadDeckPages(deckId))).toEqual(sortedNums([s1.key, s2.key]));
    expect(notices).toHaveLength(1);
    expect(await adapter.read(notices[0]!.backupPath)).toBe(corruptRaw);
    expect(await adapter.exists(`Slide Ink/${deckId}/pages 2.json`)).toBe(false);

    const deckNoPdf = "eeee5555ffff6666";
    await adapter.write(storage.pagesFilePath(deckNoPdf), "NOT_JSON");
    expect((await storage.loadDeckPages(deckNoPdf)).pages).toEqual([]);
    expect(await adapter.read(storage.pagesFilePath(deckNoPdf))).toBe("NOT_JSON");
    await storage.saveDeckPages(deckNoPdf, "NoPdf.pdf", createEmptyDeckPages());
    expect(await adapter.read(storage.pagesFilePath(deckNoPdf))).toBe("NOT_JSON");
  });

  it("carries over pages.json normally, remaps ink by position when another app bakes slides in, and handles 0.1.3 folders without pages.json", async () => {
    const { storage } = makeStorage();
    const oldDeck = "1111aaaa2222bbbb";
    const ins = addPage(2, "lined", 1000, { ...createEmptyDeckPages(), basePages: 2 });
    await storage.saveDeckPages(oldDeck, "Deck.pdf", ins.file);
    await storage.saveSlideInk(oldDeck, "Deck.pdf", makeInk(1, ["s-orig-1"]));
    await storage.saveSlideInk(oldDeck, "Deck.pdf", makeInk(ins.key, ["s-inserted"]));
    await storage.saveSlideInk(oldDeck, "Deck.pdf", makeInk(2, ["s-orig-2"]));
    expect(await storage.countInsertedSlides(oldDeck)).toBe(1);

    const firstStroke = async (deckId: string, slide: number) =>
      (await storage.loadSlideInk(deckId, slide, SIZE)).strokes[0]?.id;

    const reconvertedDeck = "3333cccc4444dddd";
    expect(
      await storage.carryInkOver(oldDeck, reconvertedDeck, "Deck.pdf", undefined, { newOriginalPageCount: 4 }),
    ).toBe(3);
    const carriedPages = await storage.loadDeckPages(reconvertedDeck);
    expect(carriedPages.pages.map((p) => p.key)).toEqual([ins.key]);
    expect(carriedPages.basePages).toBe(4);
    expect(await firstStroke(reconvertedDeck, ins.key)).toBe("s-inserted");

    const bakedDeck = "5555eeee6666ffff";
    expect(
      await storage.carryInkOver(oldDeck, bakedDeck, "Deck.pdf", undefined, {
        newOriginalPageCount: 3,
        slidesAreBakedIn: true,
      }),
    ).toBe(3);
    expect((await storage.loadDeckPages(bakedDeck)).pages).toEqual([]);
    expect([
      await firstStroke(bakedDeck, 1),
      await firstStroke(bakedDeck, 2),
      await firstStroke(bakedDeck, 3),
    ]).toEqual(["s-orig-1", "s-inserted", "s-orig-2"]);

    const reconverted = "5555eeee6666aaaa";
    await storage.carryInkOver(oldDeck, reconverted, "Deck.pdf", undefined, { newOriginalPageCount: 3 });
    expect((await storage.loadDeckPages(reconverted)).pages).toHaveLength(1);
    expect((await storage.loadDeckPages(reconverted)).basePages).toBe(3);
    expect(await firstStroke(reconverted, 2)).toBe("s-orig-2");

    const legacy013Deck = "7777013077770130";
    await storage.saveSlideInk(legacy013Deck, "Old.pdf", makeInk(1, ["legacy-1"]));
    expect(await storage.countInsertedSlides(legacy013Deck)).toBe(0);
    expect((await storage.loadDeckPages(legacy013Deck)).pages).toEqual([]);
    const carriedFrom013 = "8888013088880130";
    await storage.carryInkOver(legacy013Deck, carriedFrom013, "Old.pdf", undefined, { newOriginalPageCount: 2 });
    expect(await firstStroke(carriedFrom013, 1)).toBe("legacy-1");
  });

  it("keeps unlisted inserted-key ink untouched, reveals it when pages.json arrives, and restores unlisted ink for 0.1.4 copies or missing entries", async () => {
    const { adapter, storage } = makeStorage();
    const deckId = "9999aaaa0000bbbb";
    const insertedKey = 1_234_567_890;

    await storage.saveSlideInk(deckId, "Deck.pdf", makeInk(1, ["orig-1"]));
    await storage.saveSlideInk(deckId, "Deck.pdf", makeInk(insertedKey, ["unlisted-stroke"]));
    await storage.saveSlideInk(deckId, "Deck.pdf", makeInk(1_234_567_899, [], ["deleted-only"]));

    const initialPages = await storage.loadDeckPages(deckId);
    expect(initialPages.pages).toEqual([]);
    expect(await storage.findUnlistedInkKeys(deckId, initialPages)).toEqual([{ key: insertedKey, size: SIZE }]);
    expect(await adapter.exists(storage.slideFilePath(deckId, insertedKey))).toBe(true);

    const arrivedPages: DeckPagesFile = {
      version: 1,
      basePages: 2,
      pages: [{ key: insertedKey, after: 1, style: "lined", ...SIZE, insertedAt: 1000, updatedAt: 1000 }],
    };
    await adapter.write(storage.pagesFilePath(deckId), serializeDeckPages(arrivedPages));
    const afterArrival = await storage.loadDeckPages(deckId);
    expect(await storage.findUnlistedInkKeys(deckId, afterArrival)).toEqual([]);
    expect(orderPageKeys(2, afterArrival, () => false)).toEqual([1, insertedKey, 2]);
    expect((await storage.loadSlideInk(deckId, insertedKey, SIZE)).strokes[0]?.id).toBe("unlisted-stroke");

    const copyDeck = "1010copy2020copy";
    const [orphanKeyA, orphanKeyB] = [2_000_000_111, 2_000_000_222];
    await storage.saveSlideInk(copyDeck, "Copy.pdf", makeInk(orphanKeyA, ["copy-a"]));
    await storage.saveSlideInk(copyDeck, "Copy.pdf", makeInk(orphanKeyB, ["copy-b"]));

    const unlistedCopy = await storage.findUnlistedInkKeys(copyDeck, await storage.loadDeckPages(copyDeck));
    expect(unlistedCopy.map((e) => e.key)).toEqual([orphanKeyA, orphanKeyB]);

    const restored = await storage.restoreUnlistedPages(copyDeck, "Copy.pdf", 2, unlistedCopy, {
      style: "blank",
      nowMs: 5000,
    });
    expect(orderPageKeys(2, restored, () => false)).toEqual([1, 2, orphanKeyA, orphanKeyB]);
    expect(await storage.findUnlistedInkKeys(copyDeck, restored)).toEqual([]);
    expect((await storage.loadSlideInk(copyDeck, orphanKeyA, { width: 1, height: 1 })).strokes[0]?.id).toBe("copy-a");
    expect((await storage.loadSlideInk(copyDeck, orphanKeyB, { width: 1, height: 1 })).strokes[0]?.id).toBe("copy-b");
  });

  it("loads many slides in parallel with bounded concurrency, preserves order, propagates errors, and skips no-op rewrites", async () => {
    const { adapter, storage } = makeStorage();
    const deckId = "1234567890fedcba";
    for (let s = 1; s <= 24; s++) {
      await adapter.write(
        `Slide Ink/${deckId}/slide-${String(s).padStart(4, "0")}.json`,
        serializeSlideInk(makeInk(s, [`s-${s}`])),
      );
    }
    await adapter.write(`Slide Ink/${deckId}/slide-0005 2.json`, serializeSlideInk(makeInk(5, ["s-5"])));

    let [inFlight, maxInFlight] = [0, 0];
    adapter.onReadHook = async () => {
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await new Promise((r) => setTimeout(r, 2));
      inFlight--;
    };
    const writesBefore = adapter.writeCount;
    const loaded = await storage.loadAllSlideInk(deckId);
    expect(Array.from(loaded.keys())).toEqual(Array.from({ length: 24 }, (_, i) => i + 1));
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(8);
    expect(adapter.writeCount).toBe(writesBefore);
    expect(await adapter.exists(`Slide Ink/${deckId}/slide-0005 2.json`)).toBe(false);

    adapter.onReadHook = async (path) => {
      if (path.endsWith("slide-0012.json")) throw new Error("Simulated read error");
    };
    await expect(new InkStorage({ adapter, now: () => 1700000000000 }).loadAllSlideInk(deckId)).rejects.toThrow(
      "Simulated read error",
    );
  });
});
