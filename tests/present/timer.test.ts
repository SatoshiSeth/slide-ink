import { describe, expect, it } from "vitest";
import { PresentTimer, formatClock, formatTimer } from "../../src/present/timer";

describe("present timer and clock", () => {
  it("tracks running, paused, resumed, and reset elapsed time accurately", () => {
    const timer = new PresentTimer();
    expect(timer.isRunning()).toBe(false);
    expect(timer.getElapsedMs(1000)).toBe(0);

    timer.start(1000);
    expect(timer.isRunning()).toBe(true);
    expect(timer.getElapsedMs(6500)).toBe(5500);

    timer.pause(6500);
    expect(timer.isRunning()).toBe(false);
    expect(timer.getElapsedMs(15000)).toBe(5500);

    timer.resume(15000);
    expect(timer.isRunning()).toBe(true);
    expect(timer.getElapsedMs(19500)).toBe(10000);

    expect(timer.toggle(20000)).toBe(false);
    expect(timer.getElapsedMs(25000)).toBe(10500);

    timer.reset(25000);
    expect(timer.isRunning()).toBe(false);
    expect(timer.getElapsedMs(30000)).toBe(0);

    timer.start(30000);
    timer.reset(35000);
    expect(timer.isRunning()).toBe(true);
    expect(timer.getElapsedMs(38000)).toBe(3000);
  });

  it("formats timers and clocks cleanly", () => {
    expect(formatTimer(0)).toBe("00:00");
    expect(formatTimer(65_000)).toBe("01:05");
    expect(formatTimer(3661_000)).toBe("1:01:01");
    expect(formatClock(new Date(2026, 11, 25, 9, 7, 0))).toBe("09:07");
    expect(formatClock(new Date(2026, 11, 25, 15, 42, 0))).toBe("15:42");
  });
});
