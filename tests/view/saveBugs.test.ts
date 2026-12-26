import { beforeAll, describe, expect, it, vi } from "vitest";
import type { SlideInk, Stroke } from "../../src/contracts";
import { serializeSlideInk } from "../../src/deck/merge";
import { InkStorage } from "../../src/deck/storage";
import { makeSlideInk, makeStroke } from "../helpers/builders";
import { createDeckViewHarness } from "../helpers/deckViewHarness";
import { MemoryStorageAdapter } from "../helpers/memoryAdapter";
import { ensureGlobalWindow } from "../helpers/obsidianMock";

beforeAll(ensureGlobalWindow);
vi.mock("obsidian", async () => (await import("../helpers/obsidianMock")).createObsidianMock());

import * as obsidianMock from "obsidian";
import { TFile } from "obsidian";

function createTestView(adapter: MemoryStorageAdapter) {
  const deckId = "aaaa1111bbbb2222";
  const harness = createDeckViewHarness({
    TFileCtor: TFile,
    path: "Deck.pdf",
    adapter,
    retryDelayMs: 50,
    onSaveError: (err) => {
      new obsidianMock.Notice(`Save failed: ${err instanceof Error ? err.message : String(err)}`);
    },
  });
  Object.assign(harness.v, {
    deckId,
    deckFile: harness.file,
    slots: [
      { slide: 1, size: { width: 800, height: 600 } },
      { slide: 2, size: { width: 800, height: 600 } },
    ],
  });
  const handleChange = (slide: number, change: { added: Stroke[]; removed: Stroke[] }) =>
    (harness.v.handleSurfaceChange as (s: number, c: { added: Stroke[]; removed: Stroke[] }) => void).call(
      harness.view,
      slide,
      change,
    );
  const teardown = () => (harness.v.teardownCurrentDeck as () => Promise<void>).call(harness.view);
  return { ...harness, deckId, handleChange, teardown };
}

function gateFirstSlideWrite(adapter: MemoryStorageAdapter) {
  let release!: () => void;
  const blocked = new Promise<void>((r) => (release = r));
  let started!: () => void;
  const hasStarted = new Promise<void>((r) => (started = r));
  adapter.onWriteHook = async (path) => {
    if (path.endsWith("slide-0001.json")) {
      adapter.onWriteHook = null;
      started();
      await blocked;
    }
  };
  return { hasStarted, release };
}

describe("Ink loss and sync ping-pong regressions (items 1 to 4)", () => {
  it("bug 1: preserves strokes added and strokes erased while a save or external merge awaits storage", async () => {
    const adapter = new MemoryStorageAdapter();
    const { view, v, deckId, handleChange } = createTestView(adapter);
    const [s1, s2] = [makeStroke({ id: "000000001-aaaaaaaa", width: 2 }), makeStroke({ id: "000000002-bbbbbbbb", width: 2 })];
    handleChange(1, { added: [s1], removed: [] });

    const { hasStarted, release } = gateFirstSlideWrite(adapter);
    const flushPromise = view.flushPendingSaves();
    await hasStarted;

    handleChange(1, { added: [s2], removed: [] });
    handleChange(1, { added: [], removed: [s1] });
    release();
    await flushPromise;

    const inMemory = (v.slideInks as Map<number, SlideInk>).get(1);
    expect(inMemory?.strokes.map((s) => s.id)).toEqual([s2.id]);
    expect(inMemory?.deleted).toContain(s1.id);

    await view.flushPendingSaves();
    const savedOnDisk = JSON.parse(await adapter.read(`Slide Ink/${deckId}/slide-0001.json`)) as SlideInk;
    expect(savedOnDisk.strokes.map((s) => s.id)).toEqual([s2.id]);
    expect(savedOnDisk.deleted).toContain(s1.id);
  });

  it("bug 2: overlapping flush and close waits for all dirty slides without dropping remaining slides", async () => {
    const adapter = new MemoryStorageAdapter();
    const { view, deckId, handleChange, teardown } = createTestView(adapter);
    const [s1, s2] = [makeStroke({ id: "000000001-slide111", width: 2 }), makeStroke({ id: "000000002-slide222", width: 2 })];
    handleChange(1, { added: [s1], removed: [] });
    handleChange(2, { added: [s2], removed: [] });

    const { hasStarted, release } = gateFirstSlideWrite(adapter);
    const firstFlush = view.flushPendingSaves();
    await hasStarted;

    const teardownPromise = teardown();
    await new Promise((r) => setTimeout(r, 10));
    release();
    await Promise.all([firstFlush, teardownPromise]);

    const onDisk1 = JSON.parse(await adapter.read(`Slide Ink/${deckId}/slide-0001.json`)) as SlideInk;
    const onDisk2 = JSON.parse(await adapter.read(`Slide Ink/${deckId}/slide-0002.json`)) as SlideInk;
    expect([onDisk1.strokes.map((s) => s.id), onDisk2.strokes.map((s) => s.id)]).toEqual([[s1.id], [s2.id]]);
  });

  it("bug 3: failed save on close retains unsaved ink outside the view, retries, and shows one notice", async () => {
    const notices = (obsidianMock as unknown as { __notices: string[] }).__notices;
    notices.length = 0;

    const adapter = new MemoryStorageAdapter();
    adapter.failWrites = true;
    const { saveCoordinator, deckId, handleChange, teardown } = createTestView(adapter);
    const s1 = makeStroke({ id: "000000001-unsaved1", width: 2 });
    handleChange(1, { added: [s1], removed: [] });

    await teardown();
    expect(saveCoordinator.getPendingDeckInk(deckId).get(1)?.strokes.map((s) => s.id)).toEqual([s1.id]);

    await saveCoordinator.flushAll();
    expect(notices).toHaveLength(1);

    adapter.failWrites = false;
    await saveCoordinator.flushAll();
    const saved = JSON.parse(await adapter.read(`Slide Ink/${deckId}/slide-0001.json`)) as SlideInk;
    expect(saved.strokes.map((s) => s.id)).toEqual([s1.id]);
  });

  it("bug 4: two devices with the same strokes in different orders settle after one exchange with zero further writes", async () => {
    const sharedAdapter = new MemoryStorageAdapter();
    const deviceA = new InkStorage({ adapter: sharedAdapter, now: () => 1700000000000 });
    const deviceB = new InkStorage({ adapter: sharedAdapter, now: () => 1700000000000 });
    const deckId = "deadbeef01234567";
    const [sA, sB] = [makeStroke({ id: "000000001-deviceaa", width: 2 }), makeStroke({ id: "000000002-devicebb", width: 2 })];

    let memA = makeSlideInk(1, [sA, sB], { size: { width: 800, height: 600 } });
    let memB = makeSlideInk(1, [sB, sA], { size: { width: 800, height: 600 } });
    await sharedAdapter.write(`Slide Ink/${deckId}/slide-0001.json`, serializeSlideInk(memA));
    sharedAdapter.writeCount = 0;

    memB = (await deviceB.mergeExternalSlide(deckId, 1, memB, memB.size)).merged;
    const writesAfterFirst = sharedAdapter.writeCount;
    expect(writesAfterFirst).toBeLessThanOrEqual(1);

    memA = (await deviceA.mergeExternalSlide(deckId, 1, memA, memA.size)).merged;
    memB = (await deviceB.mergeExternalSlide(deckId, 1, memB, memB.size)).merged;
    memA = (await deviceA.mergeExternalSlide(deckId, 1, memA, memA.size)).merged;

    expect(sharedAdapter.writeCount).toBe(writesAfterFirst);
    expect(memA.strokes.map((s) => s.id)).toEqual([sA.id, sB.id]);
    expect(memB.strokes.map((s) => s.id)).toEqual([sA.id, sB.id]);
  });
});
