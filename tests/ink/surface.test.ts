import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POINT_STRIDE, type InkChange, type Stroke } from "../../src/contracts";
import { drainInkCounters } from "../../src/ink/counters";
import { mountPencilTestWithController } from "../../src/ink/diagnostics";
import { sharedGpuRenderer } from "../../src/ink/gpuRenderer";
import { createInkSurface, isPencilBusy } from "../../src/ink/index";
import { resetPalmRejectionForTests } from "../../src/ink/palmRejection";
import { createInkSurfaceInternal } from "../../src/ink/surface";
import { makeLineStroke } from "../helpers/builders";
import {
  dispatchPointerStroke,
  dispatchTouch,
  installMockDom,
  makeTouch,
  pointerEvent,
  type MockCanvasContext2D,
  type MockDomEnv,
  type MockElement,
  type MockWebGL2Context,
} from "./mockDom";

describe("ink surface input, palm rejection, cancel, dots, eraser, GPU lifecycle, and gesture rules", () => {
  let env: MockDomEnv;

  beforeEach(() => {
    vi.useFakeTimers();
    resetPalmRejectionForTests();
    drainInkCounters();
    env = installMockDom();
  });

  afterEach(() => {
    env.cleanup();
    vi.useRealTimers();
  });

  function mountSurface(strokes: Stroke[] = [], host = env.host) {
    const changes: InkChange[] = [];
    const actives: boolean[] = [];
    const surface = createInkSurface({
      host: host as unknown as HTMLElement,
      size: { width: 960, height: 540 },
      strokes,
      onChange: (c) => changes.push(c),
      onActiveChange: (a) => actives.push(a),
    });
    return { surface, canvas: host.children[0]!, changes, actives };
  }

  const getSharedGl = () =>
    (sharedGpuRenderer.getCanvasForTests() as unknown as MockElement).getContext(
      "webgl2",
    ) as MockWebGL2Context;

  it("mounts one 2D canvas and never registers gesturestart, gesturechange, or gestureend listeners", () => {
    const { surface, canvas } = mountSurface();
    expect(env.host.children).toHaveLength(1);
    const forbidden = new Set(["gesturestart", "gesturechange", "gestureend"]);
    for (const el of env.allCreatedElements) {
      for (const rec of el.recordedListeners) expect(forbidden.has(rec.type)).toBe(false);
    }

    expect(canvas.style.touchAction).toContain("pan-x");
    expect(canvas.style.touchAction).toContain("pan-y");
    for (const type of ["touchstart", "touchmove"]) {
      expect(canvas.recordedListeners.find((l) => l.type === type)).toMatchObject({
        capture: true,
        passive: false,
      });
    }
    surface.destroy();
  });

  it("leaves finger touches native, blocks stylus touches, and enforces 500 ms palm rejection", () => {
    const { surface, canvas } = mountSurface();
    const [t10, t1, t20, t21] = [
      makeTouch(10, "direct"),
      makeTouch(1, "stylus"),
      makeTouch(20, "direct"),
      makeTouch(21, "direct"),
    ];
    const allowed = { defaultPrevented: false, propagationStopped: false };
    const blocked = { defaultPrevented: true, propagationStopped: true };

    expect(dispatchTouch(canvas, "touchstart", [t10])).toEqual(allowed);
    expect(dispatchTouch(canvas, "touchmove", [t10])).toEqual(allowed);
    expect(dispatchTouch(canvas, "touchstart", [t1])).toEqual(blocked);
    expect(dispatchTouch(canvas, "touchstart", [t20], [t1, t20])).toEqual(blocked);

    dispatchTouch(canvas, "touchend", [t1], [t20]);
    vi.advanceTimersByTime(450);
    expect(dispatchTouch(canvas, "touchstart", [t21], [t20, t21])).toEqual(blocked);

    vi.advanceTimersByTime(100);
    expect(dispatchTouch(canvas, "touchmove", [t21]).defaultPrevented).toBe(true);
    dispatchTouch(canvas, "touchend", [t20, t21], []);
    expect(dispatchTouch(canvas, "touchstart", [makeTouch(30, "direct")])).toEqual(allowed);
    surface.destroy();
  });

  it("ignores hover, records dots and coalesced samples, and excludes predicted samples", () => {
    const { surface, canvas, changes, actives } = mountSurface();

    canvas.dispatch("pointermove", pointerEvent({ buttons: 0, clientX: 50, clientY: 50 }));
    expect([changes.length, actives.length]).toEqual([0, 0]);

    dispatchPointerStroke(canvas, 2, [[120, 80, 0.6]]);
    expect(changes).toHaveLength(1);
    expect(changes[0]!.added[0]!.points).toHaveLength(POINT_STRIDE);

    canvas.dispatch("pointerdown", pointerEvent({ pointerId: 3, clientX: 10, clientY: 10, pressure: 0.4 }));
    canvas.dispatch(
      "pointermove",
      pointerEvent({
        pointerId: 3,
        clientX: 30,
        clientY: 10,
        pressure: 0.6,
        getCoalescedEvents: () => [
          pointerEvent({ pointerId: 3, clientX: 20, clientY: 10, pressure: 0.5 }),
          pointerEvent({ pointerId: 3, clientX: 30, clientY: 10, pressure: 0.6 }),
        ],
        getPredictedEvents: () => [pointerEvent({ pointerId: 3, clientX: 40, clientY: 10, pressure: 0.6 })],
      }),
    );
    env.flushFrames();
    canvas.dispatch("pointerup", pointerEvent({ pointerId: 3, clientX: 30, clientY: 10, buttons: 0 }));

    const pts = changes[1]!.added[0]!.points;
    expect(pts).toHaveLength(3 * POINT_STRIDE);
    expect([pts[0], pts[4], pts[8]]).toEqual([10, 20, 30]);
    surface.destroy();
  });

  it("keeps ink drawn so far when a pointer is cancelled", () => {
    const { surface, canvas, changes, actives } = mountSurface();
    dispatchPointerStroke(
      canvas,
      5,
      [
        [10, 10],
        [40, 30],
        [80, 60],
      ],
      { flush: env.flushFrames, endType: "pointercancel" },
    );

    expect(changes).toHaveLength(1);
    expect(changes[0]!.added[0]!.points).toHaveLength(3 * POINT_STRIDE);
    expect(actives).toEqual([true, false]);
    surface.destroy();
  });

  it("erases whole strokes live and fires a single onChange at gesture end", () => {
    const { surface, canvas, changes } = mountSurface([
      makeLineStroke("a", 20, 50, 80, 50, { color: "#000", width: 2 }),
      makeLineStroke("b", 20, 90, 80, 90, { color: "#000", width: 2 }),
      makeLineStroke("c", 20, 200, 80, 200, { color: "#000", width: 2 }),
    ]);
    surface.setTool("eraser", { color: "#000", width: 12 });

    canvas.dispatch("pointerdown", pointerEvent({ pointerId: 7, clientX: 50, clientY: 30 }));
    for (const y of [60, 110]) {
      canvas.dispatch("pointermove", pointerEvent({ pointerId: 7, clientX: 50, clientY: y }));
      env.flushFrames();
      expect(changes).toHaveLength(0);
    }
    canvas.dispatch("pointerup", pointerEvent({ pointerId: 7, clientX: 50, clientY: 110, buttons: 0 }));

    expect(changes).toHaveLength(1);
    expect(changes[0]!.added).toEqual([]);
    expect(changes[0]!.removed.map((s) => s.id).sort()).toEqual(["a", "b"]);

    dispatchPointerStroke(canvas, 70, [
      [50, 190],
      [50, 210],
    ]);
    expect(changes).toHaveLength(2);
    expect(changes[1]!.removed.map((s) => s.id)).toEqual(["c"]);
    surface.destroy();
  });

  it("does not interrupt wet ink on setStrokes and frees/restores canvas and GPU buffers on release/setScale", () => {
    const { surface, canvas, changes } = mountSurface([
      makeLineStroke("init", 10, 10, 20, 20, { color: "#000", width: 2 }),
    ]);
    const gl = getSharedGl();

    canvas.dispatch("pointerdown", pointerEvent({ pointerId: 8, clientX: 10, clientY: 10 }));
    canvas.dispatch("pointermove", pointerEvent({ pointerId: 8, clientX: 30, clientY: 20 }));
    surface.setStrokes([makeLineStroke("ext", 200, 200, 200, 200, { color: "#000", width: 2 })]);
    canvas.dispatch("pointermove", pointerEvent({ pointerId: 8, clientX: 60, clientY: 40 }));
    canvas.dispatch("pointerup", pointerEvent({ pointerId: 8, clientX: 60, clientY: 40, buttons: 0 }));
    expect(changes).toHaveLength(1);
    expect(changes[0]!.added[0]!.points).toHaveLength(3 * POINT_STRIDE);

    const deletedBefore = gl.deletedBuffers;
    surface.release();
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
    expect(gl.deletedBuffers).toBeGreaterThan(deletedBefore);

    surface.setScale(1, 2);
    expect([canvas.width, canvas.height]).toEqual([1920, 1080]);
    surface.destroy();
  });

  it("never mutates diagnostics DOM during a stroke and flags suspected lost strokes", () => {
    const ctrl = mountPencilTestWithController(env.host as unknown as HTMLElement);
    const descendants = env.host.allDescendants();
    const canvas = descendants.find((el) => el.dataset.testid === "ink-slide-host")!.children[0]!;
    const metricNodes = descendants.filter((el) => (el.dataset.testid ?? "").startsWith("metric-"));
    const countMutations = () => metricNodes.reduce((sum, n) => sum + n.textMutations, 0);

    const beforeMutations = countMutations();
    dispatchTouch(canvas, "touchstart", [makeTouch(1, "stylus")]);
    canvas.dispatch("pointerdown", pointerEvent({ pointerId: 9, clientX: 20, clientY: 20 }));
    for (let i = 1; i <= 10; i++) {
      vi.advanceTimersByTime(16);
      canvas.dispatch("pointermove", pointerEvent({ pointerId: 9, clientX: 20 + i * 10, clientY: 20 + i * 5 }));
      env.flushFrames();
    }
    vi.advanceTimersByTime(500);
    expect(countMutations()).toBe(beforeMutations);

    canvas.dispatch("pointerup", pointerEvent({ pointerId: 9, clientX: 120, clientY: 70, buttons: 0 }));
    dispatchTouch(canvas, "touchend", [makeTouch(1, "stylus")], []);
    vi.advanceTimersByTime(120);
    expect(ctrl.getSnapshot().suspectedLostStrokes).toBe(0);

    dispatchTouch(canvas, "touchstart", [makeTouch(2, "stylus")]);
    dispatchTouch(canvas, "touchend", [makeTouch(2, "stylus")], []);
    vi.advanceTimersByTime(150);
    expect(ctrl.getSnapshot().suspectedLostStrokes).toBe(1);
    ctrl.destroy();
  });

  it("generates padded base36-timestamped ids and rounds finished stroke points", () => {
    const { surface, canvas, changes } = mountSurface();
    canvas.dispatch("pointerdown", pointerEvent({ pointerId: 12, clientX: 10.126, clientY: 20.994, pressure: 0.45678 }));
    vi.advanceTimersByTime(12.6);
    canvas.dispatch("pointermove", pointerEvent({ pointerId: 12, clientX: 35.6789, clientY: 42.3333, pressure: 0.7894 }));
    canvas.dispatch("pointerup", pointerEvent({ pointerId: 12, clientX: 35.6789, clientY: 42.3333, buttons: 0 }));

    const stroke = changes[0]!.added[0]!;
    expect(stroke.id).toMatch(/^[0-9a-z]{9}-[0-9a-z]{8,}$/);
    expect(stroke.points.slice(0, 7)).toEqual([10.13, 20.99, 0.457, 0, 35.68, 42.33, 0.789]);
    expect(Number.isInteger(stroke.points[7])).toBe(true);
    surface.destroy();
  });

  it("keeps setStrokes cheap for unchanged lists and small diffs, and avoids dry re-uploads during writing", () => {
    const strokes = Array.from({ length: 400 }, (_, i) => {
      const col = i % 20;
      const row = Math.floor(i / 20);
      return makeLineStroke(
        `${String(i).padStart(9, "0")}-abcdefgh`,
        10 + col * 45,
        10 + row * 25,
        35 + col * 45,
        15 + row * 25,
        { color: "#111827", width: 2 },
      );
    });
    const { surface, canvas } = mountSurface(strokes);
    const ctx = canvas.getContext("2d") as MockCanvasContext2D;
    const gl = getSharedGl();

    const [baselineDraws, baselineClears, baselineBufferData] = [
      ctx.drawImageCalls,
      ctx.clearRectCalls,
      gl.bufferDataCalls,
    ];

    surface.setStrokes(strokes.slice());
    env.flushFrames();
    expect([ctx.drawImageCalls, ctx.clearRectCalls]).toEqual([baselineDraws, baselineClears]);

    const subDataBeforeUndo = gl.bufferSubDataCalls;
    surface.setStrokes(strokes.slice(0, 399));
    env.flushFrames();
    expect(ctx.drawImageCalls - baselineDraws).toBe(1);
    expect(gl.bufferSubDataCalls).toBe(subDataBeforeUndo);

    canvas.dispatch("pointerdown", pointerEvent({ pointerId: 15, clientX: 50, clientY: 50 }));
    env.flushFrames();
    const bufferDataAfterFirstWet = gl.bufferDataCalls;
    for (let s = 1; s <= 10; s++) {
      canvas.dispatch("pointermove", pointerEvent({ pointerId: 15, clientX: 50 + s * 8, clientY: 50 + s * 4 }));
      env.flushFrames();
    }
    expect(gl.bufferDataCalls).toBe(bufferDataAfterFirstWet);
    expect(gl.bufferDataCalls - baselineBufferData).toBeLessThanOrEqual(1);
    canvas.dispatch("pointerup", pointerEvent({ pointerId: 15, clientX: 130, clientY: 90, buttons: 0 }));
    surface.destroy();
  });

  it("recovers from a lost pointerup on next Pencil pointerdown and from orphan contacting pointermove", () => {
    const { surface, canvas, changes } = mountSurface();

    canvas.dispatch("pointerdown", pointerEvent({ pointerId: 30, clientX: 20, clientY: 20, pressure: 0.5 }));
    canvas.dispatch("pointermove", pointerEvent({ pointerId: 30, clientX: 60, clientY: 40, pressure: 0.6 }));
    env.flushFrames();

    dispatchPointerStroke(canvas, 31, [
      [120, 80, 0.5],
      [160, 90, 0.6],
    ]);
    expect(changes).toHaveLength(2);
    expect(changes.map((c) => c.added[0]!.points.length)).toEqual([2 * POINT_STRIDE, 2 * POINT_STRIDE]);

    canvas.dispatch("pointermove", pointerEvent({ pointerId: 32, clientX: 200, clientY: 100, buttons: 0, pressure: 0 }));
    canvas.dispatch("pointermove", pointerEvent({ pointerId: 32, clientX: 220, clientY: 100, buttons: 1, pressure: 0 }));
    expect(changes).toHaveLength(2);

    canvas.dispatch("pointermove", pointerEvent({ pointerId: 33, clientX: 240, clientY: 110, buttons: 1, pressure: 0.5 }));
    canvas.dispatch("pointermove", pointerEvent({ pointerId: 33, clientX: 280, clientY: 120, buttons: 1, pressure: 0.6 }));
    canvas.dispatch("pointerup", pointerEvent({ pointerId: 33, clientX: 280, clientY: 120, buttons: 0, pressure: 0 }));
    expect(changes).toHaveLength(3);
    expect(changes[2]!.added[0]!.points).toHaveLength(2 * POINT_STRIDE);
    surface.destroy();
  });

  it("shares palm rejection across surfaces, exports isPencilBusy, and rejects pre-Pencil touches", () => {
    const hostB = document.createElement("div") as unknown as MockElement;
    const a = mountSurface([], env.host);
    const b = mountSurface([], hostB);
    const [t90, t91, t92] = [makeTouch(90, "direct"), makeTouch(91, "stylus"), makeTouch(92, "direct")];

    expect(isPencilBusy()).toBe(false);
    expect(dispatchTouch(b.canvas, "touchstart", [t90]).defaultPrevented).toBe(false);

    vi.advanceTimersByTime(40);
    dispatchTouch(a.canvas, "touchstart", [t91]);
    expect(isPencilBusy()).toBe(true);
    expect(dispatchTouch(b.canvas, "touchmove", [t90]).defaultPrevented).toBe(true);
    expect(dispatchTouch(b.canvas, "touchstart", [t92]).defaultPrevented).toBe(true);

    dispatchTouch(a.canvas, "touchend", [t91], []);
    vi.advanceTimersByTime(300);
    expect(isPencilBusy()).toBe(true);
    vi.advanceTimersByTime(250);
    expect(isPencilBusy()).toBe(false);
    expect(dispatchTouch(b.canvas, "touchmove", [t90]).defaultPrevented).toBe(true);
    dispatchTouch(b.canvas, "touchend", [t90, t92], []);

    a.surface.destroy();
    b.surface.destroy();
  });

  it("keeps the shared GL canvas alive for an active surface when another surface releases or destroys", () => {
    const hostB = document.createElement("div") as unknown as MockElement;
    const mk = (host: MockElement) =>
      createInkSurfaceInternal({
        host: host as unknown as HTMLElement,
        size: { width: 960, height: 540 },
        strokes: [],
        onChange: () => {},
        onActiveChange: () => {},
      });
    const surfaceA = mk(env.host);
    const surfaceB = mk(hostB);
    const canvasA = env.host.children[0]!;

    canvasA.dispatch("pointerdown", pointerEvent({ pointerId: 41, clientX: 20, clientY: 20 }));
    for (let i = 1; i <= 8; i++) {
      canvasA.dispatch("pointermove", pointerEvent({ pointerId: 41, clientX: 20 + i * 15, clientY: 30 + i * 5 }));
    }
    env.flushFrames();

    expect(surfaceA.getCanvasPixelInfo().sharedGlWidth).toBeGreaterThan(0);
    surfaceB.release();
    expect(surfaceA.getCanvasPixelInfo().sharedGlWidth).toBeGreaterThan(0);
    surfaceB.destroy();
    expect(surfaceA.getCanvasPixelInfo().sharedGlWidth).toBeGreaterThan(0);

    canvasA.dispatch("pointerup", pointerEvent({ pointerId: 41, clientX: 140, clientY: 70, buttons: 0, pressure: 0 }));
    surfaceA.destroy();
    expect(sharedGpuRenderer.getCanvasSize().width).toBe(0);
  });

  it("uses each coalesced sample timeStamp relative to pointerdown, handles invalid values, and never goes backwards", () => {
    const { surface, canvas, changes } = mountSurface();
    canvas.dispatch("pointerdown", pointerEvent({ pointerId: 50, clientX: 10, clientY: 10, timeStamp: 1000 }));
    vi.advanceTimersByTime(16);
    canvas.dispatch(
      "pointermove",
      pointerEvent({
        pointerId: 50,
        clientX: 40,
        clientY: 10,
        timeStamp: 1016,
        getCoalescedEvents: () =>
          [
            [20, 1004],
            [30, 1010],
            [40, 1016],
          ].map(([clientX, timeStamp]) => pointerEvent({ pointerId: 50, clientX, clientY: 10, timeStamp })),
      }),
    );
    vi.advanceTimersByTime(10);
    canvas.dispatch(
      "pointermove",
      pointerEvent({
        pointerId: 50,
        clientX: 60,
        clientY: 10,
        timeStamp: 1026,
        getCoalescedEvents: () => [
          pointerEvent({ pointerId: 50, clientX: 50, clientY: 10, timeStamp: 1012 }),
          pointerEvent({ pointerId: 50, clientX: 60, clientY: 10, timeStamp: Number.NaN }),
        ],
      }),
    );
    canvas.dispatch("pointerup", pointerEvent({ pointerId: 50, clientX: 60, clientY: 10, buttons: 0, timeStamp: 1028 }));

    const pts = changes[0]!.added[0]!.points;
    const times = Array.from({ length: pts.length / POINT_STRIDE }, (_, i) => pts[i * POINT_STRIDE + 3]);
    expect(times).toEqual([0, 4, 10, 16, 16, 26]);
    surface.destroy();
  });

  it("tiles zoomed viewports cleanly, maps pointers accurately, and defers viewport change during wet ink", () => {
    const changes: InkChange[] = [];
    const surface = createInkSurfaceInternal({
      host: env.host as unknown as HTMLElement,
      size: { width: 960, height: 540 },
      strokes: [],
      onChange: (c) => changes.push(c),
      onActiveChange: () => {},
    });
    const canvas = env.host.children[0]!;
    const zoom1Scale = 1366 / 960;

    surface.setScale(zoom1Scale, 2);
    surface.setViewport({ x: 0, y: 0, width: 960, height: 540 });
    const z1 = surface.getCanvasPixelInfo();
    expect(z1.width * z1.height).toBeLessThanOrEqual(6_000_000);

    surface.setScale(zoom1Scale * 4, 2);
    surface.setViewport({ x: 240, y: 120, width: 240, height: 180 });
    const z4 = surface.getCanvasPixelInfo();
    expect(z4.coverRect.x).toBeGreaterThan(100);
    expect(z4.coverRect.width).toBeLessThan(400);
    expect(z4.width * z4.height).toBeLessThan(10_000_000);
    expect(z4.sharedGlWidth * z4.sharedGlHeight).toBeLessThanOrEqual(16_777_216);

    canvas.rect = {
      left: 50,
      top: 40,
      width: z4.coverRect.width * zoom1Scale * 4,
      height: z4.coverRect.height * zoom1Scale * 4,
    };
    canvas.dispatch("pointerdown", pointerEvent({ pointerId: 60, clientX: 50, clientY: 40 }));
    surface.setViewport({ x: 500, y: 200, width: 240, height: 180 });
    expect(surface.getCanvasPixelInfo().coverRect.x).toBeCloseTo(z4.coverRect.x, 4);

    const midX = 50 + canvas.rect.width * 0.5;
    const midY = 40 + canvas.rect.height * 0.5;
    canvas.dispatch("pointermove", pointerEvent({ pointerId: 60, clientX: midX, clientY: midY }));
    canvas.dispatch("pointerup", pointerEvent({ pointerId: 60, clientX: midX, clientY: midY, buttons: 0, pressure: 0 }));

    const pts = changes[0]!.added[0]!.points;
    expect(pts[0]).toBeCloseTo(z4.coverRect.x, 1);
    expect(pts[1]).toBeCloseTo(z4.coverRect.y, 1);
    expect(pts[4]).toBeCloseTo(z4.coverRect.x + z4.coverRect.width * 0.5, 1);
    expect(pts[5]).toBeCloseTo(z4.coverRect.y + z4.coverRect.height * 0.5, 1);
    expect(surface.getCanvasPixelInfo().coverRect.x).toBeGreaterThan(400);

    surface.setViewport({ x: 0, y: 0, width: 0, height: 0 });
    expect(surface.getCanvasPixelInfo()).toMatchObject({ width: 0, height: 0 });
    surface.destroy();
  });

  it("corrects pointer offset on mid-stroke scroll without reading layout on normal moves", () => {
    const { surface, canvas, changes } = mountSurface();
    canvas.rect = { left: 0, top: 100, width: 960, height: 540 };
    canvas.rectCalls = 0;

    canvas.dispatch("pointerdown", pointerEvent({ pointerId: 61, clientX: 50, clientY: 150, timeStamp: 100 }));
    expect(canvas.rectCalls).toBe(1);
    canvas.dispatch("pointermove", pointerEvent({ pointerId: 61, clientX: 80, clientY: 180, timeStamp: 110 }));
    canvas.dispatch("pointermove", pointerEvent({ pointerId: 61, clientX: 110, clientY: 210, timeStamp: 120 }));
    expect(canvas.rectCalls).toBe(1);

    canvas.rect = { left: 0, top: 20, width: 960, height: 540 };
    env.dispatchWindowScroll(env.host);
    canvas.dispatch("pointermove", pointerEvent({ pointerId: 61, clientX: 140, clientY: 200, timeStamp: 130 }));
    expect(canvas.rectCalls).toBe(2);

    canvas.dispatch("pointerup", pointerEvent({ pointerId: 61, clientX: 140, clientY: 200, buttons: 0, timeStamp: 140 }));
    const pts = changes[0]!.added[0]!.points;
    expect([pts[1], pts[5], pts[9], pts[13]]).toEqual([50, 80, 110, 180]);
    surface.destroy();
  });

  it("handles webglcontextlost by preserving 2D picture and recording ink, then redraws on restore", () => {
    const { surface, canvas, changes } = mountSurface([
      makeLineStroke("s0", 20, 20, 80, 20, { color: "#111827", width: 2 }),
    ]);
    const ctx = canvas.getContext("2d") as MockCanvasContext2D;
    const glCanvas = sharedGpuRenderer.getCanvasForTests() as unknown as MockElement;
    const [clearsBeforeLoss, drawsBeforeLoss] = [ctx.clearRectCalls, ctx.drawImageCalls];

    expect(glCanvas.dispatch("webglcontextlost", {}).defaultPrevented).toBe(true);
    expect(sharedGpuRenderer.isContextLost()).toBe(true);
    expect(drainInkCounters().webglContextLost).toBe(1);

    dispatchPointerStroke(
      canvas,
      80,
      [
        [40, 60],
        [120, 80],
      ],
      { flush: env.flushFrames },
    );
    expect(changes[0]!.added[0]!.points).toHaveLength(2 * POINT_STRIDE);
    expect([ctx.clearRectCalls, ctx.drawImageCalls]).toEqual([clearsBeforeLoss, drawsBeforeLoss]);

    glCanvas.dispatch("webglcontextrestored", {});
    expect(sharedGpuRenderer.isContextLost()).toBe(false);
    expect(ctx.drawImageCalls).toBeGreaterThan(drawsBeforeLoss);
    surface.destroy();
  });

  it("records input and displays a clear error message when WebGL2 cannot start", () => {
    env.cleanup();
    env = installMockDom({ webgl2: false });
    const { surface, canvas, changes } = mountSurface();

    expect(env.host.children.find((el) => el.dataset.testid === "ink-webgl-error")?.textContent).toContain("WebGL2");
    expect(drainInkCounters().webglUnavailable).toBe(1);

    dispatchPointerStroke(canvas, 81, [
      [30, 30],
      [90, 70],
    ]);
    expect(changes[0]!.added[0]!.points).toHaveLength(2 * POINT_STRIDE);
    surface.destroy();
  });

  it("supports Pencil test onSave JSON with raw strokes and separate rAF vs direct draw timing", async () => {
    let savedJson = "";
    const ctrl = mountPencilTestWithController(env.host as unknown as HTMLElement, {
      onSave(report) {
        savedJson = report;
      },
    });
    const descendants = env.host.allDescendants();
    const byId = (id: string) => descendants.find((el) => el.dataset.testid === id)!;
    const canvas = byId("ink-slide-host").children[0]!;

    canvas.dispatch("pointerdown", pointerEvent({ pointerId: 71, clientX: 30, clientY: 30, pressure: 0.4, timeStamp: 10 }));
    canvas.dispatch(
      "pointermove",
      pointerEvent({
        pointerId: 71,
        clientX: 70,
        clientY: 50,
        pressure: 0.6,
        timeStamp: 18,
        getCoalescedEvents: () => [
          pointerEvent({ pointerId: 71, clientX: 50, clientY: 40, pressure: 0.5, timeStamp: 14 }),
          pointerEvent({ pointerId: 71, clientX: 70, clientY: 50, pressure: 0.6, timeStamp: 18 }),
        ],
        getPredictedEvents: () => [
          pointerEvent({ pointerId: 71, clientX: 80, clientY: 55, pressure: 0.6, timeStamp: 22 }),
        ],
      }),
    );
    env.flushFrames();
    canvas.dispatch("pointerup", pointerEvent({ pointerId: 71, clientX: 70, clientY: 50, buttons: 0, timeStamp: 20 }));

    byId("mode-direct").dispatch("click", {});
    canvas.dispatch("pointerdown", pointerEvent({ pointerId: 72, clientX: 100, clientY: 100, pressure: 0.5, timeStamp: 30 }));
    canvas.dispatch("pointermove", pointerEvent({ pointerId: 72, clientX: 140, clientY: 120, pressure: 0.7, timeStamp: 38 }));
    canvas.dispatch("pointerup", pointerEvent({ pointerId: 72, clientX: 140, clientY: 120, buttons: 0, timeStamp: 42 }));

    byId("action-save-results").dispatch("click", {});
    await Promise.resolve();

    const parsed = JSON.parse(savedJson) as {
      capabilities: { hasCoalescedEvents: boolean; hasPredictedEvents: boolean; coalescedEventsPerMove: { max: number } };
      metrics: { inputToDrawMs: { raf: { samples: number }; direct: { samples: number } } };
      rawStrokes: Array<{ drawMode: string; samples: Array<{ x: number; y: number }> }>;
      lostStrokes: { suspectedTotal: number };
    };
    expect(parsed.capabilities).toMatchObject({
      hasCoalescedEvents: true,
      hasPredictedEvents: true,
      coalescedEventsPerMove: { max: 2 },
    });
    expect(parsed.metrics.inputToDrawMs.raf.samples).toBeGreaterThan(0);
    expect(parsed.metrics.inputToDrawMs.direct.samples).toBeGreaterThan(0);
    expect(parsed.rawStrokes).toHaveLength(2);
    expect([parsed.rawStrokes[0]!.drawMode, parsed.rawStrokes[0]!.samples.length, parsed.rawStrokes[1]!.drawMode]).toEqual([
      "raf",
      3,
      "direct",
    ]);
    expect(typeof parsed.lostStrokes.suspectedTotal).toBe("number");
    expect(isPencilBusy()).toBe(true);
    ctrl.destroy();
  });

  it("stores clamped tool opacity on finished strokes and respects defaults", () => {
    const { surface, canvas, changes } = mountSurface();
    const cases = [
      ["pen", { color: "#dc2626", width: 4, opacity: 0.55 }, 91, 20],
      ["highlighter", { color: "#facc15", width: 16 }, 92, 60],
      ["pen", { color: "#1d4ed8", width: 4, opacity: 0.01 }, 93, 100],
    ] as const;
    for (const [tool, style, pointerId, y] of cases) {
      surface.setTool(tool, style);
      dispatchPointerStroke(canvas, pointerId, [
        [20, y],
        [80, y],
      ]);
    }
    expect(changes.map((c) => c.added[0]!.opacity)).toEqual([0.55, 0.34, 0.05]);
    surface.destroy();
  });

  it("modulates pencil stored pressure gently with tilt for USB-C Pencil without affecting pen strokes", () => {
    const { surface, canvas, changes } = mountSurface();
    surface.setTool("pencil", { color: "#334155", width: 3, opacity: 0.9 });
    canvas.dispatch("pointerdown", pointerEvent({ pointerId: 94, clientX: 20, clientY: 20, pressure: 0, tiltX: 0, tiltY: 0 }));
    canvas.dispatch("pointermove", pointerEvent({ pointerId: 94, clientX: 60, clientY: 20, pressure: 0, tiltX: 55, tiltY: 15 }));
    canvas.dispatch("pointerup", pointerEvent({ pointerId: 94, clientX: 60, clientY: 20, buttons: 0, pressure: 0 }));

    const pencilStroke = changes[0]!.added[0]!;
    expect(pencilStroke.tool).toBe("pencil");
    expect(pencilStroke.points[2]).toBe(0.5);
    expect(pencilStroke.points[6]!).toBeLessThan(0.5);
    expect(pencilStroke.points[6]!).toBeGreaterThan(0.3);

    surface.setTool("pen", { color: "#111827", width: 2.2, opacity: 1 });
    canvas.dispatch("pointerdown", pointerEvent({ pointerId: 95, clientX: 20, clientY: 50, pressure: 0, tiltX: 55, tiltY: 15 }));
    canvas.dispatch("pointerup", pointerEvent({ pointerId: 95, clientX: 20, clientY: 50, buttons: 0, pressure: 0 }));
    expect(changes[1]!.added[0]!.points[2]).toBe(0.5);
    surface.destroy();
  });
});
