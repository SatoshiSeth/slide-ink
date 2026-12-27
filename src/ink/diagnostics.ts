import type { ActiveTool, InkTool, SlideRect, SlideSize, Stroke, ToolStyle } from "../contracts";
import {
  createInkSurfaceInternal,
  type DiagnosticsObserver,
  type InkDrawMode,
  type InternalInkSurface,
} from "./surface";
import { createElIn } from "../util/createElIn";

export interface PencilTestOptions {
  onSave?: (report: string) => void | Promise<void>;
  platform?: string;
}

export interface CountDistribution {
  min: number;
  median: number;
  p95: number;
  max: number;
  avg: number;
  totalMoves: number;
}

export interface RawSampleRecord {
  x: number;
  y: number;
  pressure: number;
  t: number;
  tiltX: number;
  tiltY: number;
  coalescedIndex: number;
}

export interface RawStrokeRecord {
  id: string;
  tool: InkTool;
  color: string;
  width: number;
  pressure: boolean;
  pointerType: string;
  drawMode: InkDrawMode;
  samples: RawSampleRecord[];
}

export interface DiagnosticsSnapshot {
  drawMode: InkDrawMode;
  eventsPerSecond: number;
  framesPerSecond: number;
  handlerMedianMs: number;
  handlerP95Ms: number;
  handlerMaxMs: number;
  wetFrameMedianMs: number;
  wetFrameP95Ms: number;
  wetFrameMaxMs: number;
  finishStrokeP95Ms: number;
  finishStrokeMaxMs: number;
  inputToFrameMedianMs: number;
  inputToFrameP95Ms: number;
  inputToFrameMaxMs: number;
  rafInputToDrawMedianMs: number;
  rafInputToDrawP95Ms: number;
  rafInputToDrawMaxMs: number;
  rafDrawCount: number;
  directInputToDrawMedianMs: number;
  directInputToDrawP95Ms: number;
  directInputToDrawMaxMs: number;
  directDrawCount: number;
  hasCoalescedEvents: boolean;
  hasPredictedEvents: boolean;
  coalescedPerMove: CountDistribution;
  predictedPerMove: CountDistribution;
  suspectedLostStrokes: number;
  unmatchedStylusTouches: number;
  unmatchedPenDowns: number;
  strokeGapsOver100ms: number;
  recoveredStalePointerDowns: number;
  recoveredOrphanMoves: number;
  totalHandlerCalls: number;
  totalWetFrames: number;
  totalFinishedStrokes: number;
  strokeCount: number;
}

export interface PencilTestController {
  surface: InternalInkSurface;
  collector: DiagnosticsCollector;
  setStrokes(strokes: Stroke[]): void;
  getStrokes(): Stroke[];
  setTool(tool: ActiveTool, style: ToolStyle): void;
  setDrawMode(mode: InkDrawMode): void;
  setViewport(visible: SlideRect | null): void;
  getSnapshot(): DiagnosticsSnapshot;
  buildReportJson(): string;
  resetStats(): void;
  refreshDisplay(): void;
  destroy(): void;
}

const RING_CAPACITY = 4096;
const PAIR_WINDOW_MS = 100;
const RATE_WINDOW_MS = 1000;
const RAW_SAMPLE_STRIDE = 7;
const DEFAULT_SLIDE_SIZE: SlideSize = { width: 960, height: 540 };

class NumericRing {
  private readonly data: Float64Array;
  private write = 0;
  count = 0;
  private sum = 0;
  totalSeen = 0;

  constructor(capacity = RING_CAPACITY) {
    this.data = new Float64Array(capacity);
  }

  push(value: number): void {
    this.data[this.write] = value;
    this.write = (this.write + 1) % this.data.length;
    if (this.count < this.data.length) this.count++;
    this.sum += value;
    this.totalSeen++;
  }

  clear(): void {
    this.write = 0;
    this.count = 0;
    this.sum = 0;
    this.totalSeen = 0;
  }

  stats() {
    if (this.count === 0) return { min: 0, median: 0, p95: 0, max: 0, avg: 0 };
    const copy = new Float64Array(this.count);
    const len = this.data.length;
    const start = this.count < len ? 0 : this.write;
    for (let i = 0; i < this.count; i++) copy[i] = this.data[(start + i) % len]!;
    copy.sort();
    const last = this.count - 1;
    return {
      min: copy[0]!,
      median: copy[Math.floor(last * 0.5)]!,
      p95: copy[Math.min(last, Math.floor(last * 0.95))]!,
      max: copy[last]!,
      avg: this.totalSeen > 0 ? this.sum / this.totalSeen : 0,
    };
  }

  rate(): number {
    if (this.count < 2) return 0;
    const len = this.data.length;
    const latestIdx = (this.write - 1 + len) % len;
    const latestTs = this.data[latestIdx]!;
    const cutoff = latestTs - RATE_WINDOW_MS;
    let inWindow = 0;
    let earliest = latestTs;
    for (let i = 0; i < this.count; i++) {
      const ts = this.data[(latestIdx - i + len) % len]!;
      if (ts < cutoff) break;
      earliest = ts;
      inWindow++;
    }
    return (inWindow / Math.max(16, latestTs - earliest)) * 1000;
  }
}

class PendingTimes {
  private readonly data = new Float64Array(64);
  private count = 0;

  clear(): void {
    this.count = 0;
  }

  push(t: number): void {
    if (this.count < this.data.length) this.data[this.count++] = t;
  }

  match(t: number): boolean {
    for (let i = 0; i < this.count; i++) {
      if (Math.abs(t - this.data[i]!) <= PAIR_WINDOW_MS) {
        this.data[i] = this.data[--this.count]!;
        return true;
      }
    }
    return false;
  }

  expire(nowMs: number): number {
    let expired = 0;
    for (let i = 0; i < this.count; ) {
      if (nowMs - this.data[i]! > PAIR_WINDOW_MS) {
        this.data[i] = this.data[--this.count]!;
        expired++;
      } else {
        i++;
      }
    }
    return expired;
  }
}

export class DiagnosticsCollector implements DiagnosticsObserver {
  private readonly handlerMs = new NumericRing();
  private readonly wetFrameMs = new NumericRing();
  private readonly finishMs = new NumericRing(1024);
  private readonly rafDelayMs = new NumericRing();
  private readonly directDelayMs = new NumericRing();
  private readonly coalescedCounts = new NumericRing();
  private readonly predictedCounts = new NumericRing();
  private readonly eventTs = new NumericRing();
  private readonly frameTs = new NumericRing();
  private readonly pendingStylus = new PendingTimes();
  private readonly pendingPen = new PendingTimes();
  private readonly resettable = [
    this.handlerMs,
    this.wetFrameMs,
    this.finishMs,
    this.rafDelayMs,
    this.directDelayMs,
    this.coalescedCounts,
    this.predictedCounts,
    this.eventTs,
    this.frameTs,
    this.pendingStylus,
    this.pendingPen,
  ];

  private hasCoalescedEvents =
    typeof PointerEvent !== "undefined" &&
    typeof PointerEvent.prototype.getCoalescedEvents === "function";
  private hasPredictedEvents =
    typeof PointerEvent !== "undefined" &&
    typeof PointerEvent.prototype.getPredictedEvents === "function";

  private currentDrawMode: InkDrawMode = "raf";
  private counts = {
    unmatchedStylusTouches: 0,
    unmatchedPenDowns: 0,
    strokeGapsOver100ms: 0,
    recoveredStalePointerDowns: 0,
    recoveredOrphanMoves: 0,
    totalHandlerCalls: 0,
    totalWetFrames: 0,
    totalFinishedStrokes: 0,
  };
  private strokeActive = false;
  private onIdleUpdate: (() => void) | null = null;

  private rawBuffer = new Float64Array(4096 * RAW_SAMPLE_STRIDE);
  private rawCount = 0;
  private activeRawMeta: Omit<RawStrokeRecord, "id" | "samples"> | null = null;
  private rawStrokes: RawStrokeRecord[] = [];

  setDrawMode(mode: InkDrawMode): void {
    this.currentDrawMode = mode;
  }

  setIdleUpdateCallback(cb: (() => void) | null): void {
    this.onIdleUpdate = cb;
  }

  isStrokeActive(): boolean {
    return this.strokeActive;
  }

  reset(): void {
    for (const r of this.resettable) r.clear();
    this.counts = {
      unmatchedStylusTouches: 0,
      unmatchedPenDowns: 0,
      strokeGapsOver100ms: 0,
      recoveredStalePointerDowns: 0,
      recoveredOrphanMoves: 0,
      totalHandlerCalls: 0,
      totalWetFrames: 0,
      totalFinishedStrokes: 0,
    };
    this.rawCount = 0;
    this.activeRawMeta = null;
    this.rawStrokes = [];
  }

  getRawStrokes(): RawStrokeRecord[] {
    return this.rawStrokes;
  }

  onPointerHandler(
    durationMs: number,
    sampleCount: number,
    isMove: boolean,
    _eventTimeStamp: number,
    nowMs: number,
    coalescedCount: number,
    predictedCount: number,
    hasCoalescedMethod: boolean,
    hasPredictedMethod: boolean
  ): void {
    this.counts.totalHandlerCalls++;
    this.handlerMs.push(Math.max(0, durationMs));
    if (hasCoalescedMethod) this.hasCoalescedEvents = true;
    if (hasPredictedMethod) this.hasPredictedEvents = true;
    if (isMove) {
      this.coalescedCounts.push(coalescedCount);
      this.predictedCounts.push(predictedCount);
    }
    for (let i = 0, n = Math.max(1, sampleCount); i < n; i++) this.eventTs.push(nowMs);
  }

  onWetFrame(
    durationMs: number,
    frameNowMs: number,
    latestInputTimeStamp: number,
    drawMode: InkDrawMode
  ): void {
    this.counts.totalWetFrames++;
    this.wetFrameMs.push(Math.max(0, durationMs));
    this.frameTs.push(frameNowMs);
    if (latestInputTimeStamp >= 0) {
      const delay = Math.max(0, frameNowMs - latestInputTimeStamp);
      if (delay < 2000) {
        (drawMode === "direct" ? this.directDelayMs : this.rafDelayMs).push(delay);
      }
    }
  }

  onFinishStroke(durationMs: number): void {
    this.counts.totalFinishedStrokes++;
    this.finishMs.push(Math.max(0, durationMs));
  }

  onStylusTouchStart(nowMs: number): void {
    if (!this.pendingPen.match(nowMs)) this.pendingStylus.push(nowMs);
  }

  onPenPointerDown(nowMs: number): void {
    if (!this.pendingStylus.match(nowMs)) this.pendingPen.push(nowMs);
  }

  onStrokeGap(): void {
    this.counts.strokeGapsOver100ms++;
  }

  onRecoveredStalePointerDown(): void {
    this.counts.recoveredStalePointerDowns++;
  }

  onRecoveredOrphanMove(): void {
    this.counts.recoveredOrphanMoves++;
  }

  onRawStrokeStart(
    tool: InkTool,
    color: string,
    width: number,
    pressure: boolean,
    pointerType: string,
    drawMode: InkDrawMode
  ): void {
    this.rawCount = 0;
    this.activeRawMeta = { tool, color, width, pressure, pointerType, drawMode };
  }

  onRawSample(
    x: number,
    y: number,
    pressure: number,
    t: number,
    tiltX: number,
    tiltY: number,
    coalescedIndex: number
  ): void {
    const needed = (this.rawCount + 1) * RAW_SAMPLE_STRIDE;
    if (needed > this.rawBuffer.length) {
      let nextLen = this.rawBuffer.length;
      while (nextLen < needed) nextLen *= 2;
      const copy = new Float64Array(nextLen);
      copy.set(this.rawBuffer);
      this.rawBuffer = copy;
    }
    const base = this.rawCount * RAW_SAMPLE_STRIDE;
    this.rawBuffer[base] = x;
    this.rawBuffer[base + 1] = y;
    this.rawBuffer[base + 2] = pressure;
    this.rawBuffer[base + 3] = t;
    this.rawBuffer[base + 4] = tiltX;
    this.rawBuffer[base + 5] = tiltY;
    this.rawBuffer[base + 6] = coalescedIndex;
    this.rawCount++;
  }

  onRawStrokeEnd(strokeId: string): void {
    if (this.activeRawMeta && this.rawCount > 0) {
      const samples: RawSampleRecord[] = new Array<RawSampleRecord>(this.rawCount);
      for (let i = 0; i < this.rawCount; i++) {
        const b = i * RAW_SAMPLE_STRIDE;
        samples[i] = {
          x: this.rawBuffer[b]!,
          y: this.rawBuffer[b + 1]!,
          pressure: this.rawBuffer[b + 2]!,
          t: this.rawBuffer[b + 3]!,
          tiltX: this.rawBuffer[b + 4]!,
          tiltY: this.rawBuffer[b + 5]!,
          coalescedIndex: this.rawBuffer[b + 6]!,
        };
      }
      this.rawStrokes.push({ id: strokeId, ...this.activeRawMeta, samples });
    }
    this.rawCount = 0;
    this.activeRawMeta = null;
  }

  onStrokeActiveChange(active: boolean): void {
    this.strokeActive = active;
    if (!active && this.onIdleUpdate) this.onIdleUpdate();
  }

  flushExpiredPairs(nowMs: number): void {
    this.counts.unmatchedStylusTouches += this.pendingStylus.expire(nowMs);
    this.counts.unmatchedPenDowns += this.pendingPen.expire(nowMs);
  }

  snapshot(strokeCount: number, nowMs = performance.now()): DiagnosticsSnapshot {
    this.flushExpiredPairs(nowMs);
    const handler = this.handlerMs.stats();
    const wet = this.wetFrameMs.stats();
    const fin = this.finishMs.stats();
    const raf = this.rafDelayMs.stats();
    const direct = this.directDelayMs.stats();
    const active =
      this.currentDrawMode === "direct" && this.directDelayMs.count > 0 ? direct : raf;
    const c = this.counts;
    return {
      drawMode: this.currentDrawMode,
      eventsPerSecond: this.eventTs.rate(),
      framesPerSecond: this.frameTs.rate(),
      handlerMedianMs: handler.median,
      handlerP95Ms: handler.p95,
      handlerMaxMs: handler.max,
      wetFrameMedianMs: wet.median,
      wetFrameP95Ms: wet.p95,
      wetFrameMaxMs: wet.max,
      finishStrokeP95Ms: fin.p95,
      finishStrokeMaxMs: fin.max,
      inputToFrameMedianMs: active.median,
      inputToFrameP95Ms: active.p95,
      inputToFrameMaxMs: active.max,
      rafInputToDrawMedianMs: raf.median,
      rafInputToDrawP95Ms: raf.p95,
      rafInputToDrawMaxMs: raf.max,
      rafDrawCount: this.rafDelayMs.totalSeen,
      directInputToDrawMedianMs: direct.median,
      directInputToDrawP95Ms: direct.p95,
      directInputToDrawMaxMs: direct.max,
      directDrawCount: this.directDelayMs.totalSeen,
      hasCoalescedEvents: this.hasCoalescedEvents,
      hasPredictedEvents: this.hasPredictedEvents,
      coalescedPerMove: {
        ...this.coalescedCounts.stats(),
        totalMoves: this.coalescedCounts.totalSeen,
      },
      predictedPerMove: {
        ...this.predictedCounts.stats(),
        totalMoves: this.predictedCounts.totalSeen,
      },
      suspectedLostStrokes:
        c.unmatchedStylusTouches + c.unmatchedPenDowns + c.strokeGapsOver100ms,
      ...c,
      strokeCount,
    };
  }
}

export function formatDiagnosticsText(s: DiagnosticsSnapshot): string {
  const f = (n: number, d = 2) => n.toFixed(d);
  const t = (a: number, b: number, c: number, d: number) => `${f(a, d)} / ${f(b, d)} / ${f(c, d)} ms`;
  const yn = (ok: boolean, d: CountDistribution) =>
    `${ok ? "yes" : "no"} (avg ${f(d.avg)}, max ${d.max})`;
  return [
    "Slide Ink Pencil Test Results",
    `Draw mode: ${s.drawMode === "direct" ? "Direct in handler" : "Next animation frame"}`,
    `Events/sec: ${f(s.eventsPerSecond, 1)}`,
    `Frames/sec: ${f(s.framesPerSecond, 1)}`,
    `Handler time (median / p95 / max): ${t(s.handlerMedianMs, s.handlerP95Ms, s.handlerMaxMs, 3)}`,
    `Wet ink frame (median / p95 / max): ${t(s.wetFrameMedianMs, s.wetFrameP95Ms, s.wetFrameMaxMs, 3)}`,
    `Finish stroke (p95 / max): ${f(s.finishStrokeP95Ms, 3)} / ${f(s.finishStrokeMaxMs, 3)} ms`,
    `Input-to-draw delay rAF (median / p95 / max, n=${s.rafDrawCount}): ` +
      t(s.rafInputToDrawMedianMs, s.rafInputToDrawP95Ms, s.rafInputToDrawMaxMs, 2),
    `Input-to-draw delay Direct (median / p95 / max, n=${s.directDrawCount}): ` +
      t(s.directInputToDrawMedianMs, s.directInputToDrawP95Ms, s.directInputToDrawMaxMs, 2),
    `Coalesced events: ${yn(s.hasCoalescedEvents, s.coalescedPerMove)}`,
    `Predicted events: ${yn(s.hasPredictedEvents, s.predictedPerMove)}`,
    `Suspected lost strokes: ${s.suspectedLostStrokes} (` +
      `stylus without pen: ${s.unmatchedStylusTouches}, ` +
      `pen without stylus: ${s.unmatchedPenDowns}, ` +
      `gaps >100ms: ${s.strokeGapsOver100ms}, ` +
      `recovered stale down: ${s.recoveredStalePointerDowns}, ` +
      `recovered orphan move: ${s.recoveredOrphanMoves})`,
    `Total strokes on slide: ${s.strokeCount}`,
  ].join("\n");
}

export function buildDiagnosticsReportJson(
  s: DiagnosticsSnapshot,
  rawStrokes: RawStrokeRecord[],
  platform = ""
): string {
  const hasWin = typeof window !== "undefined";
  const tri = (median: number, p95: number, max: number) => ({ median, p95, max });
  return JSON.stringify(
    {
      version: 1,
      createdAt: new Date().toISOString(),
      environment: {
        platform,
        devicePixelRatio: hasWin && window.devicePixelRatio ? window.devicePixelRatio : 1,
        screen: {
          width: typeof screen !== "undefined" ? screen.width : 0,
          height: typeof screen !== "undefined" ? screen.height : 0,
        },
        viewport: {
          width: hasWin ? window.innerWidth : 0,
          height: hasWin ? window.innerHeight : 0,
        },
      },
      capabilities: {
        hasCoalescedEvents: s.hasCoalescedEvents,
        hasPredictedEvents: s.hasPredictedEvents,
        coalescedEventsPerMove: s.coalescedPerMove,
        predictedEventsPerMove: s.predictedPerMove,
      },
      metrics: {
        activeDrawMode: s.drawMode,
        eventsPerSecond: s.eventsPerSecond,
        framesPerSecond: s.framesPerSecond,
        handlerMs: tri(s.handlerMedianMs, s.handlerP95Ms, s.handlerMaxMs),
        wetFrameMs: tri(s.wetFrameMedianMs, s.wetFrameP95Ms, s.wetFrameMaxMs),
        finishStrokeMs: { p95: s.finishStrokeP95Ms, max: s.finishStrokeMaxMs },
        inputToDrawMs: {
          raf: {
            ...tri(s.rafInputToDrawMedianMs, s.rafInputToDrawP95Ms, s.rafInputToDrawMaxMs),
            samples: s.rafDrawCount,
          },
          direct: {
            ...tri(s.directInputToDrawMedianMs, s.directInputToDrawP95Ms, s.directInputToDrawMaxMs),
            samples: s.directDrawCount,
          },
        },
        totalHandlerCalls: s.totalHandlerCalls,
        totalWetFrames: s.totalWetFrames,
        totalFinishedStrokes: s.totalFinishedStrokes,
        strokeCount: s.strokeCount,
      },
      lostStrokes: {
        suspectedTotal: s.suspectedLostStrokes,
        unmatchedStylusTouches: s.unmatchedStylusTouches,
        unmatchedPenDowns: s.unmatchedPenDowns,
        strokeGapsOver100ms: s.strokeGapsOver100ms,
        recoveredStalePointerDowns: s.recoveredStalePointerDowns,
        recoveredOrphanMoves: s.recoveredOrphanMoves,
      },
      rawStrokes,
    },
    null,
    2
  );
}

async function copyText(text: string): Promise<boolean> {
  if (!navigator.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function downloadJsonFallback(json: string, doc: Document): boolean {
  try {
    const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
    const a = createElIn(doc, "a");
    a.href = url;
    a.download = `slide-ink-pencil-test-${Date.now()}.json`;
    doc.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    return true;
  } catch {
    return false;
  }
}

const TOOLS: ReadonlyArray<[string, string, string | null, ActiveTool, string, number]> = [
  ["Black", "tool-pen-black", "#111827", "pen", "#111827", 2.2],
  ["Blue", "tool-pen-blue", "#1d4ed8", "pen", "#1d4ed8", 2.2],
  ["Red", "tool-pen-red", "#dc2626", "pen", "#dc2626", 2.2],
  ["Highlight", "tool-highlighter", "#facc15", "highlighter", "#facc15", 16],
  ["Eraser", "tool-eraser", null, "eraser", "#000000", 14],
];

const MODES: ReadonlyArray<[string, string, InkDrawMode]> = [
  ["Mode A", "mode-raf", "raf"],
  ["Mode B", "mode-direct", "direct"],
];

const STEPS = [
  "Write a sentence at normal speed",
  "Write a line in Mode A, then in Mode B",
  "Write fast for 20 seconds",
  "Rest your palm while writing",
  "Scroll with a finger",
  "Tap Save results",
];

const pairMs = (a: number, b: number) => `${a.toFixed(2)} / ${b.toFixed(2)} ms`;
const delayMs = (n: number, v: number) => (n > 0 ? `${v.toFixed(1)} ms` : "0.0 ms");

const METRICS: ReadonlyArray<[string, string, (s: DiagnosticsSnapshot) => string]> = [
  ["Events / sec", "metric-events-per-sec", (s) => s.eventsPerSecond.toFixed(1)],
  ["Frames / sec", "metric-fps", (s) => s.framesPerSecond.toFixed(1)],
  ["Handler p95 / max", "metric-handler-ms", (s) => pairMs(s.handlerP95Ms, s.handlerMaxMs)],
  ["Wet frame p95 / max", "metric-wet-frame-ms", (s) => pairMs(s.wetFrameP95Ms, s.wetFrameMaxMs)],
  ["Finish p95 / max", "metric-finish-ms", (s) => pairMs(s.finishStrokeP95Ms, s.finishStrokeMaxMs)],
  ["Delay Mode A p95", "metric-delay-raf-ms", (s) => delayMs(s.rafDrawCount, s.rafInputToDrawP95Ms)],
  ["Delay Mode B p95", "metric-delay-direct-ms", (s) => delayMs(s.directDrawCount, s.directInputToDrawP95Ms)],
  ["Suspected lost", "metric-lost-strokes", (s) => `${s.suspectedLostStrokes} (${s.strokeCount} strokes)`],
];

const PENCIL_TEST_CSS = `
.slide-ink-pencil-test {
  --si-bg: var(--background-primary, #ffffff);
  --si-surface: var(--background-secondary, #f1f5f9);
  --si-surface-alt: var(--background-secondary-alt, #e2e8f0);
  --si-border: var(--background-modifier-border, #cbd5e1);
  --si-text: var(--text-normal, #0f172a);
  --si-muted: var(--text-muted, #475569);
  --si-accent: var(--interactive-accent, #2563eb);
  --si-accent-fg: var(--text-on-accent, #ffffff);
  --si-active-bg: var(--interactive-accent, #2563eb);
  --si-active-fg: var(--text-on-accent, #ffffff);
  --si-swatch-ring: color-mix(in srgb, var(--si-text) 30%, transparent);
  display: flex;
  flex-direction: column;
  gap: 12px;
  container-type: inline-size;
  width: 100%;
  height: 100%;
  box-sizing: border-box;
  padding: 12px 16px;
  font-family: var(--font-interface, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
  color: var(--si-text);
  background: var(--si-bg);
  user-select: none;
  -webkit-user-select: none;
  overflow: hidden;
}
.si-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.si-group {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.si-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 44px;
  min-width: 44px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--si-border);
  background: var(--si-surface);
  color: var(--si-text);
  font-size: 14px;
  font-weight: 500;
  line-height: 1.2;
  cursor: pointer;
  touch-action: manipulation;
  box-sizing: border-box;
}
.si-btn[data-active="true"] {
  background: var(--si-active-bg);
  color: var(--si-active-fg);
  border-color: var(--si-active-bg);
}
.si-btn.si-btn-primary {
  background: var(--si-accent);
  color: var(--si-accent-fg);
  border-color: var(--si-accent);
  font-weight: 600;
}
.si-swatch {
  width: 12px;
  height: 12px;
  border-radius: 999px;
  box-shadow: 0 0 0 1px var(--si-swatch-ring);
  flex-shrink: 0;
}
.si-btn[data-active="true"] .si-swatch {
  box-shadow: 0 0 0 2px var(--si-active-fg);
}
.si-btn:focus-visible {
  outline: 2px solid var(--si-accent);
  outline-offset: 2px;
}
.si-mode-label {
  color: var(--si-muted);
  font-size: 13px;
  margin-right: -4px;
}
.si-step-mode {
  color: var(--si-text);
  font-weight: 600;
}
.si-steps {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 16px;
  padding: 8px 12px;
  border-radius: 8px;
  background: var(--si-surface);
  border: 1px solid var(--si-border);
  font-size: 13px;
  line-height: 1.4;
  color: var(--si-muted);
}
.si-step {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.si-step-num {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 999px;
  background: var(--si-surface-alt);
  color: var(--si-text);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}
.si-metrics-title {
  grid-column: 1 / -1;
  color: var(--si-muted);
  font-size: 12px;
  font-weight: 600;
}
.si-metrics {
  flex-shrink: 0;
  display: grid;
  grid-template-columns: repeat(8, minmax(0, 1fr));
  gap: 8px 12px;
  padding: 12px;
  border-radius: 8px;
  background: var(--si-surface);
  border: 1px solid var(--si-border);
}
@container (max-width: 1100px) {
  .si-metrics {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}
@container (max-width: 640px) {
  .si-metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.si-metric-label {
  color: var(--si-muted);
  font-size: 11px;
  line-height: 1.25;
}
.si-metric-val {
  color: var(--si-text);
  font-size: 14px;
  font-weight: 600;
  line-height: 1.3;
  font-variant-numeric: tabular-nums;
  margin-top: 2px;
}
.si-stage {
  flex: 1;
  min-height: 240px;
  overflow-y: auto;
  overflow-x: hidden;
  -webkit-overflow-scrolling: touch;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  padding: 4px 0 48px 0;
}
.si-slide-host {
  position: relative;
  width: min(100%, 960px);
  aspect-ratio: 16 / 9;
  background: #ffffff;
  border: 1px solid var(--si-border);
  border-radius: 8px;
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.1);
  overflow: hidden;
  flex-shrink: 0;
}
.si-scroll-pad {
  width: min(100%, 960px);
  min-height: 65vh;
  padding: 16px;
  box-sizing: border-box;
  border-radius: 8px;
  border: 1px dashed var(--si-border);
  color: var(--si-muted);
  font-size: 13px;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  flex-shrink: 0;
}
`;

function createNode<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className = "",
  ...children: Array<HTMLElement | string>
): HTMLElementTagNameMap[K] {
  const el = createElIn(doc, tag);
  if (className) el.className = className;
  for (const child of children) {
    if (typeof child === "string") el.textContent = child;
    else el.appendChild(child);
  }
  return el;
}

function makeButton(
  doc: Document,
  label: string,
  testId: string,
  swatch?: string | null,
  primary?: boolean
): HTMLButtonElement {
  const btn = createNode(doc, "button", primary ? "si-btn si-btn-primary" : "si-btn");
  btn.type = "button";
  btn.dataset.testid = testId;
  if (swatch) {
    const dot = createNode(doc, "span", "si-swatch");
    dot.style.background = swatch;
    btn.appendChild(dot);
  }
  btn.appendChild(createNode(doc, "span", "", label));
  return btn;
}

export function mountPencilTestWithController(
  host: HTMLElement,
  options?: PencilTestOptions
): PencilTestController {
  const doc = host.ownerDocument;
  const win = doc.defaultView ?? window;
  const node = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className = "",
    ...children: Array<HTMLElement | string>
  ): HTMLElementTagNameMap[K] => createNode(doc, tag, className, ...children);

  host.replaceChildren();
  host.appendChild(node("style", "", PENCIL_TEST_CSS));

  const toolButtons = TOOLS.map(([label, testId, swatch]) => makeButton(doc, label, testId, swatch));
  const modeButtons = MODES.map(([label, testId]) => makeButton(doc, label, testId));
  const undoBtn = makeButton(doc, "Undo", "action-undo");
  const clearBtn = makeButton(doc, "Clear", "action-clear");
  const copyBtn = makeButton(doc, "Copy results", "action-copy-results");
  const saveBtn = makeButton(doc, "Save results", "action-save-results", null, true);

  const toolbar = node(
    "div",
    "si-toolbar",
    node("div", "si-group", ...toolButtons),
    node("div", "si-group", node("span", "si-mode-label", "Drawing"), ...modeButtons),
    node("div", "si-group", undoBtn, clearBtn, copyBtn, saveBtn)
  );

  const stepsStrip = node(
    "div",
    "si-steps",
    ...STEPS.map((text, i) =>
      node("span", "si-step", node("span", "si-step-num", String(i + 1)), node("span", "", text))
    )
  );
  stepsStrip.dataset.testid = "pencil-test-steps";

  const metricNodes = METRICS.map(([, testId]) => {
    const val = node("div", "si-metric-val", "0");
    val.dataset.testid = testId;
    return val;
  });
  const metricsPanel = node(
    "div",
    "si-metrics",
    node("div", "si-metrics-title", "Technical details"),
    ...METRICS.map(([label], i) => node("div", "", node("div", "si-metric-label", label), metricNodes[i]!))
  );
  metricsPanel.dataset.testid = "diagnostics-panel";

  const slideHost = node("div", "si-slide-host");
  slideHost.dataset.testid = "ink-slide-host";
  const stageWrap = node(
    "div",
    "si-stage",
    slideHost,
    node("div", "si-scroll-pad", "Finger scroll test area below slide")
  );
  stageWrap.dataset.testid = "pencil-test-stage";

  host.appendChild(node("div", "slide-ink-pencil-test", toolbar, stepsStrip, stageWrap, metricsPanel));

  let strokes: Stroke[] = [];
  const undoStack: Stroke[][] = [];
  const collector = new DiagnosticsCollector();

  const updateDisplay = (): void => {
    if (collector.isStrokeActive()) return;
    const snap = collector.snapshot(strokes.length);
    for (let i = 0; i < METRICS.length; i++) metricNodes[i]!.textContent = METRICS[i]![2](snap);
  };

  collector.setIdleUpdateCallback(() => {
    if (typeof queueMicrotask === "function") queueMicrotask(updateDisplay);
    else updateDisplay();
  });

  const surface = createInkSurfaceInternal(
    {
      host: slideHost,
      size: DEFAULT_SLIDE_SIZE,
      strokes: [],
      onChange(change) {
        if (change.added.length === 0 && change.removed.length === 0) return;
        undoStack.push(strokes.slice());
        if (undoStack.length > 100) undoStack.shift();
        if (change.removed.length > 0) {
          const removedIds = new Set(change.removed.map((s) => s.id));
          strokes = strokes.filter((s) => !removedIds.has(s.id));
        }
        if (change.added.length > 0) {
          strokes = strokes.concat(change.added);
          strokes.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        }
        updateDisplay();
      },
      onActiveChange() {},
    },
    collector
  );

  const selectTool = (tool: ActiveTool, style: ToolStyle, activeBtn?: HTMLButtonElement): void => {
    surface.setTool(tool, style);
    if (activeBtn) {
      for (const btn of toolButtons) btn.dataset.active = btn === activeBtn ? "true" : "false";
    }
  };

  const applyDrawMode = (mode: InkDrawMode): void => {
    surface.setDrawMode(mode);
    collector.setDrawMode(mode);
    MODES.forEach(([, , m], i) => {
      modeButtons[i]!.dataset.active = m === mode ? "true" : "false";
    });
  };

  TOOLS.forEach(([, , , tool, color, width], i) => {
    toolButtons[i]!.addEventListener("click", () => selectTool(tool, { color, width }, toolButtons[i]));
  });
  MODES.forEach(([, , mode], i) => {
    modeButtons[i]!.addEventListener("click", () => applyDrawMode(mode));
  });
  selectTool(TOOLS[0]![3], { color: TOOLS[0]![4], width: TOOLS[0]![5] }, toolButtons[0]);
  applyDrawMode("raf");

  undoBtn.addEventListener("click", () => {
    const prev = undoStack.pop();
    if (!prev) return;
    strokes = prev;
    surface.setStrokes(strokes);
    updateDisplay();
  });

  clearBtn.addEventListener("click", () => {
    if (strokes.length === 0) return;
    undoStack.push(strokes.slice());
    strokes = [];
    surface.setStrokes(strokes);
    updateDisplay();
  });

  const flashButton = (btn: HTMLButtonElement, temp: string, orig: string, ms: number): void => {
    const set = (label: string) => {
      const span = btn.children[btn.children.length - 1];
      if (span) span.textContent = label;
      else btn.textContent = label;
    };
    set(temp);
    window.setTimeout(() => set(orig), ms);
  };

  copyBtn.addEventListener("click", () => {
    void copyText(formatDiagnosticsText(collector.snapshot(strokes.length))).then((ok) => {
      flashButton(copyBtn, ok ? "Copied" : "Copy failed", "Copy results", 1200);
    });
  });

  const buildReportJson = () =>
    buildDiagnosticsReportJson(
      collector.snapshot(strokes.length),
      collector.getRawStrokes(),
      options?.platform
    );

  saveBtn.addEventListener("click", () => {
    void (async () => {
      const json = buildReportJson();
      let label = "Save failed";
      try {
        if (options?.onSave) {
          await options.onSave(json);
          label = "Saved";
        } else if (downloadJsonFallback(json, doc)) {
          label = "Downloaded";
        }
      } catch {
        label = "Save failed";
      }
      flashButton(saveBtn, label, "Save results", 1400);
    })();
  });

  const syncScale = (): void => {
    const rect = slideHost.getBoundingClientRect();
    if (rect.width > 1) {
      const dpr = win.devicePixelRatio || 1;
      surface.setScale(rect.width / DEFAULT_SLIDE_SIZE.width, dpr);
    }
  };

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => {
      if (!collector.isStrokeActive()) syncScale();
    });
    resizeObserver.observe(slideHost);
  }
  syncScale();

  const idleTimer = window.setInterval(() => {
    if (!collector.isStrokeActive()) updateDisplay();
  }, 500);
  updateDisplay();

  const destroy = (): void => {
    window.clearInterval(idleTimer);
    resizeObserver?.disconnect();
    resizeObserver = null;
    collector.setIdleUpdateCallback(null);
    surface.destroy();
    host.replaceChildren();
  };

  return {
    surface,
    collector,
    setStrokes(nextStrokes: Stroke[]) {
      strokes = nextStrokes.slice();
      surface.setStrokes(strokes);
      updateDisplay();
    },
    getStrokes: () => strokes.slice(),
    setTool: (tool: ActiveTool, style: ToolStyle) => surface.setTool(tool, style),
    setDrawMode: applyDrawMode,
    setViewport: (visible: SlideRect | null) => surface.setViewport(visible),
    getSnapshot: () => collector.snapshot(strokes.length),
    buildReportJson,
    resetStats() {
      collector.reset();
      updateDisplay();
    },
    refreshDisplay: updateDisplay,
    destroy,
  };
}

export function mountPencilTest(host: HTMLElement, options?: PencilTestOptions): () => void {
  const controller = mountPencilTestWithController(host, options);
  return () => controller.destroy();
}
