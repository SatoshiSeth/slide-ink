import { beforeEach, expect, it } from "vitest";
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

beforeEach(resetPalmRejectionForTests);

it("finishes a stroke whose Pencil up was lost, so a finger can scroll again", () => {
  const owner = Symbol("surface");
  let finished = 0;
  handleSharedTouchStart(touchEvent("stylus"), 100);
  notePenPointerDown(owner, 100, () => {
    finished++;
    notePenPointerUp(owner, 200);
  });
  expect(isPencilBusy(5_000)).toBe(true);
  releaseStalePencil(touchEvent("direct"), 600);
  expect(finished).toBe(0);
  releaseStalePencil(touchEvent("direct"), 4_000);
  expect(finished).toBe(1);
  expect(isPencilBusy(5_000)).toBe(false);
});

it("keeps blocking a palm while the Pencil is still touching", () => {
  handleSharedTouchStart(touchEvent("stylus"), 100);
  notePenPointerDown(Symbol("surface"), 100, () => {
    throw new Error("stroke was cut");
  });
  releaseStalePencil(touchEvent("stylus", "direct"), 4_000);
  expect(isPencilBusy(5_000)).toBe(true);
});
