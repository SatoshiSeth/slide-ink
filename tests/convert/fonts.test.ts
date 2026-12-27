import { unzlibSync } from "fflate";
import { describe, expect, it } from "vitest";
import { FONT_PACK_DATA, FONT_PACK_ENTRIES } from "../../src/convert/fontPack";
import { createFontBook, fontData } from "../../src/convert/fonts";

describe("fonts", () => {
  it("keeps the font pack under 330 KB", () => {
    expect(FONT_PACK_DATA.length).toBeLessThan(330_000);
    expect(FONT_PACK_ENTRIES.length).toBe(16);
  });

  it("maps common office families and aliases sensibly", () => {
    const book = createFontBook();
    expect(fontData(book.face("Calibri", false, false))?.postScriptName).toBe("SlideInkHumanist-Regular");
    expect(fontData(book.face("Calibri Light", true, true))?.postScriptName).toBe("SlideInkHumanist-BoldItalic");
    expect(fontData(book.face("Segoe UI", false, true))?.postScriptName).toBe("SlideInkHumanist-Italic");
    expect(fontData(book.face("Aptos", true, false))?.postScriptName).toBe("SlideInkHumanist-Bold");

    expect(fontData(book.face("Cambria", false, false))?.postScriptName).toBe("SlideInkBook-Regular");
    expect(fontData(book.face("Georgia", false, true))?.postScriptName).toBe("SlideInkBook-Italic");

    expect(fontData(book.face("Arial", false, false))?.postScriptName).toBe("SlideInkSans-Regular");
    expect(fontData(book.face("Helvetica", true, false))?.postScriptName).toBe("SlideInkSans-Bold");
    expect(fontData(book.face("Tahoma", false, false))?.postScriptName).toBe("SlideInkSans-Regular");
    expect(fontData(book.face("Verdana", false, false))?.postScriptName).toBe("SlideInkSans-Regular");
    expect(fontData(book.face("Unknown Custom Font", false, false))?.postScriptName).toBe("SlideInkSans-Regular");

    expect(fontData(book.face("Times New Roman", false, false))?.postScriptName).toBe("SlideInkSerif-Regular");
    expect(fontData(book.face("Times New Roman", true, true))?.postScriptName).toBe("SlideInkSerif-BoldItalic");

    expect(fontData(book.face("Courier New", false, false))?.postScriptName).toBe("SlideInkMono-Regular");
    expect(fontData(book.face("Consolas", true, false))?.postScriptName).toBe("SlideInkMono-Bold");
    expect(fontData(book.face("Menlo", false, false))?.postScriptName).toBe("SlideInkMono-Regular");
  });

  it("slants upright sans and mono faces for italics without storing italic fonts", () => {
    const book = createFontBook();
    const sansReg = fontData(book.face("Arial", false, false))!;
    const sansIt = fontData(book.face("Arial", false, true))!;
    expect(sansIt.id).toBe(sansReg.id);
    expect(sansIt.zlibBytes).toBe(sansReg.zlibBytes);
    expect(sansReg.slant).toBe(0);
    expect(sansIt.slant).toBeGreaterThan(0.2);

    const monoBold = fontData(book.face("Courier New", true, false))!;
    const monoBoldIt = fontData(book.face("Courier New", true, true))!;
    expect(monoBoldIt.id).toBe(monoBold.id);
    expect(monoBoldIt.slant).toBeGreaterThan(0.2);

    const calibriIt = fontData(book.face("Calibri", false, true))!;
    expect(calibriIt.slant).toBe(0);
    expect(calibriIt.postScriptName).toBe("SlideInkHumanist-Italic");
  });

  it("exposes PowerPoint-compatible em metrics and glyph coverage", () => {
    const book = createFontBook();
    const calibri = book.face("Calibri", false, false);
    expect(calibri.ascent + calibri.descent + calibri.lineGap).toBeCloseTo(2500 / 2048, 3);

    const cambria = book.face("Cambria", false, false);
    expect(cambria.ascent + cambria.descent + cambria.lineGap).toBeCloseTo(1.172, 3);

    const arial = book.face("Arial", false, false);
    expect(arial.ascent + arial.descent + arial.lineGap).toBeCloseTo(2355 / 2048, 3);

    const times = book.face("Times New Roman", false, false);
    expect(times.ascent + times.descent + times.lineGap).toBeCloseTo(2355 / 2048, 3);

    const courier = book.face("Courier New", false, false);
    expect(courier.ascent + courier.descent + courier.lineGap).toBeCloseTo(2320 / 2048, 3);
    expect(courier.advance(0x41)).toBeCloseTo(courier.advance(0x69), 5);

    expect(arial.has(0x41)).toBe(true);
    expect(arial.has(0x00e9)).toBe(true);
    expect(arial.has(0x20ac)).toBe(true);
    expect(arial.has(0x2022)).toBe(true);
    expect(arial.has(0x2192)).toBe(true);
    expect(arial.has(0x2264)).toBe(true);
    expect(arial.has(0x25aa)).toBe(true);
    expect(arial.has(0x25cf)).toBe(true);
    expect(arial.has(0x3042)).toBe(false);
    expect(arial.has(0x1f600)).toBe(false);
  });

  it("renames embedded TTFs without reserved font names", () => {
    const book = createFontBook();
    for (const family of ["Calibri", "Cambria", "Arial", "Times New Roman", "Courier New"]) {
      const data = fontData(book.face(family, false, false))!;
      expect(data.postScriptName).not.toMatch(/Carlito|Caladea|Liberation/i);
      const raw = unzlibSync(data.zlibBytes);
      expect(raw.byteLength).toBe(data.rawLength);
      const text = new TextDecoder("latin1").decode(raw);
      expect(text).not.toContain("Carlito");
      expect(text).not.toContain("Caladea");
      expect(text).not.toContain("Liberation");
    }
  });
});
