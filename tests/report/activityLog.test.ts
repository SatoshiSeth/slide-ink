import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { InkSaveCoordinator } from "../../src/deck/saveCoordinator";
import { InkStorage } from "../../src/deck/storage";
import {
  ActivityLog,
  MAX_ACTIVITY_EVENTS,
  STORAGE_KEY_ENABLED,
  STORAGE_KEY_EVENTS,
  STORAGE_KEY_SESSION,
  durationBucketForMs,
  sizeBucketForBytes,
  sourceKindFromExtension,
  type InkCounterSnapshot,
} from "../../src/report/activityLog";
import { makeSlideInk } from "../helpers/builders";
import { MemoryLocalStorage, MemoryStorageAdapter } from "../helpers/memoryAdapter";
import { ensureGlobalWindow } from "../helpers/obsidianMock";

beforeAll(ensureGlobalWindow);

const SESSION = { platform: "iPadOS", pluginVersion: "0.1.0", obsidianVersion: "1.16.0" } as const;
const ZERO_COUNTERS: InkCounterSnapshot = {
  lostUp: 0,
  orphanMove: 0,
  staleReleased: 0,
  strokeGaps: 0,
  slowFrames: 0,
  maxSlowFrameMs: 0,
  webglContextLost: 0,
  webglUnavailable: 0,
};

afterEach(() => vi.useRealTimers());

describe("ActivityLog", () => {
  it("keeps a ring buffer of at most 300 events", () => {
    let clock = 1000;
    const log = new ActivityLog({ storage: new MemoryLocalStorage(), now: () => (clock += 10), counterFlushMs: 0 });
    for (let i = 1; i <= 340; i++) {
      log.record({ type: "zoom_changed", zoom: 1, totalCanvasPixels: i, mountedSlides: 1 });
    }
    const events = log.getEvents();
    expect(events).toHaveLength(MAX_ACTIVITY_EVENTS);
    expect(events[0]).toMatchObject({ type: "zoom_changed", totalCanvasPixels: 41 });
    expect(events.at(-1)).toMatchObject({ type: "zoom_changed", totalCanvasPixels: 340 });
    log.dispose();
  });

  it("folds saves into once-a-minute summaries so 30 minutes of writing does not evict an earlier error", () => {
    vi.useFakeTimers();
    let now = 1_000_000;
    const log = new ActivityLog({ storage: new MemoryLocalStorage(), now: () => now, counterFlushMs: 60_000 });
    log.startSession(SESSION);

    const earlyError = new TypeError("Unexpected null canvas");
    earlyError.stack = "TypeError: Unexpected null canvas\n    at render (plugin:slide-ink:12:4)";
    log.recordError(earlyError, "plugin");

    for (let minute = 0; minute < 30; minute++) {
      for (let s = 0; s < 30; s++) {
        now += 2_000;
        log.recordSaveFinished(s === 15 ? 85 : 12);
      }
      vi.advanceTimersByTime(60_000);
    }

    const events = log.getEvents();
    expect(events.length).toBeLessThan(40);
    expect(events.some((e) => e.type === "error" && e.name === "TypeError")).toBe(true);
    const saveSummaries = events.filter((e) => e.type === "saves_summary");
    expect(saveSummaries).toHaveLength(30);
    expect(saveSummaries[0]).toMatchObject({ count: 30, slowestDurationBucket: "50-200ms" });
    log.dispose();
  });

  it("records only the first save failure in a retry streak and the eventual recovery count", async () => {
    const log = new ActivityLog({ storage: new MemoryLocalStorage(), counterFlushMs: 0 });
    const adapter = new MemoryStorageAdapter();
    adapter.failWrites = true;
    adapter.failWriteError = () => Object.assign(new Error("disk busy"), { code: "EBUSY" });
    const coord = new InkSaveCoordinator({
      storage: new InkStorage({ adapter }),
      retryDelayMs: 60_000,
      onSaveFinished: ({ durationMs, retriedAttempts }) => {
        if (retriedAttempts > 0) log.record({ type: "save_retried", attempt: retriedAttempts, ok: true });
        log.recordSaveFinished(durationMs);
      },
      onSaveAttemptFailed: ({ attempt, retrying, isFirstFailure, error }) => {
        if (!isFirstFailure) return;
        log.record({ type: "save_failed", attempt, retrying });
        log.recordError(error, "plugin");
      },
    });

    coord.markDirty("abcd1234abcd1234", "Deck.pdf", makeSlideInk(1, [], { size: { width: 720, height: 450 } }));
    await coord.flushAll();
    await coord.flushAll();
    await coord.flushAll();
    adapter.failWrites = false;
    await coord.flushAll();

    const events = log.getEvents();
    expect(events.filter((e) => e.type === "save_failed")).toHaveLength(1);
    expect(events.filter((e) => e.type === "error")).toHaveLength(1);
    const retries = events.filter((e) => e.type === "save_retried");
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({ ok: true });
    if (retries[0]?.type === "save_retried") expect(retries[0].attempt).toBeGreaterThanOrEqual(1);
    coord.dispose();
    log.dispose();
  });

  it("never writes while Pencil is down, throttles writes to at most every 10s, and flushes on background", () => {
    vi.useFakeTimers();
    const storage = new MemoryLocalStorage();
    let [now, pencilDown] = [100_000, true];
    const log = new ActivityLog({
      storage,
      isPencilActive: () => pencilDown,
      now: () => now,
      persistIntervalMs: 10_000,
      counterFlushMs: 0,
    });

    log.record({ type: "deck_changed_on_disk", reloaded: true });
    vi.advanceTimersByTime(5_000);
    expect(storage.eventWrites()).toBe(0);

    pencilDown = false;
    now += 2_000;
    vi.advanceTimersByTime(2_500);
    expect(storage.eventWrites()).toBe(1);

    log.record({ type: "deck_changed_on_disk", reloaded: true });
    now += 3_000;
    vi.advanceTimersByTime(3_000);
    expect(storage.eventWrites()).toBe(1);

    now += 7_500;
    vi.advanceTimersByTime(7_500);
    expect(storage.eventWrites()).toBe(2);

    log.record({ type: "deck_changed_on_disk", reloaded: true });
    now += 500;
    log.handleVisibilityChange(true);
    expect(storage.eventWrites()).toBe(3);
    log.dispose();
  });

  it("logs an unclean exit only when the previous session ended in foreground, not background or normal close", () => {
    const storage = new MemoryLocalStorage();
    storage.save(STORAGE_KEY_SESSION, { state: "foreground", startedAt: 10_000, updatedAt: 52_000 });

    const afterCrash = new ActivityLog({ storage, now: () => 90_000, counterFlushMs: 0 });
    afterCrash.startSession(SESSION);
    expect(afterCrash.getEvents().find((e) => e.type === "unclean_exit")).toMatchObject({
      type: "unclean_exit",
      foregroundSec: 42,
    });
    afterCrash.handleVisibilityChange(true);
    afterCrash.dispose();

    const afterBg = new ActivityLog({ storage, now: () => 150_000, counterFlushMs: 0 });
    afterBg.clear();
    afterBg.startSession(SESSION);
    expect(afterBg.getEvents().some((e) => e.type === "unclean_exit")).toBe(false);
    afterBg.handleUnload();

    const afterClose = new ActivityLog({ storage, now: () => 200_000, counterFlushMs: 0 });
    afterClose.clear();
    afterClose.startSession({ ...SESSION, platform: "macOS" });
    expect(afterClose.getEvents().some((e) => e.type === "unclean_exit")).toBe(false);
    afterClose.dispose();
  });

  it("collects Pencil recovery, slow frame, and WebGL counters per minute instead of per stroke", () => {
    vi.useFakeTimers();
    let counters: InkCounterSnapshot = {
      lostUp: 2,
      orphanMove: 1,
      staleReleased: 1,
      strokeGaps: 3,
      slowFrames: 4,
      maxSlowFrameMs: 28.4,
      webglContextLost: 2,
      webglUnavailable: 1,
    };
    const log = new ActivityLog({
      storage: new MemoryLocalStorage(),
      drainInkCounters: () => {
        const snap = { ...counters };
        counters = { ...ZERO_COUNTERS };
        return snap;
      },
      counterFlushMs: 60_000,
    });
    log.startSession(SESSION);
    vi.advanceTimersByTime(60_000);
    const events = log.getEvents();
    expect(events.find((e) => e.type === "pencil_recovery")).toMatchObject({
      lostUp: 2,
      orphanMove: 1,
      staleReleased: 1,
      strokeGaps: 3,
    });
    expect(events.find((e) => e.type === "slow_frames")).toMatchObject({ count: 4, maxMs: 28 });
    expect(events.find((e) => e.type === "gpu_status")).toMatchObject({
      webglContextLost: 2,
      webglUnavailable: 1,
    });
    log.dispose();
  });

  it("clears the log and stops recording when turned off", () => {
    const storage = new MemoryLocalStorage();
    const log = new ActivityLog({ storage, counterFlushMs: 0 });
    log.record({ type: "deck_changed_on_disk", reloaded: true });
    log.flushNow();
    expect(log.getEvents()).toHaveLength(1);
    expect(storage.load(STORAGE_KEY_EVENTS)).not.toBeNull();

    log.setEnabled(false);
    expect(log.isEnabled()).toBe(false);
    expect(log.getEvents()).toHaveLength(0);
    expect([storage.load(STORAGE_KEY_EVENTS), storage.load(STORAGE_KEY_SESSION), storage.load(STORAGE_KEY_ENABLED)]).toEqual([
      null,
      null,
      false,
    ]);

    log.record({ type: "deck_changed_on_disk", reloaded: true });
    expect(log.getEvents()).toHaveLength(0);
    log.dispose();
  });

  it("catches only Slide Ink errors from global listeners", () => {
    const log = new ActivityLog({ storage: new MemoryLocalStorage(), counterFlushMs: 0 });
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const fakeWindow = {
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(fn);
      },
      removeEventListener: (type: string, fn: (ev: unknown) => void) => listeners.get(type)?.delete(fn),
    } as unknown as Window;

    const detach = log.attachGlobalErrorHandlers(fakeWindow);
    const fire = (err: Error, filename: string) => {
      for (const fn of listeners.get("error") ?? []) fn({ error: err, filename, message: err.message });
    };
    fire(
      Object.assign(new Error("Other plugin crash in /Users/bob/Secret.pdf"), {
        stack: "Error: Other\n    at run (plugin:dataview:10:1)",
      }),
      "plugin:dataview",
    );
    expect(log.getEvents()).toHaveLength(0);

    fire(
      Object.assign(new Error("ENOENT: Could not open My Secret Deck"), {
        stack: "Error: ENOENT\n    at loadPdfDeck (plugin:slide-ink:210:15)",
      }),
      "plugin:slide-ink",
    );
    const events = log.getEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", code: "ENOENT", message: "" });
    if (events[0]?.type === "error") expect(events[0].stack).toContain("plugin:slide-ink:210:15");
    detach();
    log.dispose();
  });

  it("buckets sizes, durations, and source extensions cleanly", () => {
    const MB = 1024 * 1024;
    expect([100_000, 3 * MB, 12 * MB, 30 * MB, 90 * MB].map(sizeBucketForBytes)).toEqual([
      "<1MB",
      "1-5MB",
      "5-20MB",
      "20-50MB",
      ">50MB",
    ]);
    expect([5, 25, 120, 600, 1500].map(durationBucketForMs)).toEqual([
      "<10ms",
      "10-50ms",
      "50-200ms",
      "200-1000ms",
      ">1000ms",
    ]);
    expect([".PDF", "pptx", "key", "txt"].map(sourceKindFromExtension)).toEqual(["pdf", "pptx", "key", "other"]);
  });
});
