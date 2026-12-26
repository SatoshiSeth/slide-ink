import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  computeDeckId,
  convertedPdfPathForSource,
  formatSlideFilename,
  generateStrokeId,
  isConvertibleExtension,
  parsePagesFilename,
  parseSlideFilename,
} from "../../src/deck/id";

describe("deck ids and filenames", () => {
  it("computes the first 16 lowercase hex chars of SHA-256 and changes when bytes change", async () => {
    const sample = new TextEncoder().encode("%PDF-1.7 sample deck bytes");
    const expected = createHash("sha256").update(sample).digest("hex").slice(0, 16);
    expect(await computeDeckId(sample)).toBe(expected);
    expect(await computeDeckId(sample.buffer)).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{16}$/);
    expect(await computeDeckId(new TextEncoder().encode("deck-v1"))).not.toBe(
      await computeDeckId(new TextEncoder().encode("deck-v2")),
    );
  });

  it("formats slide filenames with 4-digit zero padding", () => {
    expect(formatSlideFilename(1)).toBe("slide-0001.json");
    expect(formatSlideFilename(60)).toBe("slide-0060.json");
    expect(formatSlideFilename(10000)).toBe("slide-10000.json");
    expect(() => formatSlideFilename(0)).toThrow();
    expect(() => formatSlideFilename(-3)).toThrow();
  });

  it.each([
    ["slide-0001.json", { slide: 1, isConflict: false }],
    ["Slide Ink/abc/slide-0042.json", { slide: 42, isConflict: false }],
    ["slide-0001 2.json", { slide: 1, isConflict: true }],
    ["slide-0015 3.json", { slide: 15, isConflict: true }],
    ["slide-0007 (1).json", { slide: 7, isConflict: true }],
    ["slide-0007 (iPad conflicted copy).json", { slide: 7, isConflict: true }],
    ["slide-0007.sync-conflict-20260101.json", { slide: 7, isConflict: true }],
    ["slide-0007 copy.json", { slide: 7, isConflict: true }],
    ["slide-0001.corrupt-1700000000.json", null],
    ["deck.json", null],
  ])("parses slide filename %s", (name, expected) => {
    expect(parseSlideFilename(name)).toEqual(expected);
  });

  it.each([
    ["pages.json", { isConflict: false }],
    ["Slide Ink/abc/pages.json", { isConflict: false }],
    ["pages 2.json", { isConflict: true }],
    ["pages (conflict).json", { isConflict: true }],
    ["pages.sync-conflict-20261225.json", { isConflict: true }],
    ["pages copy.json", { isConflict: true }],
    ["pages.corrupt-1700000000.json", null],
  ])("parses pages filename %s", (name, expected) => {
    expect(parsePagesFilename(name)).toEqual(expected);
  });

  it("maps convertible presentation extensions and output PDF paths", () => {
    expect(convertedPdfPathForSource("Deck.pptx")).toBe("Deck.pptx.pdf");
    expect(convertedPdfPathForSource("Lectures/Week 1/Deck.key")).toBe("Lectures/Week 1/Deck.key.pdf");
    for (const [ext, ok] of [
      ["pptx", true],
      ["PPT", true],
      ["odp", true],
      ["key", true],
      ["pdf", false],
      ["md", false],
    ] as const) {
      expect(isConvertibleExtension(ext)).toBe(ok);
    }
  });

  it("generates distinct contract-compliant base-36 stroke ids sorted by time", () => {
    const earlier = generateStrokeId(1700000000000);
    const later = generateStrokeId(1700000005000);
    expect(earlier).toMatch(/^[0-9a-z]{9}-[0-9a-z]{8,}$/);
    expect(later).toMatch(/^[0-9a-z]{9}-[0-9a-z]{8,}$/);
    expect(earlier < later).toBe(true);
    const ids = new Set(Array.from({ length: 50 }, () => generateStrokeId()));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^[0-9a-z]{9}-[0-9a-z]{8,}$/);
  });
});
