import {
  BlendMode,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFOperator,
  PDFOperatorNames as Ops,
  PDFRef,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  type PDFFont,
  type PDFImage,
  type PDFPage,
} from "pdf-lib";
import type {
  DeckLayer,
  InkModule,
  SlideInk,
  SlideObject,
  SlideSize,
  SlideTextBox,
} from "../contracts";
import { detectImageKind } from "../ink/imageImport";
import { orderSlideItemsForDraw, type DrawableSlideItem } from "../ink/strokeOrder";
import { averagePencilCoverage, resolveStrokeOpacity } from "../ink/strokeShape";
import {
  DEFAULT_TEXT_FONT_SIZE,
  TEXT_BULLET_CHAR,
  canEncodeTextWinAnsi,
  layoutTextBox,
  rasterizeTextBoxToPng,
  resolveStandardFont,
  type TextBoxLayout,
} from "../ink/textLayout";
import { parseColorToRgb } from "../util/color";
import { clamp, finiteOr, round2 } from "../util/numbers";
import { SLIDE_INK_PAGE_KEY } from "./pdfPages";

export interface PdfBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

type Affine = readonly [number, number, number, number, number, number];

export interface DrawSlideInkState {
  sharedPencil: { patternRef: PDFRef; colorSpaceRef: PDFRef } | null;
  gsCache: Map<string, PDFRef>;
}

export interface DrawSlideInkOptions {
  cropBox?: PdfBox;
  rotation?: number;
  originX?: number;
  originY?: number;
  state?: DrawSlideInkState;
  layers?: readonly DeckLayer[];
  orderedItems?: readonly DrawableSlideItem[];
  images?: ReadonlyMap<string, PDFImage>;
  textImages?: ReadonlyMap<string, PDFImage>;
  fonts?: ReadonlyMap<string, PDFFont>;
}

export interface ExportDeckWithInkOptions {
  layers?: readonly DeckLayer[];
  readImageBytes?: (file: string) => Promise<Uint8Array | null>;
  rasterizeTextBox?: (box: SlideTextBox) => Promise<Uint8Array | null>;
  onWarning?: (message: string) => void;
  pageOrder?: readonly number[];
  orderedBySlide?: Iterable<readonly DrawableSlideItem[]>;
}

export interface PreparedObjectAssets {
  images: Map<string, PDFImage>;
  textImages: Map<string, PDFImage>;
  fonts: Map<string, PDFFont>;
}

const name = (s: string): PDFName => PDFName.of(s);
const pdfNum = (value: number, digits = 3): PDFNumber => PDFNumber.of(Number(value.toFixed(digits)));
const op = PDFOperator.of;
const rawOp = (text: string): PDFOperator => PDFOperator.of(text as unknown as Ops);
const colorStringCache = new Map<string, { rg: string; scn: string }>();

function formatFixed3(value: number): string {
  if (!(value > -1e12 && value < 1e12)) return PDFNumber.of(Number(value.toFixed(3))).toString();
  const s = value.toFixed(3);
  let end = s.length;
  if (s.charCodeAt(end - 1) === 48) {
    end--;
    if (s.charCodeAt(end - 1) === 48) {
      end--;
      if (s.charCodeAt(end - 1) === 48) end -= 2;
    }
    if (end === 2 && s.charCodeAt(0) === 45 && s.charCodeAt(1) === 48) return "0";
    return s.slice(0, end);
  }
  return s;
}

function negateFormatted(s: string): string {
  if (s === "0") return "0";
  return s.charCodeAt(0) === 45 ? s.slice(1) : `-${s}`;
}

function getStrokeColorStrings(color: string): { rg: string; scn: string } {
  const cached = colorStringCache.get(color);
  if (cached) return cached;
  const c = parseColorToRgb(color);
  const scn = `${pdfNum(c.r, 4).toString()} ${pdfNum(c.g, 4).toString()} ${pdfNum(c.b, 4).toString()}`;
  const entry = {
    rg: `${PDFNumber.of(c.r).toString()} ${PDFNumber.of(c.g).toString()} ${PDFNumber.of(c.b).toString()} rg`,
    scn: `${scn} /SiPencilPat scn`,
  };
  if (colorStringCache.size >= 256) colorStringCache.clear();
  colorStringCache.set(color, entry);
  return entry;
}

export function intersectPdfBoxes(mediaBox: PdfBox, cropBox: PdfBox): PdfBox {
  const x0 = Math.max(mediaBox.x, cropBox.x);
  const y0 = Math.max(mediaBox.y, cropBox.y);
  const x1 = Math.min(mediaBox.x + mediaBox.width, cropBox.x + cropBox.width);
  const y1 = Math.min(mediaBox.y + mediaBox.height, cropBox.y + cropBox.height);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : mediaBox;
}

function normalizeRotation(angle: number): 0 | 90 | 180 | 270 {
  const norm = ((Math.round(angle) % 360) + 360) % 360;
  return norm === 90 || norm === 180 || norm === 270 ? norm : 0;
}

export function getDisplayedSlideSize(cropBox: PdfBox, rotation: number): SlideSize {
  const rot = normalizeRotation(rotation);
  return rot === 90 || rot === 270
    ? { width: cropBox.height, height: cropBox.width }
    : { width: cropBox.width, height: cropBox.height };
}

function slideToPdfTransform(cropBox: PdfBox, rotation: number, sx: number, sy: number): Affine {
  const rot = normalizeRotation(rotation);
  if (rot === 90) return [0, sx, sy, 0, cropBox.x, cropBox.y];
  if (rot === 180) return [-sx, 0, 0, sy, cropBox.x + cropBox.width, cropBox.y];
  if (rot === 270) return [0, -sx, -sy, 0, cropBox.x + cropBox.width, cropBox.y + cropBox.height];
  return [sx, 0, 0, -sy, cropBox.x, cropBox.y + cropBox.height];
}

export function slidePointToPdfPoint(
  u: number,
  v: number,
  cropBox: PdfBox,
  rotation: number,
): [number, number] {
  const [a, b, c, d, e, f] = slideToPdfTransform(cropBox, rotation, 1, 1);
  return [a * u + c * v + e, b * u + d * v + f];
}

function colorToPdfRgb(color: string) {
  const c = parseColorToRgb(color);
  return rgb(c.r, c.g, c.b);
}

function composeAffine(p: Affine, c: Affine): Affine {
  return [
    p[0] * c[0] + p[2] * c[1],
    p[1] * c[0] + p[3] * c[1],
    p[0] * c[2] + p[2] * c[3],
    p[1] * c[2] + p[3] * c[3],
    p[0] * c[4] + p[2] * c[5] + p[4],
    p[1] * c[4] + p[3] * c[5] + p[5],
  ];
}

function objectLocalTransform(obj: SlideObject, boxWidth: number, boxHeight: number): Affine {
  const rad = ((obj.rotation ?? 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const cx = obj.x + obj.width * 0.5;
  const cy = obj.y + obj.height * 0.5;
  return [
    cos,
    sin,
    sin,
    -cos,
    cx - cos * boxWidth * 0.5 - sin * boxHeight * 0.5,
    cy - sin * boxWidth * 0.5 + cos * boxHeight * 0.5,
  ];
}

export function textBoxRenderKey(box: SlideTextBox): string {
  return JSON.stringify([
    box.text,
    box.font,
    box.size,
    box.color,
    box.bold ?? false,
    box.italic ?? false,
    box.underline ?? false,
    box.bullets ?? false,
    box.align ?? "left",
    box.background ?? null,
    box.width,
    box.height,
  ]);
}

export function collectItemImageFiles(
  inkBySlide: ReadonlyMap<number, SlideInk>,
  layers?: readonly DeckLayer[],
): string[] {
  const files = new Set<string>();
  for (const ink of inkBySlide.values()) {
    if (!ink.objects?.length) continue;
    for (const item of orderSlideItemsForDraw([], ink.objects, layers, true)) {
      if (item.kind === "object" && item.object.type === "image") files.add(item.object.file);
    }
  }
  return Array.from(files);
}

export function exportedPdfPath(deckPath: string): string {
  return `${deckPath.toLowerCase().endsWith(".pdf") ? deckPath.slice(0, -4) : deckPath} (ink).pdf`;
}

export function ensureSharedPencilPattern(pdfDoc: PDFDocument): {
  patternRef: PDFRef;
  colorSpaceRef: PDFRef;
} {
  const ops: string[] = [];
  let state = 0x9e3779b9;
  const nextRand = (): number => {
    state = (Math.imul(state ^ (state >>> 15), 0x85ebca6b) + 0xc2b2ae35) >>> 0;
    return state / 4294967296;
  };
  for (let i = 0; i < 110; i++) {
    ops.push(
      `${formatFixed3(nextRand() * 12)} ${formatFixed3(nextRand() * 12)} ` +
        `${formatFixed3(0.55 + nextRand() * 0.65)} ${formatFixed3(0.55 + nextRand() * 0.65)} re`,
    );
  }
  ops.push("f");
  const ctx = pdfDoc.context;
  const patternRef = ctx.register(
    ctx.flateStream(ops.join("\n"), {
      Type: "Pattern",
      PatternType: 1,
      PaintType: 2,
      TilingType: 1,
      BBox: [0, 0, 12, 12],
      XStep: 12,
      YStep: 12,
      Resources: ctx.obj({}),
    }),
  );
  const csArray = PDFArray.withContext(ctx);
  csArray.push(name("Pattern"));
  csArray.push(name("DeviceRGB"));
  return { patternRef, colorSpaceRef: ctx.register(csArray) };
}

function ensurePageDictResource(
  pdfDoc: PDFDocument,
  pageNode: PDFPage["node"],
  category: string,
  entryName: string,
  ref: PDFRef,
): void {
  pageNode.normalizedEntries();
  const resDict = pageNode.Resources();
  if (!resDict) return;
  const catKey = name(category);
  const existing = resDict.lookup(catKey);
  const catDict = existing instanceof PDFDict ? existing : pdfDoc.context.obj({});
  if (catDict !== existing) resDict.set(catKey, catDict);
  catDict.set(name(entryName), ref);
}

function drawTextBoxObject(
  page: PDFPage,
  box: SlideTextBox,
  layout: TextBoxLayout,
  boxHeight: number,
  options: DrawSlideInkOptions,
): void {
  if (!layout.winAnsiSafe) {
    const image = options.textImages?.get(textBoxRenderKey(box));
    if (image) page.drawImage(image, { x: 0, y: 0, width: box.width, height: boxHeight });
    return;
  }
  if (box.background) {
    page.drawRectangle({
      x: 0,
      y: 0,
      width: box.width,
      height: boxHeight,
      color: colorToPdfRgb(box.background),
    });
  }
  const font = options.fonts?.get(String(resolveStandardFont(box.font, box.bold, box.italic)));
  if (!font) return;
  const color = colorToPdfRgb(box.color);
  const size = Math.max(6, finiteOr(box.size, DEFAULT_TEXT_FONT_SIZE));

  for (const line of layout.lines) {
    const baseline = boxHeight - line.baselineY;
    if (line.hasBullet) page.drawText(TEXT_BULLET_CHAR, { x: line.bulletX, y: baseline, size, font, color });
    if (line.text.length > 0) {
      page.drawText(line.text, { x: line.x, y: baseline, size, font, color });
      if (box.underline) {
        page.drawRectangle({
          x: line.x,
          y: boxHeight - line.underlineY - line.underlineThickness,
          width: line.width,
          height: line.underlineThickness,
          color,
        });
      }
    }
  }
}

function drawSlideObject(
  page: PDFPage,
  obj: SlideObject,
  options: DrawSlideInkOptions,
  pageTransform: Affine,
  originX: number,
  originY: number,
  getAlphaGsRef: (alpha: number) => { name: string; ref: PDFRef },
): void {
  const ops: PDFOperator[] = [pushGraphicsState()];
  const alpha = clamp(finiteOr(obj.opacity, 1), 0.05, 1);
  if (alpha < 0.9995) {
    const gs = getAlphaGsRef(alpha);
    ensurePageDictResource(page.doc, page.node, "ExtGState", gs.name, gs.ref);
    ops.push(op(Ops.SetGraphicsStateParams, [name(gs.name)]));
  }
  const image = obj.type === "image" ? options.images?.get(obj.file) : undefined;
  if (obj.type === "image" && !image) return;
  const layout = obj.type === "text" ? layoutTextBox(obj) : undefined;
  const boxHeight = layout ? Math.max(obj.height, layout.boxHeight) : obj.height;

  const [a, b, c, d, e, f] = composeAffine(
    pageTransform,
    objectLocalTransform(obj, obj.width, boxHeight),
  );
  ops.push(
    op(Ops.ConcatTransformationMatrix, [
      pdfNum(a, 4),
      pdfNum(b, 4),
      pdfNum(c, 4),
      pdfNum(d, 4),
      pdfNum(e - originX, 4),
      pdfNum(f - originY, 4),
    ]),
  );
  page.pushOperators(...ops);
  if (obj.type === "image") page.drawImage(image!, { x: 0, y: 0, width: obj.width, height: boxHeight });
  else drawTextBoxObject(page, obj, layout!, boxHeight, options);
  page.pushOperators(popGraphicsState());
}

export function drawSlideInkOnPage(
  page: PDFPage,
  slideInk: SlideInk,
  strokeOutline: InkModule["strokeOutline"],
  options?: DrawSlideInkOptions,
): boolean {
  const orderedItems =
    options?.orderedItems ??
    orderSlideItemsForDraw(slideInk.strokes, slideInk.objects, options?.layers, true);
  if (orderedItems.length === 0) return false;

  const pdfDoc = page.doc;
  const state: DrawSlideInkState = options?.state ?? {
    sharedPencil: null,
    gsCache: new Map<string, PDFRef>(),
  };
  const cropBox = options?.cropBox ?? intersectPdfBoxes(page.getMediaBox(), page.getCropBox());
  const rotation = options?.rotation ?? page.getRotation().angle;
  const originX = options?.originX ?? 0;
  const originY = options?.originY ?? 0;
  const displayed = getDisplayedSlideSize(cropBox, rotation);
  const scaleX = slideInk.size.width > 0 ? displayed.width / slideInk.size.width : 1;
  const scaleY = slideInk.size.height > 0 ? displayed.height / slideInk.size.height : 1;

  const getAlphaGsRef = (alpha: number): { name: string; ref: PDFRef } => {
    const q = clamp(round2(alpha), 0.02, 1);
    const key = `SiGs${Math.round(q * 100)}`;
    let ref = state.gsCache.get(key);
    if (!ref) {
      ref = pdfDoc.context.register(
        pdfDoc.context.obj({ Type: "ExtGState", ca: q, CA: q, BM: "Normal" }),
      );
      state.gsCache.set(key, ref);
    }
    return { name: key, ref };
  };

  if (orderedItems.some((item) => item.kind === "stroke" && item.stroke.tool === "pencil")) {
    state.sharedPencil ??= ensureSharedPencilPattern(pdfDoc);
    ensurePageDictResource(pdfDoc, page.node, "Pattern", "SiPencilPat", state.sharedPencil.patternRef);
    ensurePageDictResource(
      pdfDoc,
      page.node,
      "ColorSpace",
      "SiPatCS",
      state.sharedPencil.colorSpaceRef,
    );
  }

  const pageTransform = slideToPdfTransform(cropBox, rotation, scaleX, scaleY);
  const [ta, tb, tc, td, te, tf] = pageTransform;
  const zeroOrigin = originX === 0 && originY === 0;
  const oxStr = PDFNumber.of(-originX).toString();
  const oyStr = PDFNumber.of(-originY).toString();
  const originTransform = `1 0 0 1 ${oxStr} ${oyStr} cm\n1 0 0 1 0 0 cm\n1 0 0 -1 0 0 cm`;

  for (const item of orderedItems) {
    if (item.kind === "object") {
      drawSlideObject(page, item.object, options ?? {}, pageTransform, originX, originY, getAlphaGsRef);
      continue;
    }
    const stroke = item.stroke;
    const outline = strokeOutline(stroke);
    if (outline.length < 3) continue;

    const isPencil = stroke.tool === "pencil";
    const lines: string[] = [];
    const pencilLines: string[] | null = isPencil ? [] : null;
    for (let k = 0; k < outline.length; k++) {
      const pt = outline[k]!;
      if (pt[0] === undefined || pt[1] === undefined) continue;
      const px = ta * pt[0] + tc * pt[1] + te;
      const py = tb * pt[0] + td * pt[1] + tf;
      const sx = formatFixed3(px);
      const sy = formatFixed3(-py);
      const opCode = lines.length === 0 ? "m" : "l";
      lines.push(`${sx} ${sy} ${opCode}`);
      if (pencilLines) {
        const p2x = zeroOrigin ? sx : formatFixed3(px - originX);
        const p2y = zeroOrigin ? negateFormatted(sy) : formatFixed3(py - originY);
        pencilLines.push(`${p2x} ${p2y} ${opCode}`);
      }
    }
    if (lines.length < 3) continue;

    const col = getStrokeColorStrings(stroke.color);
    const opacity = resolveStrokeOpacity(stroke);
    const avgCov = isPencil ? averagePencilCoverage(stroke) : 0;
    const pass1Opacity = isPencil ? clamp(opacity * avgCov * 0.46, 0.03, 1) : opacity;
    const pass1Blend = stroke.tool === "highlighter" ? BlendMode.Multiply : BlendMode.Normal;
    const gsKey = page.node.newExtGState(
      "GS",
      pdfDoc.context.obj({ Type: "ExtGState", ca: pass1Opacity, BM: pass1Blend }),
    );
    page.pushOperators(
      rawOp(
        `q\n${gsKey.asString()} gs\n${originTransform}\n${col.rg}\n[] 0 d\n${lines.join("\n")}\nh\nf\nQ`,
      ),
    );

    if (pencilLines) {
      const gs = getAlphaGsRef(clamp(opacity * avgCov * 0.86, 0.04, 1));
      ensurePageDictResource(pdfDoc, page.node, "ExtGState", gs.name, gs.ref);
      page.pushOperators(
        rawOp(`q\n/${gs.name} gs\n/SiPatCS cs\n${col.scn}\n${pencilLines.join("\n")}\nh\nf\nQ`),
      );
    }
  }
  return true;
}

async function embedImageMap<K, V>(
  pdfDoc: PDFDocument,
  entries: Iterable<[K, V]>,
  load: (v: V) => Promise<Uint8Array | null>,
  warn: (k: K) => string,
  onWarning?: (message: string) => void,
): Promise<Map<K, PDFImage>> {
  const out = new Map<K, PDFImage>();
  for (const [key, val] of entries) {
    let image: PDFImage | null = null;
    try {
      const bytes = await load(val);
      const kind = bytes?.byteLength ? detectImageKind(bytes) : null;
      if (kind === "jpg") image = await pdfDoc.embedJpg(bytes!);
      else if (kind === "png") image = await pdfDoc.embedPng(bytes!);
    } catch {
      image = null;
    }
    if (image) {
      await image.embed();
      out.set(key, image);
    } else {
      onWarning?.(warn(key));
    }
  }
  return out;
}

export async function prepareObjectAssets(
  pdfDoc: PDFDocument,
  inkBySlide: ReadonlyMap<number, SlideInk>,
  options: ExportDeckWithInkOptions = {},
): Promise<PreparedObjectAssets> {
  const imageFiles = new Set<string>();
  const fontSpecs = new Map<string, ReturnType<typeof resolveStandardFont>>();
  const rasterTexts = new Map<string, SlideTextBox>();

  const collectObject = (obj: SlideObject): void => {
    if (obj.type === "image") {
      imageFiles.add(obj.file);
    } else if (canEncodeTextWinAnsi(obj.text, obj.font, obj.bold, obj.italic)) {
      const fontEnum = resolveStandardFont(obj.font, obj.bold, obj.italic);
      fontSpecs.set(String(fontEnum), fontEnum);
    } else {
      const key = textBoxRenderKey(obj);
      if (!rasterTexts.has(key)) rasterTexts.set(key, obj);
    }
  };

  if (options.orderedBySlide) {
    for (const ordered of options.orderedBySlide) {
      for (const item of ordered) {
        if (item.kind === "object") collectObject(item.object);
      }
    }
  } else {
    for (const ink of inkBySlide.values()) {
      if (!ink.objects?.length) continue;
      for (const item of orderSlideItemsForDraw([], ink.objects, options.layers, true)) {
        if (item.kind === "object") collectObject(item.object);
      }
    }
  }

  const images = options.readImageBytes
    ? await embedImageMap(
        pdfDoc,
        Array.from(imageFiles, (f): [string, string] => [f, f]),
        options.readImageBytes,
        (f) => `Skipped a missing picture (${f}).`,
        options.onWarning,
      )
    : new Map<string, PDFImage>();

  const fonts = new Map<string, PDFFont>();
  for (const [key, fontEnum] of fontSpecs) {
    const embedded = await pdfDoc.embedFont(fontEnum);
    await embedded.embed();
    fonts.set(key, embedded);
  }

  const textImages = await embedImageMap(
    pdfDoc,
    rasterTexts,
    options.rasterizeTextBox ?? rasterizeTextBoxToPng,
    () => "Skipped a text box that could not be drawn as a picture.",
    options.onWarning,
  );
  return { images, textImages, fonts };
}

export async function exportDeckWithInk(
  pdfBytes: Uint8Array | ArrayBuffer,
  inkBySlide: ReadonlyMap<number, SlideInk>,
  strokeOutline: InkModule["strokeOutline"],
  options: ExportDeckWithInkOptions = {},
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  const pages = pdfDoc.getPages();
  for (const page of pages) page.node.delete(name(SLIDE_INK_PAGE_KEY));

  const state: DrawSlideInkState = { sharedPencil: null, gsCache: new Map() };
  const assets = await prepareObjectAssets(pdfDoc, inkBySlide, options);

  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    const slideInk = page ? inkBySlide.get(options.pageOrder?.[i] ?? i + 1) : undefined;
    if (!page || !slideInk) continue;
    const orderedItems = orderSlideItemsForDraw(
      slideInk.strokes,
      slideInk.objects,
      options.layers,
      true,
    );
    if (orderedItems.length === 0) continue;

    page.node.wrapContentStreams(
      pdfDoc.context.register(pdfDoc.context.contentStream([pushGraphicsState()])),
      pdfDoc.context.register(pdfDoc.context.contentStream([popGraphicsState()])),
    );
    drawSlideInkOnPage(page, slideInk, strokeOutline, {
      state,
      layers: options.layers,
      orderedItems,
      images: assets.images,
      textImages: assets.textImages,
      fonts: assets.fonts,
    });
  }
  return pdfDoc.save();
}
