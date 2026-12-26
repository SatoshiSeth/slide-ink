import type { SlideInk } from "../contracts";
import { mergeSlideInk, slideInkEquals } from "./merge";
import type { InkStorage } from "./storage";

export interface SlideSavedEvent {
  deckId: string;
  slide: number;
  savedInk: SlideInk;
}

export interface SaveFinishedEvent {
  durationMs: number;
  strokeCount: number;
  retriedAttempts: number;
}

export interface SaveAttemptFailedEvent {
  attempt: number;
  retrying: boolean;
  isFirstFailure: boolean;
  error: unknown;
}

export interface SaveCoordinatorOptions {
  storage: InkStorage;
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
  onSaveError?: (error: unknown) => void;
  onSlideSaved?: (event: SlideSavedEvent) => void;
  onSaveFinished?: (event: SaveFinishedEvent) => void;
  onSaveAttemptFailed?: (event: SaveAttemptFailedEvent) => void;
}

interface PendingEntry {
  key: string;
  deckId: string;
  deckPath: string;
  sourcePath?: string;
  slide: number;
  ink: SlideInk;
  dirty: boolean;
  version: number;
}

const DEFAULT_RETRY_DELAY_MS = 2000;
const DEFAULT_MAX_RETRY_DELAY_MS = 30000;

export class InkSaveCoordinator {
  private readonly options: SaveCoordinatorOptions;
  private readonly listeners = new Set<(event: SlideSavedEvent) => void>();
  private readonly pending = new Map<string, PendingEntry>();
  private flushChain: Promise<void> = Promise.resolve();
  private retryTimer: number | null = null;
  private retryAttempts = 0;
  private errorNotified = false;
  private disposed = false;

  constructor(options: SaveCoordinatorOptions) {
    this.options = options;
  }

  subscribe(listener: (event: SlideSavedEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  markDirty(deckId: string, deckPath: string, slideInk: SlideInk, sourcePath?: string): void {
    const key = `${deckId}:${slideInk.slide}`;
    const existing = this.pending.get(key);
    if (existing) {
      existing.deckPath = deckPath;
      existing.sourcePath = sourcePath;
      existing.ink = mergeSlideInk(existing.ink, slideInk);
      existing.dirty = true;
      existing.version++;
    } else {
      this.pending.set(key, {
        key,
        deckId,
        deckPath,
        sourcePath,
        slide: slideInk.slide,
        ink: slideInk,
        dirty: true,
        version: 1,
      });
    }
  }

  getPendingDeckInk(deckId: string): Map<number, SlideInk> {
    const result = new Map<number, SlideInk>();
    for (const entry of this.pending.values()) {
      if (entry.deckId === deckId) result.set(entry.slide, entry.ink);
    }
    return result;
  }

  hasPending(deckId?: string): boolean {
    if (!deckId) return this.pending.size > 0;
    for (const entry of this.pending.values()) {
      if (entry.deckId === deckId) return true;
    }
    return false;
  }

  flushDeck(deckId: string): Promise<void> {
    return this.enqueueFlush(deckId);
  }

  flushAll(): Promise<void> {
    return this.enqueueFlush(undefined);
  }

  dispose(): void {
    this.disposed = true;
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private enqueueFlush(deckId: string | undefined): Promise<void> {
    const next = this.flushChain.catch(() => undefined).then(() => this.runFlushPass(deckId));
    this.flushChain = next;
    return next;
  }

  private async runFlushPass(filterDeckId: string | undefined): Promise<void> {
    const failedThisPass = new Set<string>();
    let hadFailure = false;

    while (true) {
      const snapshots: PendingEntry[] = [];
      for (const entry of this.pending.values()) {
        if (filterDeckId !== undefined && entry.deckId !== filterDeckId) continue;
        if (!entry.dirty || failedThisPass.has(entry.key)) continue;
        snapshots.push({ ...entry });
      }
      if (snapshots.length === 0) break;

      for (const snap of snapshots) {
        const saveStart = performance.now();
        try {
          const savedInk = await this.options.storage.saveSlideInk(
            snap.deckId,
            snap.deckPath,
            snap.ink,
            snap.sourcePath,
          );
          const durationMs = performance.now() - saveStart;
          const current = this.pending.get(snap.key);
          if (current) {
            if (current.version === snap.version) {
              this.pending.delete(snap.key);
            } else {
              current.ink = mergeSlideInk(current.ink, savedInk);
              current.dirty = !slideInkEquals(current.ink, savedInk);
              if (!current.dirty) this.pending.delete(snap.key);
            }
          }
          const retriedAttempts = this.retryAttempts;
          this.retryAttempts = 0;
          this.errorNotified = false;
          this.options.onSaveFinished?.({
            durationMs,
            strokeCount: savedInk.strokes.length,
            retriedAttempts,
          });
          const event: SlideSavedEvent = { deckId: snap.deckId, slide: snap.slide, savedInk };
          this.options.onSlideSaved?.(event);
          for (const listener of this.listeners) listener(event);
        } catch (error) {
          failedThisPass.add(snap.key);
          hadFailure = true;
          const current = this.pending.get(snap.key);
          if (current) current.dirty = true;
          const isFirstFailure = !this.errorNotified;
          this.options.onSaveAttemptFailed?.({
            attempt: this.retryAttempts + 1,
            retrying: !this.disposed,
            isFirstFailure,
            error,
          });
          if (isFirstFailure) {
            this.errorNotified = true;
            this.options.onSaveError?.(error);
          }
        }
      }
    }

    if (hadFailure) {
      this.scheduleRetry();
    } else if (this.pending.size === 0 && this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleRetry(): void {
    if (this.disposed || this.retryTimer !== null) return;
    const retryDelayMs = this.options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    const maxRetryDelayMs = this.options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
    const delay = Math.min(maxRetryDelayMs, retryDelayMs * Math.pow(2, Math.min(this.retryAttempts, 5)));
    this.retryAttempts++;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      if (!this.disposed && this.pending.size > 0) void this.flushAll();
    }, delay);
  }
}

const SAVE_DEBOUNCE_MS = 800;
const SAVE_MAX_WAIT_MS = 10_000;

export function computeSaveDelay(unsavedSince: number, now: number): number {
  return now - unsavedSince >= SAVE_MAX_WAIT_MS ? 0 : SAVE_DEBOUNCE_MS;
}
