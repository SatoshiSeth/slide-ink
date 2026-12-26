import { PDFDocument, PDFName, PDFString, StandardFonts, degrees } from "pdf-lib";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import type { DeckLayer, SlideImage, SlideInk, SlideTextBox, Stroke } from "../../src/contracts";
import type { InsertedPage } from "../../src/deck/pages";
import { DEFAULT_SETTINGS, type SlideInkSettings } from "../../src/deck/types";

export const TINY_PNG = Uint8Array.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0,
  0, 0, 144, 119, 83, 222, 0, 0, 0, 12, 73, 68, 65, 84, 8, 215, 99, 248, 207, 192, 0, 0, 3, 1, 1,
  0, 24, 221, 141, 176, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);

export const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
  a.byteLength === b.byteLength && a.every((v, i) => v === b[i]);

export const makeStroke = (overrides: Partial<Stroke> & Record<string, unknown> = {}): Stroke =>
  ({
    id: "s1",
    tool: "pen",
    color: "#1c1c1e",
    width: 2.5,
    pressure: false,
    points: [10, 10, 0.5, 0, 50, 40, 0.5, 16],
    ...overrides,
  }) as Stroke;

export const makeLineStroke = (
  id: string,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  overrides: Partial<Stroke> = {},
): Stroke => makeStroke({ id, points: [x0, y0, 0.5, 0, x1, y1, 0.5, 16], ...overrides });

export function makeFigure8Points(cx = 300, cy = 200, rx = 80, ry = 55, steps = 48): number[] {
  const pts: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = (i / steps) * Math.PI * 2;
    pts.push(cx + Math.sin(t) * rx, cy + Math.sin(2 * t) * ry, 0.35 + 0.5 * (0.5 + 0.5 * Math.cos(t)), i * 12);
  }
  return pts;
}

export const makeSlideInk = (
  slide: number,
  strokes: Stroke[] = [],
  overrides: Partial<SlideInk> = {},
): SlideInk => ({
  version: 1,
  slide,
  size: { width: 720, height: 405 },
  strokes,
  deleted: [],
  ...overrides,
});

export const makeInkByIds = (
  slide: number,
  strokeIds: string[],
  overrides: Partial<SlideInk> = {},
): SlideInk => makeSlideInk(slide, strokeIds.map((id) => makeStroke({ id })), overrides);

export const makeTextBox = (id: string, overrides: Partial<SlideTextBox> = {}): SlideTextBox => ({
  id,
  type: "text",
  x: 100,
  y: 100,
  width: 200,
  height: 80,
  text: "Hello",
  font: "sans",
  size: 20,
  color: "#1c1c1e",
  ...overrides,
});

export const makeImageObj = (
  id: string,
  file = "photo.png",
  overrides: Partial<SlideImage> = {},
): SlideImage => ({ id, type: "image", file, x: 40, y: 60, width: 120, height: 80, ...overrides });

export const makeLayer = (id: string, order: number, overrides: Partial<DeckLayer> = {}): DeckLayer => ({
  id,
  name: `Layer ${order + 1}`,
  order,
  hidden: false,
  locked: false,
  updatedAt: 0,
  ...overrides,
});

export const makeInsertedMeta = (
  key: number,
  after: number,
  style: InsertedPage["style"] = "blank",
  width = 720,
  height = 405,
): InsertedPage => ({ key, after, style, width, height, insertedAt: 1000, updatedAt: 1000 });

export const makeSettings = (overrides: Partial<SlideInkSettings> = {}): SlideInkSettings => ({
  ...DEFAULT_SETTINGS,
  penPresets: [
    { ...DEFAULT_SETTINGS.penPresets[0] },
    { ...DEFAULT_SETTINGS.penPresets[1] },
    { ...DEFAULT_SETTINGS.penPresets[2] },
  ],
  pencil: { ...DEFAULT_SETTINGS.pencil },
  highlighter: { ...DEFAULT_SETTINGS.highlighter },
  viewStates: {},
  ...overrides,
});

export interface PdfPageSpec {
  width?: number;
  height?: number;
  rotate?: number;
  cropBox?: [number, number, number, number];
  text?: string;
  image?: boolean;
  userUnit?: number;
}

export async function makePdf(
  pages: number | PdfPageSpec[] = 1,
  options: { useObjectStreams?: boolean; title?: string; blobBytes?: number; encrypted?: boolean; signed?: boolean } = {},
): Promise<Uint8Array> {
  const specs: PdfPageSpec[] =
    typeof pages === "number"
      ? Array.from({ length: pages }, (_, i) => ({ width: 720, height: 450, text: `Original ${i + 1}` }))
      : pages;
  const doc = await PDFDocument.create();
  if (options.title) doc.setTitle(options.title);
  const font = specs.some((s) => s.text !== undefined) ? await doc.embedFont(StandardFonts.Helvetica) : null;
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i]!;
    const page = doc.addPage([spec.width ?? 720, spec.height ?? 450]);
    if (spec.cropBox) page.setCropBox(...spec.cropBox);
    if (spec.rotate) page.setRotation(degrees(spec.rotate));
    if (spec.userUnit) page.node.set(PDFName.of("UserUnit"), doc.context.obj(spec.userUnit));
    if (spec.text && font) page.drawText(spec.text, { x: 40, y: 200, size: 18, font });
    if (spec.image) page.drawImage(await doc.embedPng(TINY_PNG), { x: 40, y: 40, width: 64, height: 64 });
    if (i === 0 && options.blobBytes && options.blobBytes > 0) {
      page.node.set(
        doc.context.obj("Blob"),
        doc.context.register(doc.context.stream(new Uint8Array(options.blobBytes))),
      );
    }
  }
  if (options.encrypted) {
    doc.context.trailerInfo.Encrypt = doc.context.register(
      doc.context.obj({
        Filter: PDFName.of("Standard"),
        V: 2,
        R: 3,
        Length: 128,
        P: -4,
        O: PDFString.of("01234567890123456789012345678901"),
        U: PDFString.of("01234567890123456789012345678901"),
      }),
    );
  }
  if (options.signed) {
    const sigDict = doc.context.register(
      doc.context.obj({
        Type: PDFName.of("Sig"),
        Filter: PDFName.of("Adobe.PPKLite"),
        ByteRange: [0, 10, 20, 30],
        Contents: PDFString.of("abcd"),
      }),
    );
    const sigField = doc.context.register(
      doc.context.obj({ FT: PDFName.of("Sig"), T: PDFString.of("Signature1"), V: sigDict }),
    );
    doc.catalog.set(PDFName.of("AcroForm"), doc.context.obj({ Fields: [sigField], SigFlags: 3 }));
  }
  return doc.save({ useObjectStreams: options.useObjectStreams ?? false });
}

export async function withPdfJs<T>(
  bytes: Uint8Array,
  fn: (doc: Awaited<ReturnType<typeof pdfjsLib.getDocument>["promise"]>) => Promise<T>,
): Promise<T> {
  const task = pdfjsLib.getDocument({ data: new Uint8Array(bytes) });
  const doc = await task.promise;
  try {
    return await fn(doc);
  } finally {
    await task.destroy();
  }
}
