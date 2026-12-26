import { expect, it } from "vitest";
import { computeSaveDelay } from "../../src/deck/saveCoordinator";

it("saves after a pause, and within ten seconds of nonstop writing", () => {
  expect(computeSaveDelay(1_000, 1_000)).toBe(800);
  expect(computeSaveDelay(1_000, 10_999)).toBe(800);
  expect(computeSaveDelay(1_000, 11_000)).toBe(0);
});
