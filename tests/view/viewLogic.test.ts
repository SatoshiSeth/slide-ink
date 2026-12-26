import { readdir, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { DeckLayer, SlideInk, SlideObject, Stroke } from "../../src/contracts";
import { applyLocalChange, createEmptySlideInk } from "../../src/deck/merge";
import { DEFAULT_SETTINGS } from "../../src/deck/types";
import { ClosedDeckHistories, UndoStack } from "../../src/view/UndoStack";
import {
  MAX_CANVAS_PIXELS,
  clampCanvasScale,
  computeScrollAnchor,
  computeVisibleSlideWindow,
  isMostlyInView,
  resolveScrollTopFromAnchor,
  type SlideOffset,
} from "../../src/view/layout";
import { makeStroke } from "../helpers/builders";

function historyWalk() {
  let seq = 0;
  let ink = createEmptySlideInk(1, { width: 800, height: 600 });
  const stack = new UndoStack(() => `gen-${++seq}`);
  const change = (added: Stroke[], removed: Stroke[]) => {
    ink = applyLocalChange(ink, added, removed);
    stack.push({ slide: 1, added, removed });
  };
  const step = (direction: "undo" | "redo") => {
    const transition = stack[direction](() => ink);
    if (transition?.kind === "slide") ink = transition.nextInk;
    return ink.strokes.map((s) => s.color);
  };
  return { stack, change, step, strokes: () => ink.strokes };
}

describe("UndoStack", () => {
  it("follows a restored stroke through older and newer steps without leaving copies", () => {
    const { change, step, strokes } = historyWalk();
    const drawn = makeStroke({ id: "drawn", color: "#111111" });
    const moved = makeStroke({ id: "moved", color: "#222222" });
    change([drawn], []);
    change([moved], [drawn]);
    change([], [moved]);

    const expected = [["#222222"], ["#111111"], []];
    for (let round = 0; round < 3; round++) {
      expect([step("undo"), step("undo"), step("undo")]).toEqual(expected);
      expect(step("undo")).toEqual([]);
      expect([step("redo"), step("redo"), step("redo")]).toEqual([["#111111"], ["#222222"], []]);
      expect(strokes()).toHaveLength(0);
    }
  });

  it("follows strokes and objects restored with a deleted layer", () => {
    let seq = 0;
    const stack = new UndoStack(() => `gen-${++seq}`);
    const stroke = makeStroke({ id: "drawn" });
    const object = { id: "photo", type: "image", file: "a.png", x: 1, y: 1, width: 9, height: 9 } as SlideObject;
    let ink = applyLocalChange(createEmptySlideInk(1, { width: 800, height: 600 }), [stroke], [], [object], []);
    stack.push({ slide: 1, added: [stroke], removed: [], addedObjects: [object], removedObjects: [] });
    ink = applyLocalChange(ink, [], [stroke], [], [object]);
    stack.push({
      kind: "delete-layer",
      layer: { id: "layer", name: "Layer", order: 1 } as unknown as DeckLayer,
      slideRemovals: [{ slide: 1, strokes: [stroke], objects: [object] }],
    });

    const layerStep = stack.undo(() => ink);
    if (layerStep?.kind === "layer") ink = layerStep.slideUpdates[0]!.nextInk;
    expect([ink.strokes.length, ink.objects?.length]).toEqual([1, 1]);
    const drawStep = stack.undo(() => ink);
    if (drawStep?.kind === "slide") ink = drawStep.nextInk;
    expect([ink.strokes.length, ink.objects?.length ?? 0]).toEqual([0, 0]);
  });

  it("keeps the history of the last 12 closed decks and hands each one out once", () => {
    const histories = new ClosedDeckHistories();
    const withStep = () => {
      const { stack, change } = historyWalk();
      change([makeStroke({ id: "s" })], []);
      return stack;
    };
    const first = withStep();
    histories.keep("deck-0", first);
    histories.keep("deck-0", new UndoStack());
    expect(histories.take("deck-0")).toBe(first);
    expect(histories.take("deck-0").canUndo()).toBe(false);

    for (let i = 0; i < 13; i++) histories.keep(`deck-${i}`, withStep());
    expect([0, 1, 12].map((i) => histories.take(`deck-${i}`).canUndo())).toEqual([false, true, true]);
  });

  it("creates fresh stroke ids when undoing a deletion and redoing an addition", () => {
    let seq = 0;
    const stack = new UndoStack(() => `gen-${++seq}`);
    const inks = new Map<number, SlideInk>([[1, createEmptySlideInk(1, { width: 800, height: 600 })]]);

    const s1 = makeStroke({ id: "orig-1", width: 2 });
    inks.set(1, applyLocalChange(inks.get(1)!, [s1], []));
    stack.push({ slide: 1, added: [s1], removed: [] });

    inks.set(1, applyLocalChange(inks.get(1)!, [], [s1]));
    stack.push({ slide: 1, added: [], removed: [s1] });
    expect(inks.get(1)?.strokes).toHaveLength(0);
    expect(inks.get(1)?.deleted).toEqual(["orig-1"]);

    const applyStep = (step: ReturnType<UndoStack["undo"]>) => {
      expect(step?.kind).toBe("slide");
      if (step?.kind === "slide") inks.set(1, step.nextInk);
    };

    applyStep(stack.undo((slide) => inks.get(slide)));
    expect(inks.get(1)?.strokes.map((s) => s.id)).toEqual(["gen-1"]);
    expect(inks.get(1)?.deleted).toEqual(["orig-1"]);

    applyStep(stack.redo((slide) => inks.get(slide)));
    expect(inks.get(1)?.strokes).toHaveLength(0);
    expect(inks.get(1)?.deleted).toEqual(["gen-1", "orig-1"]);

    applyStep(stack.undo((slide) => inks.get(slide)));
    expect(inks.get(1)?.strokes.map((s) => s.id)).toEqual(["gen-2"]);
  });
});

describe("Deck view virtualization and canvas limits", () => {
  it("clamps canvas scale to stay within 16,777,216 pixels", () => {
    const scale = clampCanvasScale(1920, 1080, 6);
    expect(1920 * scale * (1080 * scale)).toBeLessThanOrEqual(MAX_CANVAS_PIXELS + 1);
    expect(clampCanvasScale(800, 600, 2)).toBe(2);
  });

  it("mounts only visible slides and their immediate neighbours across a 60-slide deck", () => {
    const offsets: SlideOffset[] = Array.from({ length: 60 }, (_, i) => ({
      slide: i + 1,
      top: 16 + i * 516,
      height: 500,
    }));
    const atStart = computeVisibleSlideWindow(0, 700, offsets, 1, 7);
    expect(atStart.currentSlide).toBe(1);
    expect(atStart.mountedSlides).toEqual([1, 2, 3]);

    const atMid = computeVisibleSlideWindow(offsets[29]!.top, 700, offsets, 1, 7);
    expect(atMid.currentSlide).toBe(30);
    expect(atMid.mountedSlides).toEqual([29, 30, 31, 32]);
    expect(atMid.mountedSlides.length).toBeLessThanOrEqual(7);
  });

  it("reaches the first and last slide when several fit on a narrow pane", () => {
    const deck = (count: number): SlideOffset[] =>
      Array.from({ length: count }, (_, i) => ({ slide: i + 1, top: 16 + i * 216, height: 200 }));
    const current = (scrollTop: number, offsets: SlideOffset[]) =>
      computeVisibleSlideWindow(scrollTop, 800, offsets, 1, 7).currentSlide;

    const long = deck(20);
    const maxLong = 16 + 19 * 216 + 200 - 800;
    expect(current(0, long)).toBe(1);
    expect(current(maxLong, long)).toBe(20);
    expect(current(maxLong + 90, long)).toBe(20);
    const seenLong = new Set<number>();
    let previous = 0;
    for (let y = 0; y <= maxLong; y += 4) {
      const now = current(y, long);
      expect(now).toBeGreaterThanOrEqual(previous);
      previous = now;
      seenLong.add(now);
    }
    expect(seenLong.size).toBe(20);

    const short = deck(5);
    expect(current(0, short)).toBe(1);
    expect(current(16 + 4 * 216 + 200 - 800, short)).toBe(5);
    expect(current(0, deck(3))).toBe(1);
  });

  it.each([
    [100, 200, 0, 800, true],
    [100, 200, 200, 800, true],
    [100, 200, 201, 800, false],
    [0, 2000, 700, 800, true],
    [0, 200, 900, 800, false],
  ])("isMostlyInView(%i,%i,%i,%i) -> %s", (top, h, scrollTop, vh, expected) => {
    expect(isMostlyInView(top, h, scrollTop, vh)).toBe(expected);
  });

  it("preserves scroll anchor across layout resizes", () => {
    const mk = (height: number): SlideOffset[] =>
      [1, 2, 3].map((slide, i) => ({ slide, top: 16 + i * (height + 16), height }));
    const anchor = computeScrollAnchor(632, 600, mk(400));
    expect(anchor.slide).toBe(2);
    expect(anchor.offsetRatio).toBeCloseTo(0.5, 4);
    expect(resolveScrollTopFromAnchor(anchor, mk(600))).toBeCloseTo(932, 4);
  });
});

describe("Source constraints", () => {
  it("provides safe defaults for pencil and opacity on every tool", () => {
    expect(DEFAULT_SETTINGS.pencil.color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(DEFAULT_SETTINGS.pencil.width).toBeGreaterThan(0);
    expect(DEFAULT_SETTINGS.pencil.opacity).toBe(1);
    expect(DEFAULT_SETTINGS.highlighter.opacity).toBe(0.34);
    for (const preset of DEFAULT_SETTINGS.penPresets) expect(preset.opacity).toBe(1);
  });

  it("never registers gesturestart, gesturechange, gestureend or Node/Electron imports in src/", async () => {
    for (const entry of await readdir("src", { recursive: true })) {
      if (!entry.endsWith(".ts")) continue;
      const content = await readFile(`src/${entry}`, "utf8");
      expect(content).not.toMatch(/gesturestart|gesturechange|gestureend/);
      expect(content).not.toMatch(/from\s+["'](?:node:|electron|fs|path|crypto|os|child_process)/);
    }
  });
});
