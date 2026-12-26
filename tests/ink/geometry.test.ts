import { describe, expect, it } from "vitest";
import { POINT_STRIDE, type Stroke } from "../../src/contracts";
import { compareStrokeDrawOrder, orderStrokesForDraw } from "../../src/ink/strokeOrder";
import {
  clampOpacity,
  computeAveragePencilDarkness,
  computePencilDarkness,
  computePointRadius,
  defaultOpacityForTool,
  getCachedStrokeShape,
  resolveStrokeOpacity,
  resolveStyleOpacity,
  shapePencilPoints,
  shapePoints,
  smoothControls,
  strokeOutline,
} from "../../src/ink/strokeShape";
import { clampCanvasDimensions } from "../../src/ink/surface";
import { makeStroke as buildStroke } from "../helpers/builders";

const makeStroke = (overrides: Partial<Stroke> = {}): Stroke =>
  buildStroke({
    color: "#111827",
    width: 3,
    pressure: true,
    points: [10, 10, 0.5, 0, 20, 15, 0.6, 8, 35, 12, 0.4, 16, 50, 22, 0.7, 24],
    ...overrides,
  });

function windingNumber(poly: number[][], px: number, py: number): number {
  let wn = 0;
  for (let i = 0; i < poly.length; i++) {
    const [ax, ay] = poly[i]! as [number, number];
    const [bx, by] = poly[(i + 1) % poly.length]! as [number, number];
    const side = (bx - ax) * (py - ay) - (px - ax) * (by - ay);
    if (ay <= py && by > py && side > 0) wn++;
    else if (ay > py && by <= py && side < 0) wn--;
  }
  return wn;
}

describe("stroke shaping and outline", () => {
  it("maps medium pressure 0.5 to half width and keeps highlighter/mouse constant", () => {
    expect(computePointRadius(0.5, 4, true, false)).toBeCloseTo(2, 6);
    expect(computePointRadius(0.1, 4, true, false)).toBeLessThan(2);
    expect(computePointRadius(0.95, 4, true, false)).toBeGreaterThan(2);
    for (const [p, w, pr, hl, exp] of [
      [0.1, 14, true, true, 7],
      [0.95, 14, true, true, 7],
      [0.1, 4, false, false, 2],
      [0.95, 4, false, false, 2],
    ] as const) {
      expect(computePointRadius(p, w, pr, hl)).toBeCloseTo(exp, 6);
    }
  });

  it("produces a valid closed polygon for single-point dots, tiny strokes, and contained circles", () => {
    const dotPoly = strokeOutline(makeStroke({ points: [100, 120, 0.5, 0], width: 3 }));
    expect(dotPoly.length).toBeGreaterThanOrEqual(16);
    for (const pt of dotPoly) expect(Math.hypot(pt[0]! - 100, pt[1]! - 120)).toBeCloseTo(1.5, 2);

    expect(
      strokeOutline(makeStroke({ points: [50, 50, 0.5, 0, 50.4, 50.3, 0.55, 8], width: 2.5 })).length,
    ).toBeGreaterThanOrEqual(12);

    const containedPoly = strokeOutline(
      makeStroke({ points: [50, 50, 1.0, 0, 50.2, 50.1, 0.05, 8], width: 10, pressure: true }),
    );
    expect(containedPoly.length).toBeGreaterThanOrEqual(16);
    expect(windingNumber(containedPoly, 50, 50)).not.toBe(0);
  });

  it("preserves sharp corners on MW zigzags without corner cutting", () => {
    const pts = [
      10, 30, 0.5, 0, 14, 20, 0.5, 8, 18, 10, 0.5, 16, 22, 20, 0.5, 24, 26, 30, 0.5, 32,
      30, 20, 0.5, 40, 34, 10, 0.5, 48, 38, 20, 0.5, 56, 42, 30, 0.5, 64,
    ];
    const controls = smoothControls(pts, pts.length / POINT_STRIDE, 2, true, false);
    for (const [idx, val] of [
      [6, 18],
      [7, 10],
      [12, 26],
      [13, 30],
      [18, 34],
      [19, 10],
    ] as const) {
      expect(controls[idx]).toBeCloseTo(val, 4);
    }

    const shaped = getCachedStrokeShape(makeStroke({ points: pts, width: 2 })).shaped;
    let minY = Infinity;
    for (let i = 0; i < shaped.length; i += 3) minY = Math.min(minY, shaped[i + 1]!);
    expect(minY).toBeLessThanOrEqual(10.05);
  });

  it("reduces slow-writing lateral wobble while pinning exact endpoints", () => {
    const pts = Array.from({ length: 31 }, (_, i) => [
      10 + i * 2,
      50 + (i === 0 || i === 30 ? 0 : i % 2 === 0 ? 0.45 : -0.45),
      0.5,
      i * 16,
    ]).flat();
    const controls = smoothControls(pts, 31, 2.4, true, false);
    expect([controls[0], controls[1], controls[90], controls[91]]).toEqual([10, 50, 70, 50]);
    let maxDev = 0;
    for (let i = 2; i < 29; i++) maxDev = Math.max(maxDev, Math.abs(controls[i * 3 + 1]! - 50));
    expect(maxDev).toBeLessThan(0.2);
  });

  it("subdivides long fast curved segments so they stay round at 4x zoom", () => {
    const pts = Array.from({ length: 9 }, (_, i) => {
      const a = (i / 8) * Math.PI * 2;
      return [100 + Math.cos(a) * 60, 100 + Math.sin(a) * 60, 0.5, i * 12];
    }).flat();
    expect(shapePoints(pts, 9, 3, false, false).length / 3).toBeGreaterThan(24);
  });

  it("produces identical centres and radii for live and finished strokes", () => {
    const pts = Array.from({ length: 40 }, (_, i) => {
      const t = i / 39;
      return [20 + t * 180, 60 + Math.sin(t * Math.PI * 3) * 20, 0.2 + 0.7 * Math.sin(t * Math.PI), i * 8];
    }).flat();
    const live = shapePoints(Float64Array.from(pts), 40, 2.5, true, false);
    const finished = getCachedStrokeShape(makeStroke({ points: pts, width: 2.5 })).shaped;
    expect(Array.from(live)).toEqual(Array.from(finished));
  });

  it("fills self-crossing figure-8 and hairpin strokes solid under the nonzero rule", () => {
    const fig8Pts = Array.from({ length: 41 }, (_, i) => {
      const t = (i / 40) * Math.PI * 2;
      return [100 + Math.sin(t) * 40, 100 + Math.sin(2 * t) * 25, 0.5, i * 8];
    }).flat();
    const fig8Stroke = makeStroke({ points: fig8Pts, width: 12, pressure: false, tool: "highlighter" });
    const fig8Poly = strokeOutline(fig8Stroke);
    expect(windingNumber(fig8Poly, 100, 100)).not.toBe(0);
    const shaped8 = getCachedStrokeShape(fig8Stroke).shaped;
    for (let i = 0; i < shaped8.length; i += 3) {
      expect(windingNumber(fig8Poly, shaped8[i]!, shaped8[i + 1]!)).not.toBe(0);
    }

    const hairpinPoly = strokeOutline(
      makeStroke({ points: [20, 50, 0.5, 0, 80, 50, 0.5, 16, 20, 52, 0.5, 32], width: 10, pressure: false }),
    );
    expect(windingNumber(hairpinPoly, 50, 50.5)).not.toBe(0);
    expect(windingNumber(hairpinPoly, 80, 50)).not.toBe(0);
  });

  it("clamps canvas dimensions to WebKit 16,777,216 pixel limit", () => {
    expect(clampCanvasDimensions(960, 540, 2)).toEqual({ width: 1920, height: 1080 });
    const huge = clampCanvasDimensions(4000, 3000, 3);
    expect(huge.width * huge.height).toBeLessThanOrEqual(16_777_216);
    expect(huge.width / huge.height).toBeCloseTo(4 / 3, 2);
  });

  it("clamps stroke and style opacity to [0.05, 1] with tool defaults", () => {
    expect(["pen", "pencil", "highlighter"].map((t) => defaultOpacityForTool(t as Stroke["tool"]))).toEqual([1, 1, 0.34]);
    expect([-1, 0.01, 0.45, 2, Number.NaN].map(clampOpacity)).toEqual([0.05, 0.05, 0.45, 1, 1]);
    expect([
      resolveStrokeOpacity({ tool: "pen" }),
      resolveStrokeOpacity({ tool: "pencil" }),
      resolveStrokeOpacity({ tool: "highlighter" }),
      resolveStrokeOpacity({ tool: "pen", opacity: 0.4 }),
      resolveStrokeOpacity({ tool: "highlighter", opacity: 0.8 }),
      resolveStrokeOpacity({ tool: "pen", opacity: 0.01 }),
      resolveStyleOpacity("highlighter", undefined),
      resolveStyleOpacity("pencil", 0.6),
    ]).toEqual([1, 1, 0.34, 0.4, 0.8, 0.05, 0.34, 0.6]);
  });

  it("varies pencil darkness strongly with pressure and gently with speed while keeping width mostly steady", () => {
    const [rLow, rMid, rHigh] = [0.1, 0.5, 0.95].map((p) => computePointRadius(p, 4, true, false, true)) as [number, number, number];
    expect(rMid).toBeCloseTo(2, 6);
    expect(rHigh / rLow).toBeLessThan(1.35);

    const [dLow, dMid, dHigh] = [0.1, 0.5, 0.95].map((p) => computePencilDarkness(p, 0.25)) as [number, number, number];
    expect(dLow).toBeLessThan(dMid);
    expect(dMid).toBeLessThan(dHigh);
    expect(dHigh / dLow).toBeGreaterThan(2.2);
    expect(computePencilDarkness(0.5, 0.05)).toBeGreaterThan(computePencilDarkness(0.5, 1.2));

    const slowShaped = shapePencilPoints([10, 10, 0.5, 0, 20, 10, 0.5, 100, 30, 10, 0.5, 200], 3, 3, true);
    const fastShaped = shapePencilPoints([10, 10, 0.5, 0, 70, 10, 0.5, 20, 130, 10, 0.5, 40], 3, 3, true);
    expect(slowShaped.at(-1)!).toBeGreaterThan(fastShaped.at(-1)!);

    const light = makeStroke({ tool: "pencil", points: [10, 10, 0.15, 0, 40, 10, 0.15, 40] });
    const heavy = makeStroke({ tool: "pencil", points: [10, 10, 0.9, 0, 40, 10, 0.9, 40] });
    expect(computeAveragePencilDarkness(heavy)).toBeGreaterThan(computeAveragePencilDarkness(light));
  });

  it("orders drawable strokes by layer, then z, then kind, then id", () => {
    const ordered = orderStrokesForDraw([
      makeStroke({ id: "002-pen", tool: "pen", layer: "b", z: 0 }),
      makeStroke({ id: "001-pen", tool: "pen", layer: "a", z: 1 }),
      makeStroke({ id: "003-hl", tool: "highlighter", layer: "a", z: 0 }),
      makeStroke({ id: "004-pencil", tool: "pencil", layer: "a", z: 0 }),
      makeStroke({ id: "002-pen-a", tool: "pen", layer: "a", z: 0 }),
      makeStroke({ id: "005-unk", tool: "brush" as Stroke["tool"], layer: "a", z: 0 }),
    ]);
    expect(ordered.map((s) => s.id)).toEqual(["003-hl", "002-pen-a", "004-pencil", "001-pen", "002-pen"]);
    expect(compareStrokeDrawOrder(ordered[0]!, ordered[1]!)).toBeLessThan(0);
  });
});

describe("strokeOutline on jittery and reversing wide strokes", () => {
  const countHoles = (tool: Stroke["tool"], width: number, xy: number[][]): number => {
    const stroke = makeStroke({
      id: "outline-coverage",
      tool,
      color: "#facc15",
      width,
      pressure: false,
      points: xy.flatMap(([x, y], i) => [x!, y!, 0.5, i * 4]),
    });
    const outline = strokeOutline(stroke);
    const shaped = shapePoints(stroke.points, xy.length, width, false, tool === "highlighter");
    let holes = 0;
    for (let i = 0; i + 2 < shaped.length; i += 3) {
      for (let a = 0; a < 24; a++) {
        for (const reach of [0.3, 0.7, 0.96]) {
          const ang = (a / 24) * Math.PI * 2 + 0.013;
          if (windingNumber(outline, shaped[i]! + Math.cos(ang) * shaped[i + 2]! * reach, shaped[i + 1]! + Math.sin(ang) * shaped[i + 2]! * reach) === 0) {
            holes++;
          }
        }
      }
    }
    return holes;
  };

  it("keeps the round end when a stroke starts by doubling back exactly", () => {
    expect(
      countHoles("highlighter", 23, [[542, 100], [542.4, 100], [542, 100], [541, 100], [530, 100], [500, 100], [470, 100]]),
    ).toBe(0);
  });

  it("has no gaps where closely spaced points jitter on the device pixel grid", () => {
    let seed = 7;
    const rand = (): number => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);
    let holes = 0;
    for (let run = 0; run < 30; run++) {
      const xy = Array.from({ length: 60 }, (_, i) => [
        Math.round((540 - i * 0.3 + rand() * 1.5) / 0.39) * 0.39,
        Math.round((100 + Math.sin(i / 8) * 3 + rand() * 1.5) / 0.39) * 0.39,
      ]);
      holes += countHoles("highlighter", 23, xy);
    }
    expect(holes).toBe(0);
  });
});
