export interface InkCountersSnapshot {
  lostUp: number;
  orphanMove: number;
  staleReleased: number;
  strokeGaps: number;
  slowFrames: number;
  maxSlowFrameMs: number;
  webglContextLost: number;
  webglUnavailable: number;
}

const SLOW_FRAME_THRESHOLD_MS = 16;

const emptyCounters = (): InkCountersSnapshot => ({
  lostUp: 0,
  orphanMove: 0,
  staleReleased: 0,
  strokeGaps: 0,
  slowFrames: 0,
  maxSlowFrameMs: 0,
  webglContextLost: 0,
  webglUnavailable: 0,
});

const counters: InkCountersSnapshot = emptyCounters();

export function recordLostUp(): void { counters.lostUp++; }
export function recordOrphanMove(): void { counters.orphanMove++; }
export function recordStalePencilReleased(): void { counters.staleReleased++; }
export function recordStrokeGap(): void { counters.strokeGaps++; }
export function recordWebGlContextLost(): void { counters.webglContextLost++; }
export function recordWebGlUnavailable(): void { counters.webglUnavailable++; }

export function recordSlowFrame(frameMs: number): void {
  if (frameMs <= SLOW_FRAME_THRESHOLD_MS) return;
  counters.slowFrames++;
  if (frameMs > counters.maxSlowFrameMs) counters.maxSlowFrameMs = frameMs;
}

export function drainInkCounters(): InkCountersSnapshot {
  const snap = { ...counters };
  Object.assign(counters, emptyCounters());
  return snap;
}
