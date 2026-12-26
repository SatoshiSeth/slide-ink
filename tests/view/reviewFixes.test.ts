import { beforeAll, describe, expect, it, vi } from "vitest";
import type { InkSurface, SlideInk, Stroke } from "../../src/contracts";
import { generateStrokeId } from "../../src/deck/id";
import {
  applyLocalChange,
  createEmptySlideInk,
  mergeSlideInk,
  parseSlideInk,
  serializeSlideInk,
} from "../../src/deck/merge";
import { InkStorage } from "../../src/deck/storage";
import { computeSlideVisibleRect, computeVisibleSlideWindow } from "../../src/view/layout";
import { makeSlideInk } from "../helpers/builders";
import { createDeckViewHarness } from "../helpers/deckViewHarness";
import { MemoryStorageAdapter } from "../helpers/memoryAdapter";
import { createMockTFile, ensureGlobalWindow } from "../helpers/obsidianMock";

beforeAll(ensureGlobalWindow);
vi.mock("obsidian", async () => (await import("../helpers/obsidianMock")).createObsidianMock());

import * as obsidianMock from "obsidian";
import { TFile } from "obsidian";
import { PencilTestView, formatPencilReportPath } from "../../src/view/PencilTestView";

const makeRichStroke = (id: string, pointCount = 70): Stroke => ({
  id,
  tool: "pen",
  color: "#1c1c1e",
  width: 2.2,
  pressure: true,
  points: Array.from({ length: pointCount }, (_, i) => [
    Math.round((10 + i * 2.5) * 100) / 100,
    Math.round((20 + Math.sin(i * 0.2) * 15) * 100) / 100,
    0.5,
    i * 8,
  ]).flat(),
});

describe("Correctness, performance and viewport fixes (items 5 to 12)", () => {
  it("item 5: resolveDeck chooses the path match with the newest updatedAt", async () => {
    const adapter = new MemoryStorageAdapter();
    const storage = new InkStorage({ adapter, now: () => 1700000000000 });
    const emptySlide = serializeSlideInk(createEmptySlideInk(1, { width: 720, height: 450 }));

    for (const [deckId, updatedAt] of [
      ["aaaa000000000001", "2026-01-01T10:00:00.000Z"],
      ["bbbb000000000002", "2026-06-15T12:00:00.000Z"],
      ["cccc000000000003", "2026-03-10T08:00:00.000Z"],
    ]) {
      await adapter.write(
        `Slide Ink/${deckId}/deck.json`,
        JSON.stringify({ version: 1, deckId, deckPath: "Course/Deck.pdf", updatedAt }),
      );
      await adapter.write(`Slide Ink/${deckId}/slide-0001.json`, emptySlide);
    }

    expect(
      await storage.resolveDeck("Course/Deck.pdf", new TextEncoder().encode("%PDF-1.7 brand new bytes")),
    ).toMatchObject({ matchedBy: "path", previousDeckId: "bbbb000000000002" });
  });

  it("item 6: defers PDF reload while Pencil is down and reloads once Pencil lifts", () => {
    const { file, v } = createDeckViewHarness({ TFileCtor: TFile, path: "Deck.pdf" });
    v.deckId = "old123456789abcd";
    v.deckFile = file;
    const priv = v as {
      handleSurfaceActiveChange(active: boolean): void;
      handleVaultFileChange(file: unknown): void;
      reloadOpenPdfIfChanged(): Promise<void>;
    };
    const reloadSpy = vi.spyOn(priv, "reloadOpenPdfIfChanged").mockResolvedValue(undefined);

    priv.handleSurfaceActiveChange(true);
    priv.handleVaultFileChange(file);
    expect(reloadSpy).not.toHaveBeenCalled();

    priv.handleSurfaceActiveChange(false);
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it("item 7: shares immutable strokes by reference and finishes a stroke on a 1,000-stroke slide under 1 ms", () => {
    const strokes = Array.from({ length: 1000 }, (_, i) =>
      makeRichStroke(generateStrokeId(1700000000000 + i * 10)),
    );
    const baseInk = makeSlideInk(1, strokes, { size: { width: 720, height: 450 } });
    const extraStroke = makeRichStroke(generateStrokeId(1700000099999));

    const afterAdd = applyLocalChange(baseInk, [extraStroke], []);
    let finishMs = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 20; run++) {
      const t0 = performance.now();
      applyLocalChange(baseInk, [extraStroke], []);
      finishMs = Math.min(finishMs, performance.now() - t0);
    }

    expect(afterAdd.strokes.length).toBe(1001);
    expect(afterAdd.strokes[0]).toBe(strokes[0]);
    expect(afterAdd.strokes[0]?.points).toBe(strokes[0]?.points);
    expect(afterAdd.strokes[1000]).toBe(extraStroke);
    expect(finishMs).toBeLessThan(1);

    const merged = mergeSlideInk(baseInk, afterAdd);
    expect(merged.strokes[0]).toBe(strokes[0]);
    expect(merged.strokes[1000]).toBe(extraStroke);
    expect(parseSlideInk(serializeSlideInk(afterAdd))?.strokes.length).toBe(1001);
  });

  it("item 8 and 9: skips redundant read/parse via stat cache, ignores own write, avoids redundant setStrokes, and measures 1,000-stroke save time", async () => {
    const { adapter, storage, saveCoordinator, file, v } = createDeckViewHarness({ TFileCtor: TFile, path: "Deck.pdf" });
    const deckId = "perf1234567890ab";
    const strokes = Array.from({ length: 1000 }, (_, i) =>
      makeRichStroke(generateStrokeId(1700000000000 + i * 10)),
    );
    const initialInk = makeSlideInk(1, strokes, { size: { width: 720, height: 450 } });
    await storage.saveSlideInk(deckId, "Deck.pdf", initialInk);
    const readsAfterInitial = adapter.readCount;

    const nextInk = applyLocalChange(initialInk, [makeRichStroke(generateStrokeId(1700000099999))], []);
    const t0 = performance.now();
    await storage.saveSlideInk(deckId, "Deck.pdf", nextInk);
    expect(performance.now() - t0).toBeLessThan(200);
    expect(adapter.readCount).toBe(readsAfterInitial);

    const canonicalPath = storage.slideFilePath(deckId, 1);
    const currentStat = await adapter.stat(canonicalPath);
    expect(storage.isOwnWriteStat(canonicalPath, currentStat)).toBe(true);

    const noop = () => {};
    const setStrokesSpy = vi.fn();
    const fakeSurface: InkSurface = {
      setTool: noop,
      setStrokes: setStrokesSpy,
      setSelection: noop,
      setScale: noop,
      setViewport: noop,
      release: noop,
      destroy: noop,
    };
    Object.assign(v, { deckId, deckFile: file, slots: [{ slide: 1, size: { width: 720, height: 450 } }] });
    (v.slideInks as Map<number, SlideInk>).set(1, nextInk);
    (v.mounted as Map<number, unknown>).set(1, { surface: fakeSurface, surfaceActive: true });

    const ownFile = createMockTFile<TFile>(TFile, canonicalPath);
    (ownFile as unknown as { stat: unknown }).stat = currentStat;
    (v.handleVaultFileChange as (f: unknown) => void)(ownFile);
    expect(setStrokesSpy).not.toHaveBeenCalled();

    saveCoordinator.markDirty(deckId, "Deck.pdf", nextInk);
    await saveCoordinator.flushDeck(deckId);
    expect(setStrokesSpy).not.toHaveBeenCalled();
  });

  it("item 10: separates visible slides from neighbours and computes clipped viewport rect", () => {
    const offsets = [1, 2, 3, 4].map((slide, i) => ({ slide, top: 16 + i * 616, height: 600 }));
    expect(computeVisibleSlideWindow(700, 500, offsets, 1, 7)).toMatchObject({
      visibleSlides: [2],
      neighbourSlides: [1, 3],
    });

    const rect = computeSlideVisibleRect(
      { width: 720, height: 450 },
      4,
      { left: -600, top: -400, width: 2880, height: 1800 },
      { left: 0, top: 0, width: 1366, height: 940 },
      0.08,
    );
    expect(rect).not.toBeNull();
    expect(rect!.x).toBeGreaterThan(100);
    expect(rect!.width).toBeLessThan(450);
    expect(rect!.height).toBeLessThan(300);
  });

  it("item 12: PencilTestView saves report to Slide Ink/tests/pencil-<date and time>.json and shows a notice", async () => {
    const notices = (obsidianMock as unknown as { __notices: string[] }).__notices;
    notices.length = 0;

    const adapter = new MemoryStorageAdapter();
    const view = new PencilTestView({ app: { vault: { adapter } } } as never);
    const fixedDate = new Date(2026, 11, 25, 13, 45, 9);

    expect(formatPencilReportPath(fixedDate)).toBe("Slide Ink/tests/pencil-2026-12-25-134509.json");
    const savedPath = await view.saveReport('{"ok":true}', fixedDate);
    expect(savedPath).toBe("Slide Ink/tests/pencil-2026-12-25-134509.json");
    expect(await adapter.read(savedPath)).toBe('{"ok":true}');
    expect(notices.some((n) => n.includes(savedPath))).toBe(true);
  });
});
