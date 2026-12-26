import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InkChange, InkSelection, Stroke } from "../../src/contracts";
import { sharedGpuRenderer } from "../../src/ink/gpuRenderer";
import { cancelActiveFingerPickups, resetPalmRejectionForTests } from "../../src/ink/palmRejection";
import { createInkSurfaceInternal } from "../../src/ink/surface";
import { makeStroke } from "../helpers/builders";
import {
  dispatchMouseTap,
  dispatchPointerStroke,
  dispatchTouch,
  installMockDom,
  makeTouch,
  pointerEvent,
  type MockDomEnv,
  type MockElement,
  type MockWebGL2Context,
} from "./mockDom";

const segStroke = (id: string, x0: number, y0: number, x1: number, y1: number, group?: string): Stroke =>
  makeStroke({
    id,
    width: 3,
    opacity: 1,
    points: [x0, y0, 0.5, 0, (x0 + x1) / 2, (y0 + y1) / 2, 0.5, 16, x1, y1, 0.5, 32],
    ...(group ? { group } : {}),
  });

describe("InkSurface selection, hold-pickup, lasso, and fast drag", () => {
  let env: MockDomEnv;

  beforeEach(() => {
    vi.useFakeTimers();
    resetPalmRejectionForTests();
    env = installMockDom();
  });

  afterEach(() => {
    env.cleanup();
    resetPalmRejectionForTests();
    vi.useRealTimers();
  });

  function setupSurface(initialStrokes: Stroke[], listenSelection = true) {
    const changes: InkChange[] = [];
    const activeStates: boolean[] = [];
    const selections: Array<InkSelection | null> = [];
    const surface = createInkSurfaceInternal({
      host: env.host as unknown as HTMLElement,
      size: { width: 960, height: 540 },
      strokes: initialStrokes,
      onChange: (c) => changes.push(c),
      onActiveChange: (a) => activeStates.push(a),
      ...(listenSelection ? { onSelectionChange: (sel: InkSelection | null) => selections.push(sel) } : {}),
    });
    surface.setScale(1, 2);
    const canvas = env.host.children.find((c) => c.tagName === "CANVAS") as MockElement;
    return { surface, canvas, changes, activeStates, selections };
  }

  it("finger hold picks up a word, drags it without scrolling, and commits once on lift", () => {
    const { canvas, changes, activeStates, selections } = setupSurface([
      segStroke("001-a1", 100, 100, 112, 122),
      segStroke("002-a2", 116, 100, 128, 122),
      segStroke("003-b1", 220, 100, 240, 122),
    ]);

    const tStart = makeTouch(1, "direct", 106, 110);
    expect(dispatchTouch(canvas, "touchstart", [tStart]).defaultPrevented).toBe(false);
    vi.advanceTimersByTime(520);
    expect(selections.at(-1)?.ids).toEqual(["001-a1", "002-a2"]);
    expect(activeStates.at(-1)).toBe(true);

    const tMove = makeTouch(1, "direct", 166, 150);
    expect(dispatchTouch(canvas, "touchmove", [tMove]).defaultPrevented).toBe(true);
    env.flushFrames();

    dispatchTouch(canvas, "touchend", [tMove], []);
    expect(activeStates.at(-1)).toBe(false);
    expect(changes).toHaveLength(1);
    expect(changes[0]!.removed.map((s) => s.id)).toEqual(["001-a1", "002-a2"]);
    expect(changes[0]!.added).toHaveLength(2);
    expect(changes[0]!.added[0]!.points[0]).toBeCloseTo(160, 0);
    expect(changes[0]!.added[0]!.points[1]).toBeCloseTo(140, 0);
    expect(selections.at(-1)?.ids).toEqual(changes[0]!.added.map((s) => s.id));
  });

  it("second finger cancels an active finger pick-up without committing a move", () => {
    const { canvas, changes, activeStates, selections } = setupSurface([segStroke("001-a", 100, 100, 120, 120)]);
    dispatchTouch(canvas, "touchstart", [makeTouch(1, "direct", 110, 110)]);
    vi.advanceTimersByTime(520);
    expect(selections.at(-1)?.ids).toEqual(["001-a"]);

    dispatchTouch(canvas, "touchmove", [makeTouch(1, "direct", 160, 150)]);
    env.flushFrames();

    cancelActiveFingerPickups();
    expect(activeStates.at(-1)).toBe(false);
    expect(changes).toHaveLength(0);
    expect(selections.at(-1)).toBeNull();
  });

  it("finger flick over ink does not pick anything up and does not block scrolling", () => {
    const { canvas, changes, selections } = setupSurface([segStroke("001-a", 100, 100, 120, 120)]);
    const r0 = dispatchTouch(canvas, "touchstart", [makeTouch(1, "direct", 110, 110)]);
    const t2 = makeTouch(1, "direct", 110, 180);
    const r1 = dispatchTouch(canvas, "touchmove", [t2]);
    vi.advanceTimersByTime(600);
    dispatchTouch(canvas, "touchend", [t2], []);

    expect([r0.defaultPrevented, r1.defaultPrevented]).toEqual([false, false]);
    expect([changes.length, selections.length]).toEqual([0, 0]);
  });

  it("resting palm while Pencil is active never picks anything up", () => {
    const { canvas, selections } = setupSurface([segStroke("001-a", 100, 100, 120, 120)]);
    canvas.dispatch("pointerdown", pointerEvent({ pointerId: 10, clientX: 300, clientY: 200 }));
    expect(dispatchTouch(canvas, "touchstart", [makeTouch(2, "direct", 110, 110)]).defaultPrevented).toBe(true);
    vi.advanceTimersByTime(600);
    expect(selections).toHaveLength(0);
  });

  it("Pencil hold picks up ink and vanishes the tiny wet mark without leaving a dot", () => {
    const { canvas, changes, selections } = setupSurface([segStroke("001-a", 100, 100, 130, 120)]);
    canvas.dispatch("pointerdown", pointerEvent({ clientX: 115, clientY: 110, pressure: 0.6 }));
    env.flushFrames();
    vi.advanceTimersByTime(520);
    expect(selections.at(-1)?.ids).toEqual(["001-a"]);

    canvas.dispatch("pointermove", pointerEvent({ clientX: 215, clientY: 160, pressure: 0.6 }));
    env.flushFrames();
    canvas.dispatch("pointerup", pointerEvent({ clientX: 215, clientY: 160, buttons: 0, pressure: 0 }));

    expect(changes).toHaveLength(1);
    expect(changes[0]!.removed.map((s) => s.id)).toEqual(["001-a"]);
    expect(changes[0]!.added).toHaveLength(1);
    expect(changes[0]!.added[0]!.points[0]).toBeCloseTo(200, 0);
  });

  it("quick Pencil dot or stroke over ink never picks up anything", () => {
    const { canvas, changes, selections } = setupSurface([segStroke("001-a", 100, 100, 130, 120)]);
    canvas.dispatch("pointerdown", pointerEvent({ clientX: 115, clientY: 110 }));
    vi.advanceTimersByTime(80);
    canvas.dispatch("pointerup", pointerEvent({ clientX: 115, clientY: 110, buttons: 0, pressure: 0 }));
    expect(selections).toHaveLength(0);
    expect(changes).toHaveLength(1);
    expect([changes[0]!.removed.length, changes[0]!.added.length]).toEqual([0, 1]);
  });

  it("Select tool supports tap, group select, shift-click toggle, lasso, and zero-upload drag", () => {
    const { surface, canvas, changes, selections } = setupSurface([
      segStroke("001-g1", 100, 100, 120, 120, "grp-1"),
      segStroke("002-g2", 180, 100, 200, 120, "grp-1"),
      segStroke("003-s", 320, 100, 350, 120),
    ]);
    surface.setTool("select", { color: "#2563eb", width: 2 });

    dispatchMouseTap(canvas, 110, 110, { pointerId: 1, shiftKey: false });
    expect(selections.at(-1)?.ids).toEqual(["001-g1", "002-g2"]);
    dispatchMouseTap(canvas, 335, 110, { pointerId: 2, shiftKey: true });
    expect(selections.at(-1)?.ids).toEqual(["001-g1", "002-g2", "003-s"]);
    dispatchMouseTap(canvas, 335, 110, { pointerId: 3, shiftKey: true });
    expect(selections.at(-1)?.ids).toEqual(["001-g1", "002-g2"]);

    const drag = { pointerId: 4, pointerType: "mouse", button: 0 };
    canvas.dispatch("pointerdown", { ...drag, buttons: 1, clientX: 115, clientY: 115, shiftKey: false });
    canvas.dispatch("pointermove", { ...drag, buttons: 1, clientX: 125, clientY: 125 });
    env.flushFrames();

    const gl = (sharedGpuRenderer.getCanvasForTests() as unknown as MockElement | null)?.getContext(
      "webgl2",
    ) as MockWebGL2Context | null;
    const uploadsAfterDragStart = gl?.bufferSubDataCalls ?? 0;
    for (let i = 1; i <= 20; i++) {
      canvas.dispatch("pointermove", { ...drag, buttons: 1, clientX: 125 + i * 3, clientY: 125 + i * 2 });
      env.flushFrames();
    }
    expect(gl?.bufferSubDataCalls ?? 0).toBe(uploadsAfterDragStart);

    canvas.dispatch("pointerup", { ...drag, buttons: 0, clientX: 185, clientY: 165 });
    expect(changes).toHaveLength(1);
    expect([changes[0]!.removed.length, changes[0]!.added.length]).toEqual([2, 2]);

    dispatchMouseTap(canvas, 600, 400, { pointerId: 5, shiftKey: false });
    expect(selections.at(-1)).toBeNull();

    dispatchPointerStroke(
      canvas,
      6,
      [
        [300, 80],
        [370, 80],
        [370, 140],
        [300, 140],
        [300, 80],
      ],
      { pointerType: "mouse", flush: env.flushFrames },
    );
    expect(selections.at(-1)?.ids).toEqual(["003-s"]);

    surface.setTool("pen", { color: "#1c1c1e", width: 2.2 });
    expect(selections.at(-1)).toBeNull();
  });

  it("reports the moved ink before the new selection after a mouse drag", () => {
    const order: string[] = [];
    const surface = createInkSurfaceInternal({
      host: env.host as unknown as HTMLElement,
      size: { width: 960, height: 540 },
      strokes: [segStroke("001-a", 100, 100, 120, 120)],
      onChange: (c) => order.push(`change:${c.added.map((s) => s.id).join()}`),
      onActiveChange: () => undefined,
      onSelectionChange: (sel) => order.push(`select:${sel?.ids.join() ?? ""}`),
    });
    surface.setScale(1, 2);
    surface.setTool("select", { color: "#2563eb", width: 2 });
    surface.setSelection(["001-a"]);
    order.length = 0;

    const canvas = env.host.children.find((c) => c.tagName === "CANVAS") as MockElement;
    dispatchPointerStroke(
      canvas,
      1,
      [
        [110, 110],
        [160, 140],
      ],
      { pointerType: "mouse", flush: env.flushFrames },
    );

    expect(order).toHaveLength(2);
    const movedId = order[0]!.replace("change:", "");
    expect(order).toEqual([`change:${movedId}`, `select:${movedId}`]);
  });

  it("keeps ink synced in from another device during a drag", () => {
    const own = segStroke("001-a", 100, 100, 120, 120);
    const synced = segStroke("002-b", 400, 300, 420, 320);
    const { surface, canvas, changes, selections } = setupSurface([own]);
    surface.setTool("select", { color: "#2563eb", width: 2 });
    surface.setSelection(["001-a"]);

    const base = { pointerId: 1, pointerType: "mouse", button: 0 };
    canvas.dispatch("pointerdown", { ...base, buttons: 1, clientX: 110, clientY: 110 });
    canvas.dispatch("pointermove", { ...base, buttons: 1, clientX: 140, clientY: 120 });
    env.flushFrames();
    surface.setStrokes([own, synced]);
    canvas.dispatch("pointermove", { ...base, buttons: 1, clientX: 160, clientY: 140 });
    env.flushFrames();
    canvas.dispatch("pointerup", { ...base, buttons: 0, clientX: 160, clientY: 140 });

    expect(changes).toHaveLength(1);
    expect(changes[0]!.removed.map((s) => s.id)).toEqual(["001-a"]);
    expect(changes[0]!.added[0]!.points[0]).toBeCloseTo(150, 0);
    surface.setSelection(["002-b"]);
    expect(selections.at(-1)?.ids).toEqual(["002-b"]);
  });

  it("never picks up ink when nothing listens for selections", () => {
    const { canvas, changes, activeStates } = setupSurface([segStroke("001-a", 100, 100, 120, 120)], false);
    const t1 = makeTouch(1, "direct", 110, 110);
    dispatchTouch(canvas, "touchstart", [t1]);
    vi.advanceTimersByTime(700);
    dispatchTouch(canvas, "touchend", [t1], []);
    expect(activeStates).toEqual([]);

    vi.advanceTimersByTime(1000);
    canvas.dispatch("pointerdown", pointerEvent({ pointerId: 2, clientX: 110, clientY: 110 }));
    vi.advanceTimersByTime(700);
    canvas.dispatch("pointermove", pointerEvent({ pointerId: 2, clientX: 160, clientY: 140 }));
    env.flushFrames();
    canvas.dispatch("pointerup", pointerEvent({ pointerId: 2, clientX: 160, clientY: 140, buttons: 0 }));
    expect(changes).toHaveLength(1);
    expect([changes[0]!.removed, changes[0]!.added.length]).toEqual([[], 1]);
  });
});
