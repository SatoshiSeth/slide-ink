import { describe, expect, it, vi } from "vitest";
import type { SlideInk, Stroke } from "../../src/contracts";
import { computePdfSha256Hex } from "../../src/deck/id";
import { toArrayBuffer } from "../../src/deck/newDeck";
import { InkSaveCoordinator } from "../../src/deck/saveCoordinator";
import { InkStorage } from "../../src/deck/storage";
import { makeSettings, makeSlideInk, makeStroke } from "../helpers/builders";
import { MemoryStorageAdapter } from "../helpers/memoryAdapter";
import { ensureGlobalWindow } from "../helpers/obsidianMock";
import { installXmldom, makePptx } from "../helpers/pptxFixture";

ensureGlobalWindow();

vi.mock("obsidian", async () =>
  (await import("../helpers/obsidianMock")).createObsidianMock({ platform: { isDesktopApp: false } }),
);

import { TFile } from "obsidian";
import { PresentController, type PresentationResult } from "../../src/present/PresentController";
import { DynamicSpeakerNotes, EMPTY_SLIDE_NOTES_MESSAGE, StaticSpeakerNotes } from "../../src/present/notes";

installXmldom(false);

describe("PresentController with inserted slides", () => {
  it("uses page keys for ink, undo, speaker notes, and returnFromPresentation while keeping state in positions", async () => {
    const adapter = new MemoryStorageAdapter();
    const storage = new InkStorage({ adapter, now: () => 1700000000000 });
    const saveCoordinator = new InkSaveCoordinator({ storage });
    const { bytes: pptxBytes } = makePptx({
      slides: [{ notes: "Speaker note for original 1" }, { notes: "Speaker note for original 2" }],
    });
    const deckId = "1234567890abcdef";
    await storage.writeDeckMeta(deckId, "Talk.pptx.pdf", "Talk.pptx", undefined, {
      sourceHash: await computePdfSha256Hex(pptxBytes),
      originalPdfMtimeMs: 2000,
    });

    const FileCtor = TFile as unknown as new (p: string, ext?: string, mtime?: number, size?: number) => TFile;
    const pdfFile = new FileCtor("Talk.pptx.pdf", "pdf", 2000, 100);
    const pptxFile = new FileCtor("Talk.pptx", "pptx", 1000, pptxBytes.byteLength);
    const files = new Map<string, TFile>([
      [pdfFile.path, pdfFile],
      [pptxFile.path, pptxFile],
    ]);
    const noop = () => {};
    const app = {
      vault: {
        getAbstractFileByPath: (p: string) => files.get(p) ?? null,
        readBinary: async () => toArrayBuffer(pptxBytes),
        adapter,
        on: () => ({}),
        offref: noop,
      },
      keymap: { pushScope: noop, popScope: noop },
    };

    const insertedKey = 1_000_000_042;
    const slideInks = new Map<number, SlideInk>([
      [2, makeSlideInk(2, [makeStroke({ id: "orig-slide-2-stroke", color: "#dc2626", width: 3 })])],
    ]);
    const settings = makeSettings();
    let exitResult: PresentationResult | null = null;
    const size = { width: 720, height: 405 };

    const controller = new PresentController({
      host: {
        app: app as never,
        storage,
        saveCoordinator,
        getSettings: () => settings,
        updateSettings: async (fn) => fn(settings),
      },
      deck: {
        pdfDoc: {
          numPages: 3,
          getPage: async () => ({
            getViewport: () => size,
            render: () => ({ promise: Promise.resolve(), cancel: noop }),
            cleanup: noop,
          }),
          destroy: async () => {},
        },
        deckFile: pdfFile,
        deckPath: pdfFile.path,
        deckId,
        sourceFilePath: pptxFile.path,
        slideSizes: [size, size, size],
        pageOrder: [1, insertedKey, 2],
        basePageCount: 2,
        slideInks,
        startSlide: 2,
        hadLocalInkChange: false,
      },
      notes: new StaticSpeakerNotes([[1, "Note 1"], [2, "Note 2"]]),
      onExit: (res) => void (exitResult = res),
    });

    const c = controller as unknown as Record<string, unknown>;
    const updates: Array<{ slide: number; notesText: string | null; notesEmptyMessage: string; nextStrokeIds: string[] }> = [];
    const audienceSnapshots: Array<{ slide: number; strokeIds: string[] }> = [];
    c.presenterConsole = {
      update: (st: { present: { currentSlide: number }; notesText: string | null; notesEmptyMessage: string; nextSlideStrokes: Stroke[] }) =>
        updates.push({
          slide: st.present.currentSlide,
          notesText: st.notesText,
          notesEmptyMessage: st.notesEmptyMessage,
          nextStrokeIds: st.nextSlideStrokes.map((s) => s.id),
        }),
      destroy: noop,
    };
    c.audienceWindow = {
      applyState: (snap: { slide: number; strokes: Stroke[] }) =>
        audienceSnapshots.push({ slide: snap.slide, strokeIds: snap.strokes.map((s) => s.id) }),
      clearLiveMirror: noop,
      close: async () => {},
    };

    (c.syncUI as () => void).call(controller);
    expect(updates.at(-1)).toEqual({
      slide: 2,
      notesText: null,
      notesEmptyMessage: EMPTY_SLIDE_NOTES_MESSAGE,
      nextStrokeIds: ["orig-slide-2-stroke"],
    });

    (c.handleInkChange as (k: number, ch: { added: Stroke[]; removed: Stroke[] }) => void).call(controller, insertedKey, {
      added: [makeStroke({ id: "live-inserted-stroke", color: "#dc2626", width: 3 })],
      removed: [],
    });
    expect(slideInks.get(insertedKey)?.strokes.map((s) => s.id)).toEqual(["live-inserted-stroke"]);
    expect(slideInks.get(2)?.strokes.map((s) => s.id)).toEqual(["orig-slide-2-stroke"]);
    expect(audienceSnapshots.at(-1)).toEqual({ slide: 2, strokeIds: ["live-inserted-stroke"] });

    controller.nextSlide();
    expect(controller.getState().currentSlide).toBe(3);
    expect(updates.at(-1)).toEqual({
      slide: 3,
      notesText: "Note 2",
      notesEmptyMessage: EMPTY_SLIDE_NOTES_MESSAGE,
      nextStrokeIds: [],
    });
    expect(audienceSnapshots.at(-1)).toEqual({ slide: 3, strokeIds: ["orig-slide-2-stroke"] });

    const dynamicNotes = new DynamicSpeakerNotes();
    await (c.loadPptxNotesInBackground as (t: DynamicSpeakerNotes) => Promise<void>).call(controller, dynamicNotes);
    expect([dynamicNotes.getNotes(1), dynamicNotes.getNotes(2), dynamicNotes.getNotes(insertedKey)]).toEqual([
      "Speaker note for original 1",
      "Speaker note for original 2",
      null,
    ]);

    const prevDoc = globalThis.document;
    (globalThis as unknown as { document: unknown }).document = {
      body: { classList: { remove: noop } },
      removeEventListener: noop,
    };
    try {
      await controller.exit();
    } finally {
      (globalThis as unknown as { document: unknown }).document = prevDoc;
    }

    expect(exitResult).toMatchObject({ lastSlide: 3, lastPageKey: 2, inkChanged: true });
    expect((await storage.loadSlideInk(deckId, insertedKey, size)).strokes.map((s) => s.id)).toEqual([
      "live-inserted-stroke",
    ]);
  });
});
