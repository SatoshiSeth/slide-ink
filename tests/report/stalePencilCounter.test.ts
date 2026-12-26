import { beforeEach, describe, expect, it } from "vitest";
import { drainInkCounters } from "../../src/ink/counters";
import {
  handleSharedTouchStart,
  isPencilBusy,
  notePenPointerDown,
  notePenPointerUp,
  releaseStalePencil,
  resetPalmRejectionForTests,
} from "../../src/ink/palmRejection";

const touchEvent = (...types: string[]): TouchEvent => {
  const touches = types.map((touchType, identifier) => ({ identifier, touchType }));
  return { touches, changedTouches: touches } as unknown as TouchEvent;
};

beforeEach(() => {
  resetPalmRejectionForTests();
  drainInkCounters();
});

describe("stale Pencil release counting", () => {
  it("counts once when a surface owns the Pencil and both surface and view touch handlers run", () => {
    const owner = Symbol("surface");
    let finished = 0;
    handleSharedTouchStart(touchEvent("stylus"), 100);
    notePenPointerDown(owner, 100, () => {
      finished++;
      notePenPointerUp(owner, 200);
    });

    handleSharedTouchStart(touchEvent("direct"), 4_000);
    releaseStalePencil(touchEvent("direct"), 4_000);

    expect(finished).toBe(1);
    expect(isPencilBusy(4_000)).toBe(false);
    const snap = drainInkCounters();
    expect(snap.staleReleased).toBe(1);
  });

  it("counts once when no surface owns the Pencil", () => {
    handleSharedTouchStart(touchEvent("stylus"), 100);
    releaseStalePencil(touchEvent("direct"), 4_000);

    expect(isPencilBusy(4_000)).toBe(false);
    const snap = drainInkCounters();
    expect(snap.staleReleased).toBe(1);
  });

  it("does not count when the Pencil is not stale yet or still touching", () => {
    handleSharedTouchStart(touchEvent("stylus"), 100);
    releaseStalePencil(touchEvent("direct"), 500);
    releaseStalePencil(touchEvent("stylus", "direct"), 4_000);

    const snap = drainInkCounters();
    expect(snap.staleReleased).toBe(0);
  });
});
