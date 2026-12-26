import { describe, expect, it } from "vitest";
import { LASER_TRAIL_TTL_MS, LaserTrail } from "../../src/present/laser";

describe("laser trail model", () => {
  it("adds clamped normalized points, fades alpha over time, and prunes expired points", () => {
    const trail = new LaserTrail(400);
    trail.add(0.2, 0.3, 1000);
    trail.add(0.4, 0.5, 1100);
    trail.add(1.5, -0.2, 1200);

    const mid = trail.getRenderedPoints(1200);
    expect(mid).toHaveLength(3);
    expect(mid[0]?.alpha).toBeCloseTo(0.5, 2);
    expect(mid[1]?.alpha).toBeCloseTo(0.75, 2);
    expect(mid[2]).toMatchObject({ x: 1, y: 0, alpha: 1 });

    const later = trail.getRenderedPoints(1450);
    expect(later).toHaveLength(2);
    expect(trail.hasPoints(1700)).toBe(false);
    expect(trail.getSnapshot(1700)).toEqual([]);
  });

  it("caps trail length and clears immediately", () => {
    const trail = new LaserTrail(LASER_TRAIL_TTL_MS);
    for (let i = 0; i < 100; i++) {
      trail.add(i / 100, 0.5, 1000 + i * 2);
    }
    expect(trail.getSnapshot(1200).length).toBeLessThanOrEqual(64);
    trail.clear();
    expect(trail.hasPoints(1200)).toBe(false);
  });
});
