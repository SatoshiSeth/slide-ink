import { beforeAll, describe, expect, it, vi } from "vitest";
import type { SlideInk } from "../../src/contracts";
import { readDeckRecord } from "../../src/deck/deckRecord";
import { computePdfSha256Hex } from "../../src/deck/id";
import { createNewDeckPdf } from "../../src/deck/newDeck";
import { isInsertedPageKey } from "../../src/deck/pages";
import { makeInkByIds, makePdf } from "../helpers/builders";
import { createDeckViewHarness, makeSlot } from "../helpers/deckViewHarness";
import { createMockTFile, ensureGlobalWindow } from "../helpers/obsidianMock";

beforeAll(ensureGlobalWindow);

vi.mock("obsidian", async () =>
  (await import("../helpers/obsidianMock")).createObsidianMock({ pdfJs: "pdf-lib" }),
);

import { TFile } from "obsidian";

const createHarness = (
  initialPdfBytes: Uint8Array,
  path = "Sketch.pdf",
  options?: { failModifyBinary?: boolean },
) =>
  createDeckViewHarness({
    TFileCtor: TFile,
    initialPdfBytes,
    path,
    failModifyBinary: options?.failModifyBinary,
  });

function seedSingleSlot(v: Record<string, unknown>, size: { width: number; height: number }, extra: Record<string, unknown>) {
  const slot1 = makeSlot(1, 1, size);
  Object.assign(v, {
    basePageCount: 1,
    slots: [slot1],
    applySlotLayout: () => {},
    syncVisibleSlides: () => {},
    scheduleBookmarkSave: () => {},
    ...extra,
  });
  (v.slotByKey as Map<number, unknown>).set(1, slot1);
  return slot1;
}

describe("DeckView addPage, duplicate handling and reloadOpenPdfIfChanged", () => {
  it("reloads when embedded-id PDF bytes change on disk, while ignoring own writes", async () => {
    const created = await createNewDeckPdf("lined");
    const { adapter, file, view, v } = createHarness(created.bytes);
    let reloadCalls = 0;
    Object.assign(v, {
      deckFile: file,
      deckId: created.deckId,
      embeddedPageStyle: "lined",
      loadedPdfHash: await computePdfSha256Hex(created.bytes),
      zoom: 1.75,
      currentSlide: 1,
      teardownCurrentDeck: async () => void reloadCalls++,
      loadPdfDeck: async () => {},
    });

    await (v.reloadOpenPdfIfChanged as () => Promise<void>).call(view);
    expect(reloadCalls).toBe(0);

    const synced = await createNewDeckPdf("lined", { deckId: created.deckId, pageCount: 2 });
    expect(readDeckRecord(synced.bytes)?.id).toBe(created.deckId);
    adapter.clock += 20;
    adapter.seedBinary(file.path, synced.bytes, adapter.clock);
    file.stat = { ctime: 1000, mtime: adapter.clock, size: synced.bytes.byteLength };

    await (v.reloadOpenPdfIfChanged as () => Promise<void>).call(view);
    expect(reloadCalls).toBe(1);
    expect(v.pendingBookmark).toEqual({ slide: 1, pageKey: 1, scrollRatio: 0, zoom: 1.75 });
  });

  it("waits for active stroke, flushes saves, queues rapid addPage taps, and keeps zoom and undo", async () => {
    const created = await createNewDeckPdf("grid");
    const { storage, saveCoordinator, file, view, v } = createHarness(created.bytes);
    seedSingleSlot(v, { width: 960, height: 540 }, {
      deckFile: file,
      deckId: created.deckId,
      embeddedPageStyle: "grid",
      loadedPdfHash: await computePdfSha256Hex(created.bytes),
      zoom: 2.0,
    });

    const slide1Ink = makeInkByIds(1, ["000000001-local0001"], { size: { width: 960, height: 540 } });
    const slide3Beyond = makeInkByIds(3, ["000000002-beyond003"], { size: { width: 960, height: 540 } });
    const slideInks = v.slideInks as Map<number, SlideInk>;
    slideInks.set(1, slide1Ink);
    slideInks.set(3, slide3Beyond);
    saveCoordinator.markDirty(created.deckId, file.path, slide1Ink);

    const undoStack = v.undoStack as { push: (e: unknown) => void; canUndo: () => boolean };
    undoStack.push({ slide: 1, added: slide1Ink.strokes, removed: [] });

    let externalReloadTriggered = 0;
    const origReload = (v.reloadOpenPdfIfChanged as () => Promise<void>).bind(view);
    v.reloadOpenPdfIfChanged = async () => {
      externalReloadTriggered++;
      return origReload();
    };

    (v.handleSurfaceActiveChange as (active: boolean) => void).call(view, true);
    const pending = [view.addPage(), view.addPage(), view.addPage()];
    await new Promise((r) => setTimeout(r, 20));
    expect(saveCoordinator.hasPending(created.deckId)).toBe(true);

    (v.handleSurfaceActiveChange as (active: boolean) => void).call(view, false);
    expect(await Promise.all(pending)).toEqual([2, 3, 4]);
    expect(saveCoordinator.hasPending(created.deckId)).toBe(false);
    expect(
      (await storage.loadSlideInk(created.deckId, 1, { width: 960, height: 540 })).strokes.map((s) => s.id),
    ).toEqual(["000000001-local0001"]);
    expect(slideInks.get(3)?.strokes.map((s) => s.id)).toEqual(["000000002-beyond003"]);
    expect([v.zoom, undoStack.canUndo(), externalReloadTriggered, v.hadLocalPagesChange]).toEqual([2.0, true, 0, true]);

    const savedPages = await storage.loadDeckPages(created.deckId);
    expect(savedPages.pages).toHaveLength(3);
    expect(savedPages.basePages).toBe(1);
    expect(savedPages.pages.every((p) => p.style === "grid" && isInsertedPageKey(p.key))).toBe(true);
  });

  it("falls back to a full reload when applyRebuiltDeckPdf fails after saving pages", async () => {
    const created = await createNewDeckPdf("lined");
    const { storage, file, view, v } = createHarness(created.bytes);
    let teardownCount = 0;
    let reloadedFile: TFile | null = null;
    const slot1 = seedSingleSlot(v, { width: 960, height: 540 }, {
      deckFile: file,
      deckId: created.deckId,
      embeddedPageStyle: "lined",
      loadedPdfHash: await computePdfSha256Hex(created.bytes),
      zoom: 1.6,
      applyRebuiltDeckPdf: async () => false,
      teardownCurrentDeck: async () => void teardownCount++,
      loadPdfDeck: async (pdfFile: TFile) => {
        reloadedFile = pdfFile;
        const inserted = (await storage.loadDeckPages(created.deckId)).pages[0]!;
        const slot2 = makeSlot(2, inserted.key, { width: 960, height: 540 });
        v.deckFile = pdfFile;
        v.slots = [slot1, slot2];
        (v.slotByKey as Map<number, unknown>).set(1, slot1);
        (v.slotByKey as Map<number, unknown>).set(inserted.key, slot2);
      },
    });

    expect(await view.addPage()).toBe(2);
    expect([teardownCount, reloadedFile]).toEqual([1, file]);
    const savedPages = await storage.loadDeckPages(created.deckId);
    expect(savedPages.pages).toHaveLength(1);
    expect(v.pendingBookmark).toEqual({
      slide: 2,
      pageKey: savedPages.pages[0]!.key,
      scrollRatio: 0,
      zoom: 1.6,
    });
  });

  it("copies ink before writing the PDF for a duplicate and preserves ink if the PDF write fails", async () => {
    const created = await createNewDeckPdf("blank");
    const { adapter, storage, view, v, events } = createHarness(created.bytes, "Orig.pdf", { failModifyBinary: true });
    await storage.saveSlideInk(
      created.deckId,
      "Orig.pdf",
      makeInkByIds(1, ["000000001-orig0001"], { size: { width: 960, height: 540 } }),
    );
    adapter.seedBinary("Copy.pdf", created.bytes, adapter.clock);
    const copyFile = createMockTFile<TFile>(TFile, "Copy.pdf", created.bytes.byteLength, adapter.clock);

    const origCarry = storage.carryInkOver.bind(storage);
    storage.carryInkOver = async (...args) => {
      events.push("carryInkOver");
      return origCarry(...args);
    };
    const statusMessages: Array<[string, string]> = [];
    v.showStatusMessage = (h: string, d: string) => statusMessages.push([h, d]);
    v.promptDuplicateDeck = async () => "separate";

    await (v.loadPdfDeck as (f: TFile, s: undefined, session: number) => Promise<void>).call(view, copyFile, undefined, 0);
    expect(events).toEqual(["carryInkOver", "modifyBinary"]);
    expect(statusMessages.some(([h]) => h.includes("Could not update duplicate deck"))).toBe(true);
    expect(readDeckRecord(adapter.binaries.get("Copy.pdf")!)?.id).toBe(created.deckId);
    expect(
      (await storage.loadSlideInk(created.deckId, 1, { width: 960, height: 540 })).strokes.map((s) => s.id),
    ).toEqual(["000000001-orig0001"]);
  });

  it("allows addPage for ordinary imported PDFs using blank style", async () => {
    const { storage, file, view, v } = createHarness(await makePdf([{ width: 720, height: 540 }]), "Imported.pdf");
    seedSingleSlot(v, { width: 720, height: 540 }, {
      deckFile: file,
      deckId: "0123456789abcdef",
      embeddedPageStyle: null,
    });

    expect(view.canAddPage()).toBe(true);
    expect(await view.addPage()).toBe(2);
    const savedPages = await storage.loadDeckPages("0123456789abcdef");
    expect(savedPages.pages).toHaveLength(1);
    expect(savedPages.pages[0]).toMatchObject({ style: "blank", width: 720, height: 540 });
  });
});
