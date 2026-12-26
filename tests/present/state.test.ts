import { describe, expect, it } from "vitest";
import {
  backspaceNumberDigit,
  clampSlide,
  clearNumberBuffer,
  commitNumberJump,
  computePrefetchSlides,
  createPresentState,
  goEnd,
  goHome,
  goToSlide,
  pushNumberDigit,
  selectPresentPen,
  setChromeVisible,
  setOverviewOpen,
  setPresentTool,
  stepSlide,
  toggleBlackScreen,
  toggleLaser,
  toggleOverview,
} from "../../src/present/state";

describe("present state model", () => {
  it("initializes cleanly at the requested slide and clamps bounds", () => {
    expect(createPresentState({ startSlide: 3, totalSlides: 60, selectedPenIndex: 2 })).toMatchObject({
      currentSlide: 3,
      totalSlides: 60,
      selectedPenIndex: 2,
      tool: "none",
      blackScreen: false,
      overviewOpen: false,
      numberBuffer: "",
    });
    for (const [n, expected] of [
      [0, 1],
      [-5, 1],
      [99, 60],
      [Number.NaN, 1],
    ] as const) {
      expect(clampSlide(n, 60)).toBe(expected);
    }
  });

  it("navigates step, home, end, and explicit jump within bounds", () => {
    let s = createPresentState({ startSlide: 3, totalSlides: 10 });
    expect((s = stepSlide(s, 1)).currentSlide).toBe(4);
    expect((s = stepSlide(s, -2)).currentSlide).toBe(2);
    expect((s = goHome(s)).currentSlide).toBe(1);
    expect((s = stepSlide(s, -1)).currentSlide).toBe(1);
    expect((s = goEnd(s)).currentSlide).toBe(10);
    expect((s = stepSlide(s, 1)).currentSlide).toBe(10);
    expect((s = goToSlide(s, 7)).currentSlide).toBe(7);
  });

  it("handles number jump buffer, leading zeros, backspace, clear, and clamping", () => {
    let s = createPresentState({ startSlide: 3, totalSlides: 60 });
    for (const d of ["0", "4", "2"]) s = pushNumberDigit(s, d);
    expect(s.numberBuffer).toBe("42");

    s = pushNumberDigit(backspaceNumberDigit(s), "7");
    expect(s.numberBuffer).toBe("47");
    s = commitNumberJump(s);
    expect([s.currentSlide, s.numberBuffer]).toEqual([47, ""]);

    for (const d of ["9", "9", "9"]) s = pushNumberDigit(s, d);
    s = commitNumberJump(s);
    expect([s.currentSlide, s.numberBuffer]).toEqual([60, ""]);

    s = clearNumberBuffer(pushNumberDigit(pushNumberDigit(s, "1"), "5"));
    expect([s.currentSlide, s.numberBuffer]).toEqual([60, ""]);
  });

  it("toggles black screen, laser, tools, pen presets, chrome, and overview", () => {
    let s = createPresentState({ startSlide: 1, totalSlides: 5 });
    expect((s = toggleBlackScreen(s)).blackScreen).toBe(true);
    expect((s = toggleBlackScreen(s)).blackScreen).toBe(false);
    expect((s = toggleLaser(s)).tool).toBe("laser");
    expect((s = toggleLaser(s)).tool).toBe("none");
    expect((s = setPresentTool(s, "highlighter")).tool).toBe("highlighter");
    expect((s = setPresentTool(s, "highlighter")).tool).toBe("none");
    expect((s = selectPresentPen(s, 2))).toMatchObject({ tool: "pen", selectedPenIndex: 2 });
    expect((s = setChromeVisible(s, false)).chromeVisible).toBe(false);
    expect((s = toggleOverview(s))).toMatchObject({ overviewOpen: true, chromeVisible: true });
    expect((s = setOverviewOpen(s, false)).overviewOpen).toBe(false);
  });

  it.each([
    [1, 60, [1, 2]],
    [3, 60, [3, 4, 2]],
    [60, 60, [60, 59]],
    [1, 1, [1]],
  ])("computes prefetch slides for slide %i/%i -> %j", (slide, total, expected) => {
    expect(computePrefetchSlides(slide, total)).toEqual(expected);
  });
});
