import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { zlibSync } from "fflate";
import { PDFDocument } from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { describe, expect, it } from "vitest";
import { createFontBook } from "../../src/convert/fonts";
import { createPdf } from "../../src/convert/pdf";
import type { Path } from "../../src/convert/types";
import { inspectPdfWritability } from "../../src/deck/pdfInk";

function rectPath(x: number, y: number, w: number, h: number): Path {
  return [
    ["M", x, y],
    ["L", x + w, y],
    ["L", x + w, y + h],
    ["L", x, y + h],
    ["Z"],
  ];
}

function makeSimplePng(w: number, h: number): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, w, false);
  v.setUint32(4, h, false);
  ihdr[8] = 8;
  ihdr[9] = 2;

  const raw = new Uint8Array(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 3);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      raw[row + 1 + x * 3] = (x * 255) / Math.max(1, w - 1);
      raw[row + 1 + x * 3 + 1] = (y * 255) / Math.max(1, h - 1);
      raw[row + 1 + x * 3 + 2] = 180;
    }
  }
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    let c = 0xffffffff;
    for (let i = 4; i < 8 + data.length; i++) {
      c ^= out[i]!;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    dv.setUint32(8 + data.length, (c ^ 0xffffffff) >>> 0, false);
    return out;
  };
  const parts = [sig, chunk("IHDR", ihdr), chunk("IDAT", zlibSync(raw, { level: 6 })), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

function buildShowcasePdf(): Uint8Array {
  const pdf = createPdf();
  const fonts = createFontBook();
  const page = pdf.addPage(720, 405);

  page.fill(rectPath(0, 0, 720, 405), { kind: "solid", color: { r: 0.98, g: 0.98, b: 0.99, a: 1 } });

  page.fill(rectPath(24, 20, 672, 64), {
    kind: "linear",
    x1: 24,
    y1: 20,
    x2: 696,
    y2: 20,
    stops: [
      { at: 0, color: { r: 0.12, g: 0.25, b: 0.55, a: 1 } },
      { at: 0.5, color: { r: 0.2, g: 0.45, b: 0.72, a: 1 } },
      { at: 1, color: { r: 0.1, g: 0.6, b: 0.65, a: 1 } },
    ],
  });

  page.text(
    fonts.face("Calibri", true, false),
    26,
    40,
    60,
    "Slide Ink Built-in PDF Converter",
    { r: 1, g: 1, b: 1, a: 1 },
  );

  page.text(
    fonts.face("Arial", false, true),
    15,
    40,
    115,
    "Slanted Arial Italic + bullets: \u2022 \u25aa \u25cf \u2192 \u2264 \u20ac",
    { r: 0.15, g: 0.15, b: 0.2, a: 1 },
  );

  page.text(
    fonts.face("Cambria", false, false),
    15,
    40,
    142,
    "Cambria body text with letter spacing",
    { r: 0.1, g: 0.1, b: 0.1, a: 1 },
    0.8,
  );

  page.text(
    fonts.face("Times New Roman", true, true),
    15,
    40,
    168,
    "Times New Roman Bold Italic",
    { r: 0.4, g: 0.1, b: 0.1, a: 1 },
  );

  page.text(
    fonts.face("Courier New", false, true),
    14,
    40,
    194,
    "const fast = true; // Courier Oblique",
    { r: 0.05, g: 0.35, b: 0.2, a: 1 },
  );

  page.fill(rectPath(40, 215, 220, 70), {
    kind: "linear",
    x1: 40,
    y1: 215,
    x2: 260,
    y2: 215,
    stops: [
      { at: 0, color: { r: 0.85, g: 0.2, b: 0.2, a: 1 } },
      { at: 1, color: { r: 0.85, g: 0.2, b: 0.2, a: 0.1 } },
    ],
  });

  page.fill(rectPath(280, 215, 110, 70), {
    kind: "radial",
    cx: 335,
    cy: 250,
    r: 55,
    stops: [
      { at: 0, color: { r: 1, g: 0.9, b: 0.2, a: 1 } },
      { at: 1, color: { r: 0.95, g: 0.45, b: 0.05, a: 0.8 } },
    ],
  });

  page.stroke(
    rectPath(40, 305, 350, 60),
    {
      kind: "linear",
      x1: 40,
      y1: 305,
      x2: 390,
      y2: 365,
      stops: [
        { at: 0, color: { r: 0.1, g: 0.2, b: 0.8, a: 1 } },
        { at: 1, color: { r: 0.8, g: 0.1, b: 0.5, a: 1 } },
      ],
    },
    { width: 3, cap: "round", join: "round", dash: [8, 4] },
  );

  const pngBytes = makeSimplePng(32, 24);
  const img1 = pdf.addImage(pngBytes)!;
  const img2 = pdf.addImage(new Uint8Array(pngBytes))!;
  expect(img2).toBe(img1);
  page.image(img1, { x: 430, y: 110, w: 120, h: 90 });
  page.image(img1, { x: 565, y: 110, w: 120, h: 90 }, 0.45);

  const rgba = new Uint8ClampedArray(16 * 16 * 4);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const i = (y * 16 + x) * 4;
      rgba[i] = 30;
      rgba[i + 1] = 140;
      rgba[i + 2] = 240;
      rgba[i + 3] = Math.round((x / 15) * 255);
    }
  }
  const pxImg = pdf.addPixels(rgba, 16, 16);
  page.image(pxImg, { x: 430, y: 215, w: 255, h: 70 });

  page.save();
  page.clip(rectPath(430, 305, 255, 60));
  page.fill(rectPath(420, 295, 280, 80), { kind: "solid", color: { r: 0.15, g: 0.65, b: 0.4, a: 0.3 } });
  page.restore();

  page.link({ x: 40, y: 20, w: 200, h: 64 }, "https://example.com/slide-ink");

  return pdf.finish();
}

describe("pdf builder", () => {
  it("produces deterministic bytes that open in pdf-lib and pass pdfInk writability", async () => {
    const a = buildShowcasePdf();
    const b = buildShowcasePdf();
    expect(a).toEqual(b);

    const doc = await PDFDocument.load(a, { throwOnInvalidObject: true });
    expect(doc.getPageCount()).toBe(1);
    const box = doc.getPage(0).getMediaBox();
    expect(box.width).toBe(720);
    expect(box.height).toBe(405);

    const writable = await inspectPdfWritability(a);
    expect(writable.ok).toBe(true);
    if (writable.ok) {
      expect(writable.xrefKind).toBe("table");
    }
  });

  it("validates with pdf.js, poppler pdfinfo, pdftotext, and pdftoppm", async () => {
    const bytes = buildShowcasePdf();
    const task = getDocument({ data: new Uint8Array(bytes), useSystemFonts: true });
    const jsDoc = await task.promise;
    expect(jsDoc.numPages).toBe(1);
    const jsPage = await jsDoc.getPage(1);
    const content = await jsPage.getTextContent();
    const joined = content.items.map((item) => ("str" in item ? item.str : "")).join(" ");
    expect(joined).toContain("Slide Ink Built-in PDF Converter");
    expect(joined).toContain("Slanted Arial Italic");
    await task.destroy();

    if (!existsSync("/opt/homebrew/bin/pdfinfo") || !existsSync("/opt/homebrew/bin/pdftotext")) return;
    const dir = mkdtempSync(join(tmpdir(), "slide-ink-pdf-"));
    try {
      const file = join(dir, "showcase.pdf");
      writeFileSync(file, bytes);
      const info = execFileSync("/opt/homebrew/bin/pdfinfo", [file], { encoding: "utf8" });
      expect(info).toContain("Pages:");
      expect(info).toMatch(/Pages:\s+1/);
      expect(info).toContain("720 x 405 pts");

      const extracted = execFileSync("/opt/homebrew/bin/pdftotext", [file, "-"], { encoding: "utf8" });
      expect(extracted).toContain("Slide Ink Built-in PDF Converter");
      expect(extracted).toContain("Slanted Arial Italic");
      expect(extracted).toContain("Cambria body text");
      expect(extracted).toContain("Times New Roman Bold Italic");
      expect(extracted).toContain("const fast = true;");

      if (existsSync("/opt/homebrew/bin/pdftoppm")) {
        const prefix = join(dir, "page");
        execFileSync("/opt/homebrew/bin/pdftoppm", ["-png", "-r", "72", file, prefix]);
        expect(statSync(`${prefix}-1.png`).size).toBeGreaterThan(1000);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deduplicates identical resources and skips redundant operators", () => {
    const pdf = createPdf();
    const fonts = createFontBook();
    const face = fonts.face("Arial", false, false);
    const page = pdf.addPage(400, 300);

    const red = { r: 1, g: 0, b: 0, a: 0.5 };
    const grad = {
      kind: "linear" as const,
      x1: 0,
      y1: 0,
      x2: 100,
      y2: 0,
      stops: [
        { at: 0, color: { r: 1, g: 0, b: 0, a: 1 } },
        { at: 1, color: { r: 0, g: 0, b: 1, a: 1 } },
      ],
    };

    for (let i = 0; i < 5; i++) {
      page.fill(rectPath(i * 10, 10, 8, 8), { kind: "solid", color: red });
      page.fill(rectPath(i * 10, 30, 8, 8), grad);
      page.text(face, 12, 10, 80 + i * 16, "Hello", red);
    }

    const bytes = pdf.finish();
    const text = new TextDecoder("latin1").decode(bytes);
    expect((text.match(/\/ShadingType 2/g) ?? []).length).toBe(1);
    expect((text.match(/\/Type \/ExtGState/g) ?? []).length).toBe(2);
    expect((text.match(/\/Subtype \/Type0/g) ?? []).length).toBe(1);
  });

  it("repeats a picture over an area with one tiling pattern", async () => {
    const pdf = createPdf();
    const page = pdf.addPage(720, 405);
    const tile = pdf.addPixels(new Uint8ClampedArray([255, 0, 0, 255]), 1, 1);
    page.image(tile, { x: 5, y: 10, w: 20, h: 8 }, 0.5, { x: 0, y: 0, w: 720, h: 405 });
    const bytes = pdf.finish();
    const text = Buffer.from(bytes).toString("latin1");
    expect(text.match(/\/PatternType 1 /g)?.length).toBe(1);
    expect(text).toContain("/XStep 1 /YStep 1 /Matrix [20 0 0 8 5 387]");
    expect((await PDFDocument.load(bytes, { throwOnInvalidObject: true })).getPageCount()).toBe(1);
    expect((await inspectPdfWritability(bytes)).ok).toBe(true);
  });

  it("meets the 25-page micro-benchmark speed target", async () => {
    const fonts = createFontBook();
    const calibri = fonts.face("Calibri", false, false);
    const calibriBold = fonts.face("Calibri", true, false);
    const arialIt = fonts.face("Arial", false, true);

    const run = (): Uint8Array => {
      const pdf = createPdf();
      for (let p = 0; p < 25; p++) {
        const page = pdf.addPage(720, 405);
        for (let k = 0; k < 10; k++) {
          page.fill(rectPath(20 + k * 65, 20, 55, 28), {
            kind: "solid",
            color: { r: 0.2, g: 0.4 + k * 0.04, b: 0.7, a: 1 },
          });
        }
        for (let r = 0; r < 60; r++) {
          const f = r % 5 === 0 ? calibriBold : r % 3 === 0 ? arialIt : calibri;
          page.text(
            f,
            12,
            24 + (r % 3) * 230,
            70 + Math.floor(r / 3) * 16,
            `Slide ${p + 1} line ${r + 1}: quick brown fox 12345`,
            { r: 0.1, g: 0.1, b: 0.15, a: 1 },
          );
        }
      }
      return pdf.finish();
    };

    run();
    const times: number[] = [];
    let lastBytes: Uint8Array = new Uint8Array();
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      lastBytes = run();
      times.push(performance.now() - t0);
    }
    const doc = await PDFDocument.load(lastBytes, { throwOnInvalidObject: true });
    expect(doc.getPageCount()).toBe(25);
    expect(Math.min(...times)).toBeLessThan(100);
  });
});
