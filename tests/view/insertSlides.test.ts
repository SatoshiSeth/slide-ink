import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PDFDocument, PDFName } from "pdf-lib";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import type { SlideInk } from "../../src/contracts";
import { computeDeckId, computePdfSha256Hex } from "../../src/deck/id";
import { createNewDeckPdf } from "../../src/deck/newDeck";
import {
  insertPage,
  isInsertedPageKey,
  serializeDeckPages,
  type DeckPagesFile,
} from "../../src/deck/pages";
import { writeInkToPdfBytes } from "../../src/deck/pdfInk";
import { makeInkByIds, makePdf, makeStroke, withPdfJs } from "../helpers/builders";
import { createDeckViewHarness } from "../helpers/deckViewHarness";
import { createMockTFile, ensureGlobalWindow } from "../helpers/obsidianMock";

beforeAll(ensureGlobalWindow);

vi.mock("obsidian", async () =>
  (await import("../helpers/obsidianMock")).createObsidianMock({ pdfJs: "pdfjs" }),
);

import * as obsidianMock from "obsidian";
import { TFile } from "obsidian";
import {
  DeckView,
  UNLISTED_INK_CHECK_DELAY_MS,
  resetSessionDeckNoticesForTests,
} from "../../src/view/DeckView";
import { CarryInkModal } from "../../src/view/Modals";
import { UndoStack } from "../../src/view/UndoStack";
import {
  detectBakedInSlides,
  isDeckFileWritableOnDesktop,
  resolveBookmarkPosition,
} from "../../src/view/pagesHelpers";

const noticeMessages = (obsidianMock as unknown as { __notices: string[] }).__notices;

const createViewHarness = (
  initialPdfBytes: Uint8Array,
  path = "Deck.pdf",
  shared?: Pick<Parameters<typeof createDeckViewHarness>[0], "adapter" | "storage" | "saveCoordinator">,
) =>
  createDeckViewHarness({
    TFileCtor: TFile,
    initialPdfBytes,
    path,
    withActivityLog: true,
    stubRender: true,
    ...shared,
  });

const loadDeck = (view: DeckView, v: Record<string, unknown>, file: TFile): Promise<void> =>
  (v.loadPdfDeck as (f: TFile, s: undefined, session: number) => Promise<void>).call(view, file, undefined, 0);

const addInserted = (
  basePages: number,
  position: number,
  opts: Partial<{ width: number; height: number; style: "blank" | "lined"; nowMs: number }> = {},
) =>
  insertPage(
    { version: 1, basePages, pages: [] },
    Array.from({ length: basePages }, (_, i) => i + 1),
    {
      position,
      width: opts.width ?? 720,
      height: opts.height ?? 450,
      style: opts.style ?? "blank",
      nowMs: opts.nowMs,
    },
  );

const inkOf = (key: number, ids: string[], width = 720, height = 450) =>
  makeInkByIds(key, ids, { size: { width, height } });

beforeEach(() => {
  noticeMessages.length = 0;
  resetSessionDeckNoticesForTests();
});

function carryInkModalTexts(pdfPath: string, insertedSlideCount: number, sourcePath?: string): string[] {
  const texts: string[] = [];
  const makeEl = (_tag: string, opts?: { text?: string }) => {
    if (opts?.text) texts.push(opts.text);
    return { dataset: {}, addEventListener: () => {} };
  };
  const modal = new CarryInkModal({} as never, pdfPath, () => {}, insertedSlideCount, sourcePath);
  modal.contentEl = {
    empty: () => {},
    addClass: () => {},
    dataset: {},
    createEl: makeEl,
    createDiv: () => ({ createEl: makeEl }),
  } as never;
  modal.onOpen();
  return texts;
}

describe("Inserted slides in DeckView", () => {
  it("opens a normal deck without parsing via pdf-lib when there are no pages or embedded slides", async () => {
    const bytes = await makePdf([
      { width: 720, height: 450, text: "Slide 1" },
      { width: 720, height: 450, text: "Slide 2" },
    ]);
    const { file, view, v } = createViewHarness(bytes, "FastOpen.pdf");
    const spy = vi.spyOn(PDFDocument, "load");
    try {
      await loadDeck(view, v, file);
      expect(spy).not.toHaveBeenCalled();
      expect(view.getPageOrder()).toEqual([1, 2]);
      expect(view.canAddPage()).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("merges embedded slides from disk PDF with pages.json and saves when merge knows more", async () => {
    const baseBytes = await makePdf(2);
    const deckId = await computeDeckId(baseBytes);
    const ins = addInserted(2, 2, { nowMs: 5000 });
    const written = await writeInkToPdfBytes(baseBytes, new Map(), () => [], {
      deckId,
      pages: ins.file,
      hasContent: () => false,
    });
    expect(written.status).toBe("written");
    if (written.status !== "written") return;

    const { storage, file, view, v } = createViewHarness(written.bytes, "Embedded.pdf");
    await loadDeck(view, v, file);
    expect(view.getPageOrder()).toEqual([1, ins.key, 2]);
    expect((await storage.loadDeckPages(deckId)).pages.map((p) => p.key)).toEqual([ins.key]);
  });

  it("shows original pages and one notice when opening a blocked PDF that has slides in pages.json", async () => {
    const doc = await PDFDocument.load(await makePdf([{ width: 720, height: 450, text: "Locked" }]));
    doc.catalog.set(PDFName.of("AcroForm"), doc.context.obj({ SigFlags: 3, Fields: [] }));
    const signedBytes = await doc.save();
    const deckId = await computeDeckId(signedBytes);
    const { storage, file, view, v } = createViewHarness(signedBytes, "Signed.pdf");
    await storage.saveDeckPages(deckId, file.path, addInserted(1, 2).file);

    await loadDeck(view, v, file);
    expect(view.getPageOrder()).toEqual([1]);
    expect(view.canAddPage()).toBe(false);
    expect(noticeMessages.filter((m) => m.includes("digitally signed"))).toHaveLength(1);

    await loadDeck(view, v, file);
    expect(noticeMessages.filter((m) => m.includes("digitally signed"))).toHaveLength(1);
  });

  it("inserts at start, middle (matching rotated neighbour), and end, logging only where and deckKind", async () => {
    const bytes = await makePdf([
      { width: 720, height: 450, text: "Slide 1" },
      { width: 720, height: 450, rotate: 90, text: "Slide 2 Rotated" },
    ]);
    const { storage, activityLog, file, view, v } = createViewHarness(bytes, "Lecture.pdf");
    await loadDeck(view, v, file);

    const startKey = (await view.insertSlide(1))!;
    expect(isInsertedPageKey(startKey)).toBe(true);
    expect(view.getPageOrder()).toEqual([startKey, 1, 2]);

    const afterRotatedKey = (await view.insertSlide(4))!;
    expect(view.getPageOrder()).toEqual([startKey, 1, 2, afterRotatedKey]);

    const middleKey = (await view.insertSlide(3))!;
    expect(view.getPageOrder()).toEqual([startKey, 1, middleKey, 2, afterRotatedKey]);

    const savedPages = await storage.loadDeckPages(view.getDeckId()!);
    const byKey = new Map(savedPages.pages.map((p) => [p.key, p]));
    expect(byKey.get(startKey)).toMatchObject({ width: 720, height: 450 });
    expect(byKey.get(afterRotatedKey)).toMatchObject({ width: 450, height: 720 });
    expect(savedPages.basePages).toBe(2);

    const insertEvents = activityLog!.getEvents().filter((e) => e.type === "slide_inserted");
    expect(insertEvents.map((e) => ({ where: e.where, deckKind: e.deckKind }))).toEqual([
      { where: "start", deckKind: "pdf" },
      { where: "end", deckKind: "pdf" },
      { where: "middle", deckKind: "pdf" },
    ]);
    expect(JSON.stringify(insertEvents)).not.toContain("Lecture");
  });

  it("refuses read-only and signed PDFs with plain-word notices and leaves deck unchanged", async () => {
    const bytes = await makePdf([{ width: 720, height: 450, text: "Read only" }]);
    const { adapter, storage, file, view, v } = createViewHarness(bytes, "ReadOnly.pdf");
    adapter.fullPathPrefix = "/fake/vault";
    await loadDeck(view, v, file);

    const win = window as unknown as { require?: (id: string) => unknown };
    const origRequire = win.require;
    win.require = (id: string) => {
      if (id !== "fs") throw new Error(`Unexpected require: ${id}`);
      return {
        constants: { W_OK: 2 },
        promises: {
          access: async () => {
            throw Object.assign(new Error("EACCES"), { code: "EACCES" });
          },
        },
      };
    };
    try {
      expect(await isDeckFileWritableOnDesktop(adapter, file.path)).toBe(false);
      expect(await view.insertSlide(2)).toBeNull();
      expect(view.getPageOrder()).toEqual([1]);
      expect(noticeMessages.some((m) => m.includes("read-only"))).toBe(true);
      expect((await storage.loadDeckPages(view.getDeckId()!)).pages).toHaveLength(0);
    } finally {
      win.require = origRequire;
    }
  });

  it("undoes and redoes inserts in order with ink edits and keeps removed slides that still have ink", async () => {
    const { storage, file, view, v } = createViewHarness(
      await makePdf([{ width: 720, height: 450, text: "Page 1" }]),
      "UndoDeck.pdf",
    );
    await loadDeck(view, v, file);

    const insertedKey = (await view.insertSlide(2))!;
    expect(view.getPageOrder()).toEqual([1, insertedKey]);
    (v.handleSurfaceChange as (k: number, c: unknown) => void).call(view, insertedKey, {
      added: [makeStroke({ id: "s-on-inserted", pressure: true })],
      removed: [],
    });

    const inks = v.slideInks as Map<number, SlideInk>;
    const undo = () => (v.undo as () => void).call(view);
    const redo = () => (v.redo as () => void).call(view);

    undo();
    expect(inks.get(insertedKey)?.strokes).toHaveLength(0);
    undo();
    await (v.addPageChain as Promise<void>);
    expect(view.getPageOrder()).toEqual([1]);
    expect((await storage.loadDeckPages(view.getDeckId()!)).pages[0]?.removed).toBe(true);

    redo();
    await (v.addPageChain as Promise<void>);
    expect(view.getPageOrder()).toEqual([1, insertedKey]);
    expect((await storage.loadDeckPages(view.getDeckId()!)).pages[0]?.removed).toBe(false);

    redo();
    expect(inks.get(insertedKey)?.strokes).toHaveLength(1);

    inks.set(insertedKey, inkOf(insertedKey, ["remote-other-device"]));
    const stack = v.undoStack as UndoStack;
    stack.clear();
    stack.push({ kind: "insert-page", pageKey: insertedKey });
    undo();
    await (v.addPageChain as Promise<void>);
    expect(view.getPageOrder()).toEqual([1, insertedKey]);
    expect((await storage.loadDeckPages(view.getDeckId()!)).pages[0]?.removed).toBe(true);
  });

  it("offers undo and redo again after another deck was open in the same view", async () => {
    const { storage, adapter, file, view, v } = createViewHarness(await makePdf(2), "Kept.pdf");
    const otherBytes = await makePdf(3);
    adapter.seedBinary("Other.pdf", otherBytes, adapter.clock);
    const other = createMockTFile<TFile>(TFile, "Other.pdf", otherBytes.byteLength, adapter.clock);
    const stack = () => v.undoStack as UndoStack;
    const ids = () => (v.slideInks as Map<number, SlideInk>).get(1)!.strokes.length;
    const reopen = async (target: TFile) => {
      await (v.teardownCurrentDeck as () => Promise<void>).call(view);
      await loadDeck(view, v, target);
    };

    await loadDeck(view, v, file);
    (v.handleSurfaceChange as (k: number, c: unknown) => void).call(view, 1, {
      added: [makeStroke({ id: "000000001-kept0001" })],
      removed: [],
    });
    await reopen(other);
    expect([stack().canUndo(), stack().canRedo()]).toEqual([false, false]);
    await reopen(file);
    (v.undo as () => void).call(view);
    expect(ids()).toBe(0);
    await reopen(other);
    await reopen(file);
    (v.redo as () => void).call(view);
    expect(ids()).toBe(1);
    await view.flushPendingSaves();
    expect((await storage.loadAllSlideInk(view.getDeckId()!)).get(1)?.strokes).toHaveLength(1);
  });

  it("merges external pages.json conflict copies, defers while drawing or presenting, and preserves key anchor and unsaved ink", async () => {
    const { adapter, storage, file, view, v } = createViewHarness(await makePdf(2), "External.pdf");
    await loadDeck(view, v, file);
    const deckId = view.getDeckId()!;

    (v.slideInks as Map<number, SlideInk>).set(2, inkOf(2, ["unsaved-on-2"]));
    v.scrollerEl = { scrollTop: 500, clientHeight: 600, scrollLeft: 0, scrollTo: () => {} };
    v.currentSlide = 2;

    const remoteInserted = addInserted(2, 1, { nowMs: 9000 });
    const conflictPath = `Slide Ink/${deckId}/pages 2.json`;
    await adapter.write(conflictPath, serializeDeckPages(remoteInserted.file));
    const conflictFile = createMockTFile<TFile>(TFile, conflictPath, 200, adapter.clock);

    (v.handleSurfaceActiveChange as (active: boolean) => void).call(view, true);
    (v.handleVaultFileChange as (f: TFile) => void).call(view, conflictFile);
    expect(view.getPageOrder()).toEqual([1, 2]);
    expect(v.pendingPagesMerge).toBe(true);

    (v.handleSurfaceActiveChange as (active: boolean) => void).call(view, false);
    await (v.addPageChain as Promise<void>);

    expect(view.getPageOrder()).toEqual([remoteInserted.key, 1, 2]);
    expect((v.slideInks as Map<number, SlideInk>).get(2)?.strokes.map((s) => s.id)).toEqual(["unsaved-on-2"]);
    expect(await adapter.exists(conflictPath)).toBe(false);
    expect((await storage.loadDeckPages(deckId)).pages.map((p) => p.key)).toEqual([remoteInserted.key]);
  });

  it("detects baked-in slides accurately for both true and false outcomes and formats CarryInkModal wording", async () => {
    const ins = addInserted(2, 2, { nowMs: 3000 });
    const p1 = { width: 720, height: 450, text: "Original 1" };
    const p2 = { width: 720, height: 450, text: "Original 2" };
    const cases: Array<[Parameters<typeof makePdf>[0], boolean]> = [
      [[p1, { width: 720, height: 450 }, p2], true],
      [[p1, { width: 720, height: 450, text: "New content slide" }, p2], false],
      [[p1, { width: 720, height: 450, image: true }, p2], false],
      [[p1, { width: 960, height: 540 }, p2], false],
    ];
    for (const [pages, expected] of cases) {
      const detected = await withPdfJs(await makePdf(pages), (pdfDoc) =>
        detectBakedInSlides({
          pdfDoc,
          pdfOps: pdfjsLib.OPS,
          fromPages: ins.file,
          fromInk: new Map(),
          newOriginalPageCount: 3,
          newPdfHasEmbeddedSlides: false,
        }),
      );
      expect(detected).toBe(expected);
    }

    const texts = carryInkModalTexts("Deck.pdf", 2);
    expect(texts.some((t) => t.includes("Keep your ink and 2 added slides?"))).toBe(true);
  });

  it("names the PowerPoint file when a converted deck changed", () => {
    expect(carryInkModalTexts("Talks/Talk.pptx.pdf", 0, "Talks/Talk.pptx").slice(0, 2)).toEqual([
      "PowerPoint file changed",
      '"Talk.pptx" changed since you wrote on it. Your ink is still saved. Carry it over to the updated slides?',
    ]);
    expect(carryInkModalTexts("Talks/Talk.pptx.pdf", 1, "Talks/Talk.pptx")[1]).toBe(
      '"Talk.pptx" changed since you wrote on it. Your ink is still saved. Keep your ink and 1 added slide?',
    );
    expect(carryInkModalTexts("Talks/Talk.pdf", 0, "Talks/Talk.key")[0]).toBe("Deck file changed");
  });

  it("waits 20 seconds before showing one unlisted-ink notice and restores slides on request", async () => {
    vi.useFakeTimers();
    try {
      const bytes = await makePdf([{ width: 720, height: 450, text: "Slide 1" }]);
      const deckId = await computeDeckId(bytes);
      const { storage, file, view, v } = createViewHarness(bytes, "Unlisted.pdf");
      const orphanKey = 1_000_000_777;
      await storage.saveSlideInk(deckId, file.path, inkOf(orphanKey, ["orphan-stroke"]));

      await loadDeck(view, v, file);
      expect(noticeMessages).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(UNLISTED_INK_CHECK_DELAY_MS - 100);
      expect(noticeMessages).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(200);
      expect(noticeMessages.some((m) => m.includes("ink for 1 added slide that is missing here"))).toBe(true);

      expect(await view.restoreUnlistedSlides(deckId, [{ key: orphanKey, size: { width: 720, height: 450 } }])).toBe(
        true,
      );
      expect(view.getPageOrder()).toEqual([1, orphanKey]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("copies inserted slides when forking a duplicate deck into a separate copy", async () => {
    const created = await createNewDeckPdf("lined");
    const { adapter, storage, view, v } = createViewHarness(created.bytes, "Orig.pdf");
    const ins = addInserted(1, 2, { width: 960, height: 540, style: "lined" });
    await storage.saveDeckPages(created.deckId, "Orig.pdf", ins.file);
    await storage.saveSlideInk(created.deckId, "Orig.pdf", inkOf(ins.key, ["stroke-on-added"], 960, 540));

    adapter.seedBinary("Copy.pdf", created.bytes, adapter.clock);
    const copyFile = createMockTFile<TFile>(TFile, "Copy.pdf", created.bytes.byteLength, adapter.clock);
    v.promptDuplicateDeck = async () => "separate";
    await loadDeck(view, v, copyFile);

    const forkedId = view.getDeckId()!;
    expect(forkedId).not.toBe(created.deckId);
    expect(view.getPageOrder()).toEqual([1, ins.key]);
    expect((await storage.loadDeckPages(forkedId)).pages.map((p) => p.key)).toEqual([ins.key]);
    expect((await storage.loadSlideInk(forkedId, ins.key, { width: 960, height: 540 })).strokes.map((s) => s.id)).toEqual(
      ["stroke-on-added"],
    );
  });

  it("resolves bookmarks by pageKey, falls back to position for old or unknown keys", () => {
    const order = [1_000_000_001, 1, 1_000_000_002, 2];
    expect(resolveBookmarkPosition({ slide: 2, pageKey: 2 }, order)).toBe(4);
    expect(resolveBookmarkPosition({ slide: 2 }, order)).toBe(2);
    expect(resolveBookmarkPosition({ slide: 3, pageKey: 1_999_999_999 }, order)).toBe(3);
    expect(resolveBookmarkPosition({ slide: 99, pageKey: 1_999_999_999 }, order)).toBe(4);
  });

  it("keeps hadLocalPagesChange dirty if an insert happens while a PDF write is in flight", async () => {
    const bytes = await makePdf([{ width: 720, height: 450, text: "Page 1" }]);
    const { file, view, v } = createViewHarness(bytes, "ConcurrentWrite.pdf");
    await loadDeck(view, v, file);

    let finishFirstWrite!: () => void;
    const syncCalls: Array<{ hadLocalPagesChange?: boolean; pageCount: number }> = [];
    (v.host as Record<string, unknown>).pdfInkCoordinator = {
      scheduleSync: (req: { hadLocalPagesChange?: boolean; extraPages?: DeckPagesFile }) => {
        syncCalls.push({
          hadLocalPagesChange: req.hadLocalPagesChange,
          pageCount: req.extraPages?.pages.length ?? 0,
        });
        if (syncCalls.length === 1) {
          return new Promise((resolve) => {
            finishFirstWrite = () => resolve({ status: "written", slides: 1, strokes: 0, inkHash: "abc" });
          });
        }
        return Promise.resolve({ status: "written", slides: 2, strokes: 0, inkHash: "def" });
      },
      isWritingPath: () => false,
      isOwnWriteStat: () => false,
    };

    const firstKey = (await view.insertSlide(2))!;
    const firstSync = view.triggerPdfInkSync("idle");
    const secondKey = (await view.insertSlide(3))!;
    expect(view.getPageOrder()).toEqual([1, firstKey, secondKey]);

    finishFirstWrite();
    await firstSync;
    expect([v.hadLocalPagesChange, v.pdfInkDirty]).toEqual([true, true]);

    await view.triggerPdfInkSync("idle");
    expect(syncCalls).toEqual([
      { hadLocalPagesChange: true, pageCount: 1 },
      { hadLocalPagesChange: true, pageCount: 2 },
    ]);
    expect(v.hadLocalPagesChange).toBe(false);
    expect(await computePdfSha256Hex(bytes)).toBeTruthy();
  });

  it("syncs an insert from one open DeckView into a second view of the same deck while preserving unsaved ink", async () => {
    const bytes = await makePdf(2);
    const h1 = createViewHarness(bytes, "Shared.pdf");
    const h2 = createViewHarness(bytes, "Shared.pdf", {
      adapter: h1.adapter,
      storage: h1.storage,
      saveCoordinator: h1.saveCoordinator,
    });
    await loadDeck(h1.view, h1.v, h1.file);
    await loadDeck(h2.view, h2.v, h2.file);
    (h2.v.slideInks as Map<number, SlideInk>).set(2, inkOf(2, ["view2-unsaved"]));

    const newKey = (await h1.view.insertSlide(1))!;
    const pagesFile = createMockTFile<TFile>(TFile, h1.storage.pagesFilePath(h1.view.getDeckId()!), 200, h1.adapter.clock);
    (h2.v.handleVaultFileChange as (f: TFile) => void).call(h2.view, pagesFile);
    await (h2.v.addPageChain as Promise<void>);

    expect(h2.view.getPageOrder()).toEqual([newKey, 1, 2]);
    expect((h2.v.slideInks as Map<number, SlideInk>).get(2)?.strokes.map((s) => s.id)).toEqual(["view2-unsaved"]);
  });
});
