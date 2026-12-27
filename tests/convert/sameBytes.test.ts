import { afterEach, describe, expect, it, vi } from "vitest";
import { convertPptx } from "../../src/convert/convert";
import { createFontBook } from "../../src/convert/fonts";
import { createPdf } from "../../src/convert/pdf";
import type { ConvertHost } from "../../src/convert/types";
import { deck, shape, text } from "./deckBuilder";

const ROUND_SHAPES = ["ellipse", "roundRect", "pie", "can", "wave", "gear6"]
  .map((name) => shape(`<a:prstGeom prst="${name}"/>`))
  .join("");
const INEXACT_MATH = ["sin", "cos", "tan", "atan", "atan2", "asin", "acos", "exp", "log", "cbrt"] as const;

function roundLikeAnotherEngine(engine: number): void {
  const view = new DataView(new ArrayBuffer(8));
  for (const name of INEXACT_MATH) {
    const original = Math[name] as (...args: number[]) => number;
    vi.spyOn(Math, name).mockImplementation((...args: number[]) => {
      const value = original(...args);
      if (value === 0 || !Number.isFinite(value)) return value;
      view.setFloat64(0, value);
      view.setBigInt64(0, view.getBigInt64(0) + BigInt(((view.getUint32(4) + engine) % 3) - 1));
      return view.getFloat64(0);
    });
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("converted PDFs have the same bytes every time", () => {
  it("ignores decks converted before and the progress callback", async () => {
    const bytes = deck({ shapes: ROUND_SHAPES + text("Fonts", 'b="1"', '<a:latin typeface="Georgia"/>') });
    const { pdf } = await convertPptx(bytes);
    await convertPptx(deck({ shapes: text("Other äöü", 'i="1"', '<a:latin typeface="Consolas"/>') }));
    await convertPptx(deck({ shapes: text("Fonts and more", "", '<a:latin typeface="Georgia"/>') }));
    const progress: string[] = [];
    const again = await convertPptx(bytes, undefined, (done, total) => progress.push(`${done}/${total}`));
    expect(Buffer.compare(again.pdf, pdf)).toBe(0);
    expect(progress).toContain("1/1");
  });

  it("geometry.ts draws arcs the same in engines that round Math functions differently", async () => {
    const bytes = deck({ shapes: ROUND_SHAPES });
    const { pdf } = await convertPptx(bytes);
    for (let engine = 0; engine < 3; engine++) {
      vi.restoreAllMocks();
      roundLikeAnotherEngine(engine);
      expect(Buffer.compare((await convertPptx(bytes)).pdf, pdf)).toBe(0);
    }
  });

  it("rounds a coordinate just below a half like the half itself", () => {
    const drawAt = (x: number): Uint8Array => {
      const builder = createPdf();
      const page = builder.addPage(720, 540);
      const color = { r: 0, g: 0, b: 0, a: 1 };
      page.fill([["M", x, x], ["L", 200, 200], ["L", x, 200]], { kind: "solid", color });
      page.text(createFontBook().face("Arial", false, false), 12, x + 0.0005, x, "A", color);
      return builder.finish();
    };
    expect(Buffer.compare(drawAt(143.625 - 1e-12), drawAt(143.625))).toBe(0);
  });

  it("text.ts applies the transparency of text drawn by the host only once", async () => {
    let drawnAlpha = 0;
    const host: ConvertHost = {
      rasterText: (_text, _family, _size, _bold, _italic, color) => {
        drawnAlpha = color.a;
        const rgba = new Uint8ClampedArray(16).fill(Math.round(color.a * 255));
        return { rgba, width: 2, height: 2, ascent: 1, advance: 2, scale: 1 };
      },
    };
    const faded = '<a:solidFill><a:srgbClr val="000000"><a:alpha val="50000"/></a:srgbClr></a:solidFill>';
    const { pdf } = await convertPptx(deck({ shapes: text("漢", "", faded) }), host);
    const source = Buffer.from(pdf).toString("latin1");
    expect(source).toContain("/Subtype /Image");
    expect(drawnAlpha * Number(/\/ca ([\d.]+)/.exec(source)?.[1] ?? 1)).toBeCloseTo(0.5, 2);
  });
});
