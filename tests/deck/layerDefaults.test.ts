import { describe, expect, it } from "vitest";
import type { DeckLayer } from "../../src/contracts";
import {
  addLayer,
  createDefaultDeckLayers,
  deleteLayer,
  isItemLayerHidden,
  pickDrawableLayerId,
  reorderLayer,
  resolveItemLayerId,
  setLayerHidden,
  setLayerLocked,
} from "../../src/deck/layers";
import { orderStrokesForDraw } from "../../src/ink/strokeOrder";
import { makeStroke } from "../helpers/builders";

const live = (layers: readonly DeckLayer[]): string[] =>
  layers.filter((l) => !l.deleted).map((l) => l.id);

describe("Ink written before layers existed", () => {
  it("stays on the original layer when another layer is moved below it and hidden", () => {
    const { file, layer } = addLayer(createDefaultDeckLayers());
    const below = reorderLayer(file, layer.id, "down");
    expect(live(below.layers)).toEqual([layer.id, "layer-1"]);
    const hidden = setLayerHidden(below, layer.id, true);
    expect(resolveItemLayerId(undefined, hidden.layers)).toBe("layer-1");
    expect(isItemLayerHidden(undefined, hidden.layers)).toBe(false);
    const drawn = orderStrokesForDraw(
      [makeStroke({ id: "old", points: [0, 0, 0.5, 0] }), makeStroke({ id: "new", layer: layer.id, points: [0, 0, 0.5, 0] })],
      hidden.layers,
      true,
    );
    expect(drawn.map((s) => s.id)).toEqual(["old"]);
  });

  it("falls back to the lowest layer once the original layer is deleted", () => {
    const { file, layer } = addLayer(createDefaultDeckLayers());
    expect(resolveItemLayerId(undefined, deleteLayer(file, "layer-1").layers)).toBe(layer.id);
  });
});

describe("Layer used for drawing while presenting", () => {
  it("keeps the active layer when it can be drawn on, falls back when hidden or locked, and keeps active if none available", () => {
    const { file, layer } = addLayer(createDefaultDeckLayers());
    expect(pickDrawableLayerId(file.layers, "layer-1")).toBe("layer-1");
    expect(pickDrawableLayerId(file.layers, layer.id)).toBe(layer.id);
    expect(pickDrawableLayerId(setLayerHidden(file, "layer-1", true).layers, "layer-1")).toBe(layer.id);
    expect(pickDrawableLayerId(setLayerLocked(file, layer.id, true).layers, layer.id)).toBe("layer-1");
    expect(pickDrawableLayerId(setLayerLocked(createDefaultDeckLayers(), "layer-1", true).layers, "layer-1")).toBe(
      "layer-1",
    );
  });
});
