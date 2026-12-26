import { describe, expect, it } from "vitest";
import {
  areItemsInOneGroup,
  clampMoveDelta,
  clusterNearbyItems,
  computeSelectionBounds,
  deleteStrokes,
  duplicateStrokes,
  expandGroupSelection,
  groupStrokes,
  hasAnyGroupedItem,
  moveStrokes,
  recolorStrokes,
  selectItemsInLoop,
  toggleItemSelection,
  ungroupStrokes,
  type SelectableItem,
} from "../../src/ink/selection";
import { compareStrokeDrawOrder } from "../../src/ink/strokeOrder";
import { makeStroke } from "../helpers/builders";

const item = (id: string, x: number, y: number, width: number, height: number, group?: string): SelectableItem =>
  group ? { id, bounds: { x, y, width, height }, group } : { id, bounds: { x, y, width, height } };

describe("pure selection clustering", () => {
  it("clusters letters in one word without grabbing the next word or next line", () => {
    const items = [
      item("w1-h", 100, 100, 12, 22),
      item("w1-i", 116, 106, 3, 16),
      item("w1-dot", 116, 98, 3, 3),
      item("w1-o", 123, 106, 12, 16),
      item("w2-a", 170, 104, 14, 18),
      item("w2-b", 188, 100, 12, 22),
      item("line2-a", 100, 136, 14, 22),
      item("line2-b", 118, 136, 14, 22),
    ];
    expect(clusterNearbyItems(items, "w1-h")).toEqual(["w1-h", "w1-i", "w1-dot", "w1-o"]);
    expect(clusterNearbyItems(items, "w1-dot")).toEqual(["w1-h", "w1-i", "w1-dot", "w1-o"]);
    expect(clusterNearbyItems(items, "w2-a")).toEqual(["w2-a", "w2-b"]);
    expect(clusterNearbyItems(items, "line2-a")).toEqual(["line2-a", "line2-b"]);
  });

  it("does not bridge two lines through a small period at the bottom of line 1", () => {
    const items = [item("l1-a", 100, 100, 14, 22), item("l1-dot", 116, 121, 3, 3), item("l2-a", 114, 130, 14, 22)];
    expect(clusterNearbyItems(items, "l1-a")).toEqual(["l1-a", "l1-dot"]);
  });

  it("picks the whole group regardless of distance and ignores ungrouped neighbours", () => {
    const items = [
      item("g1", 40, 40, 20, 20, "grp-1"),
      item("near-ungrouped", 45, 45, 16, 16),
      item("g2", 620, 380, 20, 20, "grp-1"),
      item("other-grp", 625, 385, 18, 18, "grp-2"),
    ];
    expect(clusterNearbyItems(items, "g1")).toEqual(["g1", "g2"]);
    expect(clusterNearbyItems(items, "near-ungrouped")).toEqual(["near-ungrouped"]);
  });

  it("does not swallow an oversized slide frame when picking a word inside it", () => {
    const items = [
      item("frame", 10, 10, 900, 500),
      item("word-a", 120, 120, 14, 22),
      item("word-b", 138, 120, 14, 22),
      item("far-word", 500, 300, 14, 22),
    ];
    expect(clusterNearbyItems(items, "word-a")).toEqual(["word-a", "word-b"]);
  });
});

describe("loop selection and group toggles", () => {
  it("selects items mostly inside a loop and expands groups", () => {
    const items = [
      item("in-1", 100, 100, 30, 20),
      item("in-grouped", 140, 110, 20, 20, "gA"),
      item("far-grouped", 500, 400, 20, 20, "gA"),
      item("mostly-out", 190, 100, 100, 20),
      item("far-out", 400, 400, 30, 30),
    ];
    expect(selectItemsInLoop(items, [80, 80, 210, 80, 210, 160, 80, 160])).toEqual([
      "in-1",
      "in-grouped",
      "far-grouped",
    ]);
  });

  it("uses actual stroke sample points when provided", () => {
    const diag = makeStroke({
      id: "diag",
      points: [100, 100, 0.5, 0, 110, 110, 0.5, 10, 120, 120, 0.5, 20, 130, 130, 0.5, 30, 250, 250, 0.5, 40],
    });
    const items = [item("diag", 98, 98, 154, 154)];
    const loop = [90, 90, 145, 90, 145, 145, 90, 145];
    expect(selectItemsInLoop(items, loop)).toEqual([]);
    expect(selectItemsInLoop(items, loop, { getSamplePoints: (id) => (id === "diag" ? diag.points : null) })).toEqual(["diag"]);
  });

  it("toggles single items and whole groups with shift-click", () => {
    const items = [item("a", 10, 10, 10, 10), item("g1", 50, 10, 10, 10, "grp"), item("g2", 80, 10, 10, 10, "grp")];
    expect(expandGroupSelection(items, ["g1"])).toEqual(["g1", "g2"]);
    const afterAdd = toggleItemSelection(items, ["a"], "g1");
    expect(afterAdd).toEqual(["a", "g1", "g2"]);
    expect(toggleItemSelection(items, afterAdd, "g2")).toEqual(["a"]);
  });
});

describe("clampMoveDelta and immutable stroke transforms", () => {
  it("clamps moves so at least part of the selection stays on the slide", () => {
    const slide = { width: 960, height: 540 };
    const bounds = { x: 100, y: 100, width: 80, height: 40 };
    expect(bounds.x + bounds.width + clampMoveDelta(bounds, -500, 0, slide).dx).toBeGreaterThanOrEqual(24);
    expect(bounds.x + clampMoveDelta(bounds, 2000, 0, slide).dx).toBeLessThanOrEqual(slide.width - 24);

    const tinyDot = { x: 50, y: 50, width: 2, height: 2 };
    const dotLeft = clampMoveDelta(tinyDot, -500, -500, slide);
    expect(tinyDot.x + dotLeft.dx).toBeGreaterThanOrEqual(0);
    expect(tinyDot.y + dotLeft.dy).toBeGreaterThanOrEqual(0);
  });

  it("preserves unknown fields, immutability, and relative stacking order across random new ids", () => {
    const s1 = makeStroke({ id: "000000001-aaaa", points: [10, 20, 0.5, 0, 30, 40, 0.6, 16], layer: "layer-1", z: 0, futureProp: "keep-1" });
    const s2 = makeStroke({ id: "000000002-bbbb", points: [20, 20, 0.5, 0, 40, 40, 0.6, 16], layer: "layer-1", z: 0, futureProp: "keep-2" });
    const s3 = makeStroke({ id: "000000003-cccc", points: [30, 20, 0.5, 0, 50, 40, 0.6, 16], layer: "layer-1", z: 0, futureProp: "keep-3" });
    const origPoints = s1.points.slice();
    const outOfOrderIds = ["000000999-zzzz", "000000999-aaaa", "000000999-mmmm"];
    let cursor = 0;

    const moved = moveStrokes([s3, s1, s2], 15, -5, { width: 960, height: 540 }, () => outOfOrderIds[cursor++]!);
    expect(s1.points).toEqual(origPoints);
    expect(moved.change.removed.map((s) => s.id)).toEqual([s1.id, s2.id, s3.id]);
    expect(moved.change.added.map((s) => (s as unknown as Record<string, unknown>).futureProp)).toEqual([
      "keep-1",
      "keep-2",
      "keep-3",
    ]);
    expect(compareStrokeDrawOrder(moved.change.added[0]!, moved.change.added[1]!)).toBeLessThan(0);
    expect(compareStrokeDrawOrder(moved.change.added[1]!, moved.change.added[2]!)).toBeLessThan(0);
    expect(moved.change.added[0]!.points.slice(0, 2)).toEqual([25, 15]);
  });

  it("handles group, ungroup, duplicate with fresh group ids, recolor, and delete", () => {
    const a = makeStroke({ id: "001-a", points: [10, 10, 0.5, 0, 20, 20, 0.5, 10], extra: 42 });
    const b = makeStroke({ id: "002-b", points: [30, 10, 0.5, 0, 40, 20, 0.5, 10] });

    const grouped = groupStrokes([a, b], "grp-x");
    expect(grouped.change.removed).toHaveLength(2);
    expect(grouped.change.added.every((s) => s.group === "grp-x")).toBe(true);
    expect((grouped.change.added[0] as unknown as Record<string, unknown>).extra).toBe(42);

    const gItems = grouped.change.added.map((s) => item(s.id, 0, 0, 10, 10, s.group));
    expect([areItemsInOneGroup(gItems, grouped.ids), hasAnyGroupedItem(gItems, grouped.ids)]).toEqual([true, true]);

    const dup = duplicateStrokes(grouped.change.added, 18, 18, { width: 960, height: 540 });
    expect([dup.change.removed.length, dup.change.added.length]).toEqual([0, 2]);
    expect(dup.change.added[0]!.group).toBeTruthy();
    expect(dup.change.added[0]!.group).not.toBe("grp-x");
    expect(dup.change.added[0]!.group).toBe(dup.change.added[1]!.group);

    const recolored = recolorStrokes(grouped.change.added, "#dc2626");
    expect(recolored.change.added.every((s) => s.color === "#dc2626" && s.group === "grp-x")).toBe(true);

    const ungrouped = ungroupStrokes(grouped.change.added);
    expect(ungrouped.change.added.every((s) => !("group" in s))).toBe(true);

    const del = deleteStrokes(ungrouped.change.added);
    expect([del.change.added.length, del.change.removed.length, del.ids]).toEqual([0, 2, []]);
    expect(computeSelectionBounds([item("x", 10, 20, 30, 40)])).toEqual({ x: 10, y: 20, width: 30, height: 40 });
  });
});
