import { describe, expect, it } from "vitest";
import { orderSlideItemsForDraw } from "../../src/ink/strokeOrder";
import { makeLayer, makeStroke, makeTextBox } from "../helpers/builders";

const labels = (items: ReturnType<typeof orderSlideItemsForDraw>): string[] =>
  items.map((item) => (item.kind === "stroke" ? `s:${item.stroke.id}` : `o:${item.object.id}`));

describe("Slide item draw order", () => {
  it("draws objects before highlighters and pens within a layer", () => {
    const layers = [makeLayer("layer-1", 0)];
    const objects = [makeTextBox("obj-1", { layer: "layer-1", z: 0 })];
    const strokes = [
      makeStroke({ id: "pen-1", tool: "pen", layer: "layer-1", z: 0 }),
      makeStroke({ id: "hl-1", tool: "highlighter", layer: "layer-1", z: 0 }),
    ];
    expect(labels(orderSlideItemsForDraw(strokes, objects, layers))).toEqual(["o:obj-1", "s:hl-1", "s:pen-1"]);
  });

  it("orders by layer and leaves hidden layers out of presenting-style rendering", () => {
    const layers = [makeLayer("layer-1", 0), makeLayer("layer-2", 1, { hidden: true })];
    const objects = [
      makeTextBox("top-hidden", { layer: "layer-2", z: 0 }),
      makeTextBox("bottom", { layer: "layer-1", z: 0 }),
    ];
    const strokes = [makeStroke({ id: "bottom-pen", layer: "layer-1", z: 0 })];
    expect(labels(orderSlideItemsForDraw(strokes, objects, layers, true))).toEqual(["o:bottom", "s:bottom-pen"]);
    expect(labels(orderSlideItemsForDraw(strokes, objects, layers, false))).toEqual([
      "o:bottom",
      "s:bottom-pen",
      "o:top-hidden",
    ]);
  });

  it("uses origin for the id tiebreak so moving an object keeps its place", () => {
    const layers = [makeLayer("layer-1", 0)];
    const b = makeTextBox("b", { layer: "layer-1", z: 0 });
    expect(labels(orderSlideItemsForDraw([], [b, makeTextBox("a", { layer: "layer-1", z: 0 })], layers))).toEqual([
      "o:a",
      "o:b",
    ]);
    expect(
      labels(orderSlideItemsForDraw([], [b, makeTextBox("moved", { layer: "layer-1", z: 0, origin: "a" })], layers)),
    ).toEqual(["o:moved", "o:b"]);
  });
});
