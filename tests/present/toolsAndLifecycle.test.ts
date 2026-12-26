import { describe, expect, it } from "vitest";
import { resolveInkToolForPresent } from "../../src/present/liveInk";
import { makeSettings } from "../helpers/builders";

describe("resolveInkToolForPresent", () => {
  it("resolves pen presets, pencil, highlighter, and eraser using deck settings including opacity", () => {
    const settings = makeSettings({
      penPresets: [
        { id: "pen-1", label: "Black pen", color: "#111111", width: 2.5, opacity: 0.7 },
        { id: "pen-2", label: "Blue pen", color: "#1d4ed8", width: 3.2, opacity: 0.5 },
        { id: "pen-3", label: "Red pen", color: "#dc2626", width: 4.0, opacity: 1 },
      ],
      pencil: { color: "#475569", width: 4.2, opacity: 0.85 },
      highlighter: { color: "#4ade80", width: 20, opacity: 0.34 },
    });

    expect(resolveInkToolForPresent("pen", 1, settings)).toEqual({
      tool: "pen",
      style: { color: "#1d4ed8", width: 3.2, opacity: 0.5 },
    });
    expect(resolveInkToolForPresent("pencil", 0, settings)).toEqual({
      tool: "pencil",
      style: { color: "#475569", width: 4.2, opacity: 0.85 },
    });
    expect(resolveInkToolForPresent("highlighter", 0, settings)).toEqual({
      tool: "highlighter",
      style: { color: "#4ade80", width: 20, opacity: 0.34 },
    });
    expect(resolveInkToolForPresent("eraser", 0, settings)).toEqual({
      tool: "eraser",
      style: { color: "#000000", width: 12 },
    });
  });

  it("lets Apple Pencil fall back to the deck active tool when bar is in pointer mode", () => {
    expect(resolveInkToolForPresent("none", 0, makeSettings({ activeTool: "pencil" })).tool).toBe("pencil");
    expect(resolveInkToolForPresent("none", 0, makeSettings({ activeTool: "highlighter" })).tool).toBe(
      "highlighter",
    );
    expect(resolveInkToolForPresent("none", 2, makeSettings({ activeTool: "pen" }))).toEqual({
      tool: "pen",
      style: { color: "#dc2626", width: 2.2, opacity: 1 },
    });
  });
});
