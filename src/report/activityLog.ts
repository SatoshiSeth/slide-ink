import type { App } from "obsidian";
import type { PageStyle } from "../deck/types";
import { isFiniteNumber } from "../util/numbers";
import { isSlideInkError, sanitizeError } from "./sanitize";

export const MAX_ACTIVITY_EVENTS = 300;
export const PERSIST_MIN_INTERVAL_MS = 10_000;
export const PENCIL_COUNTER_FLUSH_MS = 60_000;

export const STORAGE_KEY_EVENTS = "slide-ink:activity-log";
export const STORAGE_KEY_ENABLED = "slide-ink:activity-log-enabled";
export const STORAGE_KEY_SESSION = "slide-ink:session-state";

export type PlatformKind = "iPadOS" | "iOS" | "macOS" | "Android" | "Desktop" | "Mobile" | "Unknown";
export type DeckSourceKind = "pdf" | "pptx" | "ppt" | "odp" | "key" | "other";
export type SizeBucket = "<1MB" | "1-5MB" | "5-20MB" | "20-50MB" | ">50MB";
export type DurationBucket = "<10ms" | "10-50ms" | "50-200ms" | "200-1000ms" | ">1000ms";
export type ErrorSource = "window" | "rejection" | "plugin";

export type PdfInkSkipReason =
  | "encrypted"
  | "signed"
  | "damaged"
  | "read_only"
  | "large_declined"
  | "original_changed"
  | "changed_during_write"
  | "backup_failed";

export type ConvertErrorCode = "password" | "damaged" | "read_only" | "write_failed" | "convert_failed";

export type ActivityEventPayload =
  | { type: "session_start"; platform: PlatformKind; pluginVersion: string; obsidianVersion: string }
  | { type: "unclean_exit"; foregroundSec: number }
  | {
      type: "deck_opened";
      sourceKind: DeckSourceKind;
      slides: number;
      sizeBucket: SizeBucket;
      loadMs: number;
    }
  | { type: "saves_summary"; count: number; slowestDurationBucket: DurationBucket }
  | { type: "save_failed"; attempt: number; retrying: boolean }
  | { type: "save_retried"; attempt: number; ok: boolean }
  | { type: "external_merge"; strokes: number; changed: boolean }
  | { type: "conflict_copy_merged"; copies: number; strokes: number }
  | { type: "corrupt_ink_quarantined"; isConflict: boolean }
  | { type: "deck_changed_on_disk"; reloaded: boolean }
  | { type: "ink_carried_over"; carried: boolean; slides: number }
  | { type: "pencil_recovery"; lostUp: number; orphanMove: number; staleReleased: number; strokeGaps: number }
  | { type: "zoom_changed"; zoom: number; totalCanvasPixels: number; mountedSlides: number }
  | { type: "slow_frames"; count: number; maxMs: number }
  | { type: "gpu_status"; webglContextLost: number; webglUnavailable: number }
  | {
      type: "export_result";
      ok: boolean;
      slides: number;
      durationBucket: DurationBucket;
      format?: "pdf" | "pptx";
      mode?: "annotated" | "pictures";
      strokes?: number;
    }
  | { type: "import_result"; ok: boolean; source: "google_slides" }
  | { type: "deck_created"; style: PageStyle; pages: number }
  | { type: "slide_inserted"; where: "start" | "middle" | "end"; deckKind: "new_deck" | DeckSourceKind }
  | { type: "duplicate_deck_forked"; forked: boolean; slides: number }
  | {
      type: "pdf_ink_written";
      action: "write" | "remove";
      slides: number;
      strokes: number;
      sizeBucket: SizeBucket;
      durationBucket: DurationBucket;
    }
  | { type: "pdf_ink_skipped"; reason: PdfInkSkipReason }
  | { type: "pdf_ink_recovered"; sizeBucket: SizeBucket }
  | {
      type: "pptx_converted";
      ok: boolean;
      durationMs: number;
      slides: number;
      sourceKb: number;
      pdfKb?: number;
      warnings?: number;
      errorCode?: ConvertErrorCode;
    }
  | { type: "present_session"; mode: "single" | "dual"; slides: number; viewed: number; durationSec: number }
  | { type: "error"; source: ErrorSource; name: string; code?: string; message: string; stack: string };

export type ActivityEvent = ActivityEventPayload & { t: number };

export interface InkCounterSnapshot {
  lostUp: number;
  orphanMove: number;
  staleReleased: number;
  strokeGaps: number;
  slowFrames: number;
  maxSlowFrameMs: number;
  webglContextLost?: number;
  webglUnavailable?: number;
}

export interface SessionMarker {
  state: "foreground" | "background" | "closed";
  startedAt: number;
  updatedAt: number;
}

export interface LocalStorageAdapter {
  load(key: string): unknown;
  save(key: string, data: unknown): void;
}

export interface ActivityLogOptions {
  storage: LocalStorageAdapter;
  isPencilActive?: () => boolean;
  drainInkCounters?: () => InkCounterSnapshot;
  now?: () => number;
  maxEvents?: number;
  persistIntervalMs?: number;
  counterFlushMs?: number;
}

const SIZE_BUCKETS: ReadonlyArray<readonly [number, SizeBucket]> = [
  [1, "<1MB"],
  [5, "1-5MB"],
  [20, "5-20MB"],
  [50, "20-50MB"],
];

const DURATION_BUCKETS: ReadonlyArray<readonly [number, DurationBucket]> = [
  [10, "<10ms"],
  [50, "10-50ms"],
  [200, "50-200ms"],
  [1000, "200-1000ms"],
];

const DECK_SOURCE_KINDS = new Set<DeckSourceKind>(["pdf", "pptx", "ppt", "odp", "key"]);
const SESSION_STATES = new Set<SessionMarker["state"]>(["foreground", "background", "closed"]);

function pickBucket<T>(value: number, steps: ReadonlyArray<readonly [number, T]>, fallback: T): T {
  for (const [limit, label] of steps) {
    if (value < limit) return label;
  }
  return fallback;
}

export function sizeBucketForBytes(bytes: number): SizeBucket {
  return pickBucket(Math.max(0, bytes) / (1024 * 1024), SIZE_BUCKETS, ">50MB");
}

export function durationBucketForMs(ms: number): DurationBucket {
  return pickBucket(ms, DURATION_BUCKETS, ">1000ms");
}

export function sourceKindFromExtension(ext: string): DeckSourceKind {
  const lower = ext.trim().toLowerCase().replace(/^\./, "") as DeckSourceKind;
  return DECK_SOURCE_KINDS.has(lower) ? lower : "other";
}

function sanitizeVersion(raw: string): string {
  return /(\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.]+)?)/.exec(raw)?.[1] ?? "unknown";
}

export function createObsidianLocalStorage(app: App): LocalStorageAdapter {
  const typedApp = app as unknown as {
    loadLocalStorage?: (key: string) => unknown;
    saveLocalStorage?: (key: string, data: unknown) => void;
  };
  const webStorage = (): Storage | undefined =>
    typeof window !== "undefined" ? window.localStorage : undefined;

  return {
    load(key) {
      try {
        if (typeof typedApp.loadLocalStorage === "function") return typedApp.loadLocalStorage(key);
        const raw = webStorage()?.getItem(key);
        return raw ? (JSON.parse(raw) as unknown) : null;
      } catch {
        return null;
      }
    },
    save(key, data) {
      try {
        if (typeof typedApp.saveLocalStorage === "function") {
          typedApp.saveLocalStorage(key, data);
          return;
        }
        const store = webStorage();
        if (!store) return;
        if (data === null) store.removeItem(key);
        else store.setItem(key, JSON.stringify(data));
      } catch {
        void 0;
      }
    },
  };
}

function isStoredEvent(value: unknown): value is ActivityEvent {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  return isFiniteNumber(obj.t) && typeof obj.type === "string";
}

function parseSessionMarker(raw: unknown): SessionMarker | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { state, startedAt, updatedAt } = raw as Record<string, unknown>;
  if (
    !SESSION_STATES.has(state as SessionMarker["state"]) ||
    typeof startedAt !== "number" ||
    typeof updatedAt !== "number"
  ) {
    return null;
  }
  return { state: state as SessionMarker["state"], startedAt, updatedAt };
}

export class ActivityLog {
  private readonly storage: LocalStorageAdapter;
  private readonly now: () => number;
  private readonly maxEvents: number;
  private readonly persistIntervalMs: number;
  private readonly counterFlushMs: number;

  private enabled = true;
  private events: ActivityEvent[] = [];
  private dirty = false;
  private lastPersistAt = -Infinity;
  private persistTimer: number | null = null;
  private counterTimer: number | null = null;
  private sessionStartedAt = 0;
  private sessionState: SessionMarker["state"] = "foreground";
  private saveSummaryCount = 0;
  private saveSummarySlowestMs = 0;
  private disposed = false;

  constructor(private readonly options: ActivityLogOptions) {
    this.storage = options.storage;
    this.now = options.now ?? (() => Date.now());
    this.maxEvents = options.maxEvents ?? MAX_ACTIVITY_EVENTS;
    this.persistIntervalMs = options.persistIntervalMs ?? PERSIST_MIN_INTERVAL_MS;
    this.counterFlushMs = options.counterFlushMs ?? PENCIL_COUNTER_FLUSH_MS;

    this.enabled = this.storage.load(STORAGE_KEY_ENABLED) !== false;
    if (this.enabled) {
      const rawEvents = this.storage.load(STORAGE_KEY_EVENTS);
      if (Array.isArray(rawEvents)) this.events = rawEvents.filter(isStoredEvent).slice(-this.maxEvents);
    }
  }

  private isPencilActive(): boolean {
    return this.options.isPencilActive?.() ?? false;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(nextEnabled: boolean): void {
    this.enabled = nextEnabled;
    this.storage.save(STORAGE_KEY_ENABLED, nextEnabled);
    if (!nextEnabled) {
      this.clear();
      this.storage.save(STORAGE_KEY_SESSION, null);
      return;
    }
    const now = this.now();
    this.sessionStartedAt = now;
    const hidden = typeof activeDocument !== "undefined" && activeDocument.visibilityState === "hidden";
    this.writeSessionMarker(hidden ? "background" : "foreground", now);
  }

  clear(): void {
    this.events = [];
    this.dirty = false;
    this.saveSummaryCount = 0;
    this.saveSummarySlowestMs = 0;
    this.cancelPersistTimer();
    this.options.drainInkCounters?.();
    this.storage.save(STORAGE_KEY_EVENTS, null);
  }

  getEvents(): readonly ActivityEvent[] {
    if (this.enabled && !this.isPencilActive()) this.collectInkCounters();
    return this.events.slice();
  }

  startSession(info: {
    platform: PlatformKind;
    pluginVersion: string;
    obsidianVersion: string;
    initiallyHidden?: boolean;
  }): void {
    const now = this.now();
    this.sessionStartedAt = now;

    if (this.enabled) {
      const prev = parseSessionMarker(this.storage.load(STORAGE_KEY_SESSION));
      if (prev?.state === "foreground") {
        const foregroundSec = Math.max(
          0,
          Math.round((Math.max(prev.updatedAt, prev.startedAt) - prev.startedAt) / 1000),
        );
        this.record({ type: "unclean_exit", foregroundSec });
      }
      this.writeSessionMarker(info.initiallyHidden ? "background" : "foreground", now);
      this.record({
        type: "session_start",
        platform: info.platform,
        pluginVersion: sanitizeVersion(info.pluginVersion),
        obsidianVersion: sanitizeVersion(info.obsidianVersion),
      });
    }

    if (this.counterTimer === null && this.counterFlushMs > 0 && !this.disposed) {
      this.counterTimer = window.setInterval(() => {
        if (!this.disposed && this.enabled && !this.isPencilActive()) {
          this.collectInkCounters();
        }
      }, this.counterFlushMs);
    }
  }

  record(payload: ActivityEventPayload): void {
    if (!this.enabled || this.disposed) return;
    this.events.push({ ...payload, t: Math.round(this.now()) });
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
    this.dirty = true;
    this.schedulePersist();
  }

  recordSaveFinished(durationMs: number): void {
    if (!this.enabled || this.disposed) return;
    this.saveSummaryCount++;
    if (durationMs > this.saveSummarySlowestMs) this.saveSummarySlowestMs = durationMs;
  }

  recordError(error: unknown, source: ErrorSource = "plugin", filename?: string): boolean {
    if (!this.enabled || this.disposed) return false;
    if (source !== "plugin" && !isSlideInkError(error, filename)) return false;
    this.record({ type: "error", source, ...sanitizeError(error, filename) });
    return true;
  }

  collectInkCounters(): void {
    if (!this.enabled || this.disposed) return;
    if (this.saveSummaryCount > 0) {
      const count = this.saveSummaryCount;
      const slowestDurationBucket = durationBucketForMs(this.saveSummarySlowestMs);
      this.saveSummaryCount = 0;
      this.saveSummarySlowestMs = 0;
      this.record({ type: "saves_summary", count, slowestDurationBucket });
    }
    if (!this.options.drainInkCounters) return;
    const {
      lostUp,
      orphanMove,
      staleReleased,
      strokeGaps,
      slowFrames,
      maxSlowFrameMs,
      webglContextLost = 0,
      webglUnavailable = 0,
    } = this.options.drainInkCounters();
    if (lostUp > 0 || orphanMove > 0 || staleReleased > 0 || strokeGaps > 0) {
      this.record({ type: "pencil_recovery", lostUp, orphanMove, staleReleased, strokeGaps });
    }
    if (slowFrames > 0) {
      this.record({ type: "slow_frames", count: slowFrames, maxMs: Math.round(maxSlowFrameMs) });
    }
    if (webglContextLost > 0 || webglUnavailable > 0) {
      this.record({ type: "gpu_status", webglContextLost, webglUnavailable });
    }
  }

  handleVisibilityChange(hidden: boolean): void {
    if (this.disposed || !this.enabled) return;
    const now = this.now();
    if (hidden) {
      this.flushSessionState("background", now);
      return;
    }
    this.sessionStartedAt = now;
    if (!this.isPencilActive()) this.writeSessionMarker("foreground", now);
  }

  handlePageHide(): void {
    if (!this.disposed && this.enabled) this.flushSessionState("background");
  }

  handleUnload(): void {
    if (this.disposed) return;
    if (this.enabled) this.flushSessionState("closed");
    this.dispose();
  }

  flushNow(): void {
    this.cancelPersistTimer();
    if (!this.enabled || !this.dirty) return;
    this.writeEventsToStorage();
  }

  attachGlobalErrorHandlers(target: Window): () => void {
    const onError = (event: ErrorEvent): void => {
      const err: unknown = event.error;
      const candidate = err ?? (event.message ? new Error(event.message) : null);
      this.recordError(candidate, "window", event.filename || undefined);
    };
    const onRejection = (event: PromiseRejectionEvent): void => {
      this.recordError(event.reason, "rejection");
    };
    target.addEventListener("error", onError);
    target.addEventListener("unhandledrejection", onRejection);
    return () => {
      target.removeEventListener("error", onError);
      target.removeEventListener("unhandledrejection", onRejection);
    };
  }

  dispose(): void {
    this.disposed = true;
    this.cancelPersistTimer();
    if (this.counterTimer !== null) {
      window.clearInterval(this.counterTimer);
      this.counterTimer = null;
    }
  }

  private flushSessionState(state: SessionMarker["state"], now = this.now()): void {
    this.collectInkCounters();
    this.writeSessionMarker(state, now);
    this.flushNow();
  }

  private writeSessionMarker(state: SessionMarker["state"], now: number): void {
    this.sessionState = state;
    this.storage.save(STORAGE_KEY_SESSION, {
      state,
      startedAt: this.sessionStartedAt || now,
      updatedAt: now,
    } satisfies SessionMarker);
  }

  private cancelPersistTimer(): void {
    if (this.persistTimer !== null) {
      window.clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
  }

  private schedulePersist(): void {
    if (this.persistTimer !== null || this.disposed || !this.enabled) return;
    const elapsed = this.now() - this.lastPersistAt;
    const delay = elapsed >= this.persistIntervalMs ? 0 : Math.max(100, this.persistIntervalMs - elapsed);

    this.persistTimer = window.setTimeout(() => {
      this.persistTimer = null;
      if (this.disposed || !this.enabled || !this.dirty) return;
      if (this.isPencilActive()) {
        this.persistTimer = window.setTimeout(() => {
          this.persistTimer = null;
          this.schedulePersist();
        }, 2000);
        return;
      }
      this.writeEventsToStorage();
    }, delay);
  }

  private writeEventsToStorage(): void {
    const now = this.now();
    this.storage.save(STORAGE_KEY_EVENTS, this.events);
    this.dirty = false;
    this.lastPersistAt = now;
    if (this.sessionState === "foreground") this.writeSessionMarker("foreground", now);
  }
}
