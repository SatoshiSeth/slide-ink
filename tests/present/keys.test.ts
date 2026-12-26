import { describe, expect, it } from "vitest";
import { resolvePresentKey } from "../../src/present/keys";

describe("present keys and presentation remotes", () => {
  const idle = { overviewOpen: false, numberBuffer: "" };

  it.each([
    [{ key: "ArrowRight" }, idle, { type: "next" }],
    [{ key: "ArrowDown" }, idle, { type: "next" }],
    [{ key: "PageDown" }, idle, { type: "next" }],
    [{ key: " " }, idle, { type: "next" }],
    [{ key: "Enter" }, idle, { type: "next" }],
    [{ key: "ArrowLeft" }, idle, { type: "prev" }],
    [{ key: "ArrowUp" }, idle, { type: "prev" }],
    [{ key: "PageUp" }, idle, { type: "prev" }],
    [{ key: "Backspace" }, idle, { type: "prev" }],
    [{ key: "Home" }, idle, { type: "home" }],
    [{ key: "End" }, idle, { type: "end" }],
    [{ key: "b" }, idle, { type: "toggle-black" }],
    [{ key: "B" }, idle, { type: "toggle-black" }],
    [{ key: "." }, idle, { type: "toggle-black" }],
    [{ key: "l" }, idle, { type: "toggle-laser" }],
    [{ key: "L" }, idle, { type: "toggle-laser" }],
    [{ key: "4" }, idle, { type: "digit", digit: "4" }],
    [{ key: "Enter" }, { overviewOpen: false, numberBuffer: "42" }, { type: "commit-jump" }],
    [{ key: "Backspace" }, { overviewOpen: false, numberBuffer: "42" }, { type: "backspace" }],
    [{ key: "z", metaKey: true }, idle, { type: "undo" }],
    [{ key: "z", ctrlKey: true, shiftKey: true }, idle, { type: "redo" }],
    [{ key: "y", ctrlKey: true }, idle, { type: "redo" }],
    [{ key: "Escape" }, { overviewOpen: true, numberBuffer: "" }, { type: "close-overview" }],
    [{ key: "Escape" }, { overviewOpen: false, numberBuffer: "12" }, { type: "clear-jump" }],
    [{ key: "Escape" }, idle, { type: "exit" }],
    [{ key: "p", metaKey: true }, idle, { type: "swallow" }],
    [{ key: "k", ctrlKey: true }, idle, { type: "swallow" }],
    [{ key: "a" }, idle, { type: "swallow" }],
    [{ key: "q", metaKey: true }, idle, { type: "pass" }],
    [{ key: "f", metaKey: true, ctrlKey: true }, idle, { type: "pass" }],
  ] as const)("resolves %j to %j", (event, ctx, expected) => {
    expect(resolvePresentKey(event, ctx)).toEqual(expected);
  });
});
