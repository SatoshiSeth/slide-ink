import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { POINT_STRIDE, type InkChange } from "../../src/contracts";
import { HoldDetector } from "../../src/ink/holdDetector";
import { resetPalmRejectionForTests } from "../../src/ink/palmRejection";
import { adjustSnappedShape, generateShapePoints, recognizeShape } from "../../src/ink/shapeRecognize";
import { createInkSurfaceInternal } from "../../src/ink/surface";
import { ensureGlobalWindow } from "../helpers/obsidianMock";
import { installMockDom, pointerEvent, type MockDomEnv } from "./mockDom";

beforeAll(ensureGlobalWindow);

const toFlat = (pairs: ReadonlyArray<readonly [number, number]>, dt = 8): number[] =>
  pairs.flatMap(([x, y], i) => [x, y, 0.5, i * dt]);

const sampleCurve = (n: number, fn: (t: number) => [number, number]): [number, number][] =>
  Array.from({ length: n }, (_, i) => fn(i / (n - 1)));

function line(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  steps: number,
  wobble: number,
  seed: number,
  holdJitter = 0,
): number[] {
  const [dx, dy] = [x1 - x0, y1 - y0];
  const len = Math.max(1, Math.hypot(dx, dy));
  const pts: [number, number][] = Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps;
    const w = i === 0 || i === steps ? 0 : Math.sin(t * Math.PI * 3 + seed) * wobble;
    return [x0 + dx * t - (dy / len) * w, y0 + dy * t + (dx / len) * w];
  });
  for (let j = 0; j < holdJitter; j++) pts.push([x1 + Math.cos(j * 1.7) * 1.4, y1 + Math.sin(j * 2.1) * 1.4]);
  return toFlat(pts);
}

function ellipse(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  theta: number,
  start: number,
  sweep: number,
  steps: number,
  wobble: number,
  seed: number,
  holdJitter = 0,
): number[] {
  const [c, s] = [Math.cos(theta), Math.sin(theta)];
  const pts: [number, number][] = Array.from({ length: steps + 1 }, (_, i) => {
    const a = start + (sweep * i) / steps;
    const r = 1 + Math.sin(a * 3 + seed) * wobble + Math.cos(a * 5 - seed) * wobble * 0.4;
    const [lx, ly] = [Math.cos(a) * rx * r, Math.sin(a) * ry * r];
    return [cx + lx * c - ly * s, cy + lx * s + ly * c];
  });
  const last = pts.at(-1)!;
  for (let j = 0; j < holdJitter; j++) pts.push([last[0] + Math.cos(j * 1.9) * 1.3, last[1] + Math.sin(j * 1.3) * 1.3]);
  return toFlat(pts);
}

function poly(verts: ReadonlyArray<readonly [number, number]>, steps = 10): number[] {
  const pts: [number, number][] = [];
  for (let e = 0; e < verts.length - 1; e++) {
    const [[ax, ay], [bx, by]] = [verts[e]!, verts[e + 1]!];
    for (let s = 0; s < steps; s++) pts.push([ax + ((bx - ax) * s) / steps, ay + ((by - ay) * s) / steps]);
  }
  const end = verts.at(-1)!;
  pts.push([end[0], end[1]]);
  return toFlat(pts);
}

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;

describe("HoldDetector", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("triggers after 500 ms with zero pointermove events arriving", () => {
    let heldAt: [number, number] | null = null;
    const detector = new HoldDetector({ holdMs: 500, moveRadiusPx: 6, onHold: (x, y) => (heldAt = [x, y]) });
    detector.start(200, 150);
    vi.advanceTimersByTime(450);
    expect(heldAt).toBeNull();
    vi.advanceTimersByTime(60);
    expect(heldAt).toEqual([200, 150]);
    expect(detector.hasFired()).toBe(true);
    detector.cancel();
  });

  it("triggers after 500 ms despite 120 Hz resting Pencil jitter without timer churn", () => {
    let heldCount = 0;
    const spy = vi.spyOn(globalThis, "setTimeout");
    const detector = new HoldDetector({ holdMs: 500, moveRadiusPx: 6, onHold: () => heldCount++ });
    detector.start(100, 100);
    const timersAfterStart = spy.mock.calls.length;
    for (let i = 1; i <= 60; i++) {
      vi.advanceTimersByTime(8);
      detector.move(100 + Math.cos(i) * 3.5, 100 + Math.sin(i) * 3.5);
    }
    expect(spy.mock.calls.length).toBe(timersAfterStart);
    vi.advanceTimersByTime(40);
    expect(heldCount).toBe(1);
    spy.mockRestore();
    detector.cancel();
  });

  it("resets anchor while moving and does not trigger if cancelled early", () => {
    let heldCount = 0;
    const detector = new HoldDetector({ holdMs: 500, moveRadiusPx: 6, onHold: () => heldCount++ });
    detector.start(10, 10);
    for (let i = 1; i <= 20; i++) {
      vi.advanceTimersByTime(40);
      detector.move(10 + i * 12, 10);
    }
    expect(heldCount).toBe(0);
    vi.advanceTimersByTime(300);
    detector.cancel();
    vi.advanceTimersByTime(500);
    expect(heldCount).toBe(0);
  });
});

describe("shape recognition on synthetic handwriting and rough geometric shapes", () => {
  it("never snaps any of 35 synthetic handwriting and non-shape strokes", () => {
    const cases: Array<[string, number[]]> = [
      ["small l 28px", line(50, 50, 51, 78, 8, 0.5, 1)],
      ["small l 34px", line(50, 50, 49, 84, 8, 0.6, 2)],
      ["small 1 with hook", poly([[45, 55], [50, 50], [50, 82]], 6)],
      ["small dash 22px", line(50, 50, 72, 50, 6, 0.4, 3)],
      ["small dash 35px", line(50, 50, 85, 51, 8, 0.5, 4)],
      ["short underline 36px", line(50, 90, 86, 90, 8, 0.4, 5)],
      ["small o 18px", ellipse(60, 60, 9, 9, 0, 0, TAU, 24, 0.04, 1)],
      ["small o 28px", ellipse(60, 60, 14, 14, 0, 0, TAU, 24, 0.05, 2)],
      ["small o 34px", ellipse(60, 60, 17, 16, 0, 0, TAU, 28, 0.05, 3)],
      ["small zero 22x34px", ellipse(60, 60, 11, 17, 0, 0, TAU, 28, 0.04, 4)],
      ["dot", toFlat([[100, 100], [100.5, 100.2]])],
      ["letter c open arc", ellipse(100, 100, 45, 45, 0, 0.6, Math.PI * 1.35, 30, 0.03, 5)],
      ["letter u curve", ellipse(100, 100, 35, 50, 0, 0.1, Math.PI, 24, 0.02, 6)],
      ["semicircle", ellipse(120, 120, 60, 60, 0, 0, Math.PI, 30, 0.02, 7)],
      ["250 deg open arc", ellipse(120, 120, 60, 60, 0, 0, Math.PI * 1.38, 36, 0.02, 8)],
      ["letter s", toFlat(sampleCurve(40, (t) => [100 + Math.sin(t * TAU) * 28, 60 + t * 90]))],
      ["figure 8", toFlat(sampleCurve(60, (t) => [120 + Math.sin(t * TAU) * 40, 120 + Math.sin(t * 2 * TAU) * 55]))],
      ["cursive e loop", toFlat(sampleCurve(45, (t) => [60 + t * 80 - Math.sin(t * TAU) * 24, 120 - Math.sin(t * Math.PI) * 45]))],
      ["cursive hello", toFlat(sampleCurve(90, (t) => [40 + t * 220 + Math.sin(t * Math.PI * 10) * 8, 120 + Math.sin(t * Math.PI * 11) * 22]))],
      ["cursive loop word", toFlat(sampleCurve(80, (t) => [40 + t * 180 + Math.cos(t * Math.PI * 8) * 10, 100 + Math.sin(t * Math.PI * 8) * 26]))],
      [
        "paused cursive with hold",
        toFlat([
          ...sampleCurve(60, (t) => [50 + t * 140, 100 + Math.sin(t * Math.PI * 7) * 18]),
          [190, 100], [190.5, 100.2], [189.8, 99.9], [190.2, 100.4],
        ]),
      ],
      ["letter m zigzag", poly([[40, 120], [55, 60], [75, 120], [95, 60], [115, 120]], 8)],
      ["letter w zigzag", poly([[40, 60], [60, 125], [80, 75], [100, 125], [120, 60]], 8)],
      ["letter v", poly([[50, 50], [85, 130], [120, 50]], 10)],
      ["letter n", poly([[50, 120], [50, 60], [95, 60], [95, 120]], 10)],
      ["L shape", poly([[50, 40], [50, 140], [150, 140]], 12)],
      ["square 80x80", poly([[50, 50], [130, 50], [130, 130], [50, 130], [50, 50]], 12)],
      ["rectangle 140x70", poly([[40, 40], [180, 40], [180, 110], [40, 110], [40, 40]], 12)],
      ["equilateral triangle", poly([[100, 40], [160, 144], [40, 144], [100, 40]], 14)],
      ["diamond", poly([[100, 40], [160, 100], [100, 160], [40, 100], [100, 40]], 12)],
      ["checkmark", poly([[50, 100], [80, 135], [150, 55]], 10)],
      ["spiral 2.8 turns", toFlat(sampleCurve(120, (t) => [150 + Math.cos(t * Math.PI * 5.6) * (18 + t * 55), 150 + Math.sin(t * Math.PI * 5.6) * (18 + t * 55)]))],
      ["bowed curve", toFlat(sampleCurve(30, (t) => [40 + t * 200, 120 - Math.sin(t * Math.PI) * 32]))],
      ["double-back line", poly([[40, 100], [180, 100], [90, 102]], 10)],
      [
        "question mark",
        toFlat([
          ...sampleCurve(24, (t) => {
            const a = -Math.PI * 0.9 + t * Math.PI * 1.4;
            return [100 + Math.cos(a) * 28, 75 + Math.sin(a) * 24];
          }),
          [100, 105], [100, 125], [100, 145],
        ]),
      ],
    ];
    expect(cases.length).toBeGreaterThanOrEqual(30);
    for (const [name, pts] of cases) expect(recognizeShape(pts, pts.length / POINT_STRIDE, 1), name).toBeNull();
  });

  it("snaps all 36 rough lines, circles, and ellipses with straightening and near-circle rules", () => {
    const lineCases: Array<[string, number[], "h" | "v" | undefined]> = [
      ["horizontal clean", line(40, 100, 220, 100, 20, 1.5, 1), "h"],
      ["horizontal +4 deg", line(40, 100, 240, 114, 24, 2.0, 2), "h"],
      ["horizontal -5 deg", line(260, 120, 60, 103, 24, 2.2, 3), "h"],
      ["vertical clean", line(120, 40, 120, 240, 20, 1.5, 4), "v"],
      ["vertical +4 deg", line(120, 40, 134, 240, 24, 2.0, 5), "v"],
      ["vertical -5 deg", line(120, 260, 104, 60, 24, 2.1, 6), "v"],
      ["diagonal 45 deg", line(40, 40, 180, 180, 24, 2.5, 7), undefined],
      ["diagonal -45 deg", line(40, 200, 190, 50, 24, 2.5, 8), undefined],
      ["diagonal 30 deg", line(40, 80, 220, 184, 24, 2.8, 9), undefined],
      ["steep 72 deg", line(80, 40, 145, 240, 24, 2.5, 10), undefined],
      ["medium 52px line", line(100, 100, 144, 128, 12, 1.0, 11), undefined],
      ["long line with hold jitter", line(30, 80, 450, 210, 40, 4.0, 12, 20), undefined],
    ];
    const circleCases: Array<[string, number[]]> = [
      ["small 48px circle", ellipse(100, 100, 24, 24, 0, 0, TAU, 32, 0.04, 1)],
      ["medium 90px circle CW", ellipse(150, 150, 45, 45, 0, 0, TAU, 48, 0.05, 2)],
      ["medium 90px circle CCW", ellipse(150, 150, 45, 45, 0, 0, -TAU, 48, 0.05, 3)],
      ["large 220px circle", ellipse(250, 200, 110, 110, 0, 0, TAU, 72, 0.055, 4)],
      ["near-circle 0.90", ellipse(160, 160, 50, 45, 0.4, 0, TAU, 48, 0.04, 5)],
      ["near-circle 0.88", ellipse(160, 160, 55, 48.5, -0.5, 0, TAU, 48, 0.04, 6)],
      ["circle starting at top", ellipse(140, 140, 52, 52, 0, -Math.PI / 2, TAU, 48, 0.045, 7)],
      ["circle starting at left", ellipse(140, 140, 52, 52, 0, Math.PI, TAU, 48, 0.045, 8)],
      ["circle 22 deg gap", ellipse(150, 150, 55, 55, 0, 0.2, Math.PI * 1.88, 48, 0.04, 9)],
      ["circle 35 deg overlap", ellipse(150, 150, 55, 55, 0, 0, Math.PI * 2.2, 54, 0.045, 10)],
      ["rough wobbly circle", ellipse(180, 180, 65, 63, 0.2, 0, Math.PI * 2.05, 60, 0.065, 11)],
      ["circle hold jitter", ellipse(160, 160, 58, 56, 0, 0, Math.PI * 2.08, 48, 0.04, 12, 25)],
    ];
    const ellipseCases: Array<[string, number[], number | undefined]> = [
      ["horizontal 2:1", ellipse(200, 150, 90, 45, 0, 0, TAU, 56, 0.04, 1), 0],
      ["vertical 1:2", ellipse(200, 150, 45, 90, 0, 0, TAU, 56, 0.04, 2), Math.PI / 2],
      ["tilted +30 deg", ellipse(200, 150, 95, 45, 30 * DEG, 0, TAU, 56, 0.04, 3), undefined],
      ["tilted -30 deg", ellipse(200, 150, 95, 45, -30 * DEG, 0, TAU, 56, 0.04, 4), undefined],
      ["tilted +45 deg", ellipse(200, 150, 100, 50, 45 * DEG, 0, TAU, 56, 0.04, 5), undefined],
      ["tilted -55 deg", ellipse(200, 150, 85, 42, -55 * DEG, 0, TAU, 56, 0.04, 6), undefined],
      ["near-horiz +4 deg", ellipse(200, 150, 90, 42, 4 * DEG, 0, TAU, 56, 0.035, 7), 0],
      ["near-vert 86 deg", ellipse(200, 150, 90, 42, 86 * DEG, 0, TAU, 56, 0.035, 8), Math.PI / 2],
      ["wide 3:1", ellipse(220, 150, 120, 40, 0, 0, TAU, 64, 0.04, 9), undefined],
      ["tall 1:3", ellipse(220, 200, 40, 120, 0, 0, TAU, 64, 0.04, 10), undefined],
      ["ellipse 20 deg gap", ellipse(200, 150, 85, 44, 0.35, 0, Math.PI * 1.89, 52, 0.04, 11), undefined],
      ["ellipse overlap + jitter", ellipse(200, 150, 88, 44, -0.4, 0, Math.PI * 2.15, 56, 0.045, 12, 20), undefined],
    ];

    for (const [name, pts, axis] of lineCases) {
      const res = recognizeShape(pts, pts.length / POINT_STRIDE, 1);
      expect(res?.kind, name).toBe("line");
      if (res?.kind === "line") {
        if (axis === "h") expect(res.y1).toBe(res.y0);
        if (axis === "v") expect(res.x1).toBe(res.x0);
      }
    }
    for (const [name, pts] of circleCases) expect(recognizeShape(pts, pts.length / POINT_STRIDE, 1)?.kind, name).toBe("circle");
    for (const [name, pts, theta] of ellipseCases) {
      const res = recognizeShape(pts, pts.length / POINT_STRIDE, 1);
      expect(res?.kind, name).toBe("ellipse");
      if (res?.kind === "ellipse" && theta !== undefined) expect(res.theta).toBeCloseTo(theta, 4);
    }
  });

  it("adjusts snapped shapes smoothly and generates clean constant-pressure points", () => {
    const snapped = adjustSnappedShape({ kind: "line", x0: 100, y0: 100, x1: 200, y1: 100 }, 200, 100, 300, 106, 1);
    expect(snapped).toEqual({ kind: "line", x0: 100, y0: 100, x1: 300, y1: 100 });
    expect(generateShapePoints(snapped)).toHaveLength(2 * POINT_STRIDE);

    const circle = adjustSnappedShape({ kind: "circle", cx: 150, cy: 150, r: 50 }, 200, 150, 250, 150, 1);
    expect(circle).toEqual({ kind: "circle", cx: 150, cy: 150, r: 100 });
    const circlePts = generateShapePoints(circle);
    expect(circlePts.length / POINT_STRIDE).toBeGreaterThan(60);
    expect(circlePts.slice(0, 2)).toEqual(circlePts.slice(-POINT_STRIDE, -POINT_STRIDE + 2));
  });
});

describe("surface hold-to-shape end-to-end behavior", () => {
  let env: MockDomEnv;

  beforeEach(() => {
    vi.useFakeTimers();
    resetPalmRejectionForTests();
    env = installMockDom();
  });

  afterEach(() => {
    env.cleanup();
    vi.useRealTimers();
  });

  it("snaps lines and circles in both raf and direct modes for pen, pencil, and highlighter, supports live resize, and keeps constant width", () => {
    const changes: InkChange[] = [];
    const surface = createInkSurfaceInternal({
      host: env.host as unknown as HTMLElement,
      size: { width: 960, height: 540 },
      strokes: [],
      onChange: (c) => changes.push(c),
      onActiveChange: () => {},
    });
    const canvas = env.host.children[0]!;

    const drawAndHoldLine = (
      mode: "raf" | "direct",
      tool: "pen" | "pencil" | "highlighter",
      pid: number,
      dragEndX: number,
      dragEndY: number,
    ) => {
      surface.setDrawMode(mode);
      surface.setTool(tool, {
        color: "#1d4ed8",
        width: tool === "highlighter" ? 16 : 3,
        opacity: tool === "highlighter" ? 0.34 : 0.9,
      });
      canvas.dispatch("pointerdown", pointerEvent({ pointerId: pid, clientX: 60, clientY: 100, pressure: 0.3 }));
      for (let i = 1; i <= 10; i++) {
        vi.advanceTimersByTime(10);
        canvas.dispatch(
          "pointermove",
          pointerEvent({ pointerId: pid, button: -1, clientX: 60 + i * 16, clientY: 100 + Math.sin(i) * 1.5, pressure: 0.7 }),
        );
      }
      env.flushFrames();
      vi.advanceTimersByTime(520);
      env.flushFrames();
      canvas.dispatch("pointermove", pointerEvent({ pointerId: pid, button: -1, clientX: dragEndX, clientY: dragEndY, pressure: 0.8 }));
      env.flushFrames();
      canvas.dispatch("pointerup", pointerEvent({ pointerId: pid, buttons: 0, clientX: dragEndX, clientY: dragEndY, pressure: 0 }));
    };

    drawAndHoldLine("raf", "pen", 1, 320, 105);
    drawAndHoldLine("direct", "pencil", 2, 340, 180);
    drawAndHoldLine("raf", "highlighter", 3, 280, 102);

    expect(changes).toHaveLength(3);
    expect(changes[0]!.added[0]!).toMatchObject({ tool: "pen", pressure: false });
    expect(changes[0]!.added[0]!.points.slice(4, 6)).toEqual([320, 100]);
    expect(changes[1]!.added[0]!).toMatchObject({ tool: "pencil", pressure: false });
    expect(changes[1]!.added[0]!.points.slice(4, 6)).toEqual([340, 180]);
    expect(changes[2]!.added[0]!).toMatchObject({ tool: "highlighter", pressure: false });
    expect(changes[2]!.added[0]!.points).toHaveLength(2 * POINT_STRIDE);

    surface.setDrawMode("raf");
    surface.setTool("pen", { color: "#111827", width: 2.2, opacity: 1 });
    canvas.dispatch("pointerdown", pointerEvent({ pointerId: 4, pointerType: "mouse", clientX: 50, clientY: 200 }));
    canvas.dispatch("pointermove", pointerEvent({ pointerId: 4, pointerType: "mouse", button: -1, clientX: 70, clientY: 200 }));
    vi.advanceTimersByTime(600);
    canvas.dispatch("pointerup", pointerEvent({ pointerId: 4, pointerType: "mouse", buttons: 0, clientX: 70, clientY: 200, pressure: 0 }));
    expect(changes[3]!.added[0]!.points[4]).toBe(70);
    surface.destroy();
  });
});
