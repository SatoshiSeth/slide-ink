import { describe, expect, it } from "vitest";
import { StrokeSpatialIndex } from "../../src/ink/spatialIndex";
import { makeLineStroke, makeStroke } from "../helpers/builders";

describe("StrokeSpatialIndex eraser hits", () => {
  it("hits intersecting strokes and misses distant strokes", () => {
    const index = new StrokeSpatialIndex(32);
    index.rebuild([
      makeLineStroke("s1", 10, 50, 90, 50, { width: 2 }),
      makeLineStroke("s2", 10, 120, 90, 120, { width: 2 }),
      makeStroke({ id: "dot", width: 3, pressure: true, points: [150, 50, 0.5, 0] }),
    ]);

    expect(index.queryEraseHits(50, 20, 50, 80, 5).map((s) => s.id)).toEqual(["s1"]);
    expect(index.queryEraseHits(144, 50, 152, 50, 4).map((s) => s.id)).toEqual(["dot"]);
    expect(index.queryEraseHits(10, 85, 90, 85, 5)).toEqual([]);
  });

  it("removes erased strokes and stays fast with 1,500 strokes", () => {
    const index = new StrokeSpatialIndex(32);
    index.rebuild(
      Array.from({ length: 1500 }, (_, i) => {
        const x = 10 + (i % 30) * 30;
        const y = 10 + Math.floor(i / 30) * 10;
        return makeLineStroke(`s-${i}`, x, y, x + 20, y + 4, { width: 2 });
      }),
    );

    const start = performance.now();
    let totalHits = 0;
    for (let step = 0; step < 50; step++) {
      const x = 10 + step * 16;
      const hits = index.queryEraseHits(x, 100, x + 16, 108, 6);
      totalHits += hits.length;
      for (const h of hits) index.remove(h.id);
    }
    expect(totalHits).toBeGreaterThan(0);
    expect(performance.now() - start).toBeLessThan(250);
  });

  it("returns queryBounds strokes sorted by id regardless of insertion order", () => {
    const index = new StrokeSpatialIndex(32);
    const c = makeLineStroke("000000003-cccccccc", 10, 10, 40, 10, { width: 2 });
    const a = makeLineStroke("000000001-aaaaaaaa", 10, 12, 40, 12, { width: 2 });
    const b = makeLineStroke("000000002-bbbbbbbb", 10, 14, 40, 14, { width: 2 });
    index.insert(c);
    index.insert(a);
    index.insert(b);
    const ordered = index.queryBounds({ minX: 0, minY: 0, maxX: 50, maxY: 25 });
    expect(ordered).toEqual([a, b, c]);
    expect([ordered[0], ordered[1], ordered[2]]).toEqual([a, b, c]);
  });
});
