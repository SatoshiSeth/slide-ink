import { StandardFontEmbedder, StandardFonts } from "pdf-lib";
import type { SlideTextBox } from "../contracts";
import { finiteOr, round2 } from "../util/numbers";
import { encodeCanvasToBytes } from "./imageImport";

export const TEXT_BOX_PAD_X = 8;
export const TEXT_BOX_PAD_Y = 6;
export const TEXT_LINE_HEIGHT_RATIO = 1.25;
export const TEXT_BULLET_CHAR = "\u2022";
export const TEXT_BULLET_INDENT_RATIO = 1.1;
export const MIN_TEXT_BOX_WIDTH = 48;
export const DEFAULT_TEXT_BOX_WIDTH = 240;
export const DEFAULT_TEXT_FONT_SIZE = 20;

export type TextFontKey = SlideTextBox["font"];

export interface LaidOutTextLine {
  text: string;
  width: number;
  x: number;
  topY: number;
  baselineY: number;
  hasBullet: boolean;
  bulletX: number;
  underlineY: number;
  underlineThickness: number;
  paragraphIndex: number;
}

export interface TextBoxLayout {
  lines: LaidOutTextLine[];
  lineHeight: number;
  ascent: number;
  descent: number;
  contentHeight: number;
  boxHeight: number;
  winAnsiSafe: boolean;
}

const STANDARD_FONTS: Record<
  TextFontKey,
  readonly [StandardFonts, StandardFonts, StandardFonts, StandardFonts]
> = {
  sans: [
    StandardFonts.Helvetica,
    StandardFonts.HelveticaBold,
    StandardFonts.HelveticaOblique,
    StandardFonts.HelveticaBoldOblique,
  ],
  serif: [
    StandardFonts.TimesRoman,
    StandardFonts.TimesRomanBold,
    StandardFonts.TimesRomanItalic,
    StandardFonts.TimesRomanBoldItalic,
  ],
  mono: [
    StandardFonts.Courier,
    StandardFonts.CourierBold,
    StandardFonts.CourierOblique,
    StandardFonts.CourierBoldOblique,
  ],
};

const CSS_FONTS: Record<TextFontKey, string> = {
  sans: "Helvetica, Arial, sans-serif",
  serif: '"Times New Roman", Times, serif',
  mono: 'Courier, "Courier New", monospace',
};

const PPTX_FONTS: Record<TextFontKey, string> = {
  sans: "Helvetica",
  serif: "Times New Roman",
  mono: "Courier New",
};

const embedderCache = new Map<StandardFonts, StandardFontEmbedder>();
let measureCanvasCtx: CanvasRenderingContext2D | null | undefined;

export function resolveStandardFont(
  font: TextFontKey,
  bold?: boolean,
  italic?: boolean
): StandardFonts {
  const family = STANDARD_FONTS[font] ?? STANDARD_FONTS.sans;
  return family[(bold ? 1 : 0) | (italic ? 2 : 0)]!;
}

export function resolveCssFontFamily(font: TextFontKey): string {
  return CSS_FONTS[font] ?? CSS_FONTS.sans;
}

export function resolvePptxFontFamily(font: TextFontKey): string {
  return PPTX_FONTS[font] ?? PPTX_FONTS.sans;
}

export function buildCssFontString(
  font: TextFontKey,
  sizePx: number,
  bold?: boolean,
  italic?: boolean
): string {
  return `${italic ? "italic " : ""}${bold ? "700 " : "400 "}${sizePx}px ${resolveCssFontFamily(font)}`;
}

function getEmbedder(font: TextFontKey, bold?: boolean, italic?: boolean): StandardFontEmbedder {
  const key = resolveStandardFont(font, bold, italic);
  let emb = embedderCache.get(key);
  if (!emb) {
    emb = StandardFontEmbedder.for(key as unknown as Parameters<typeof StandardFontEmbedder.for>[0]);
    embedderCache.set(key, emb);
  }
  return emb;
}

export function isCharWinAnsiEncodable(ch: string, embedder: StandardFontEmbedder): boolean {
  try {
    embedder.encodeText(ch);
    return true;
  } catch {
    return false;
  }
}

export function canEncodeTextWinAnsi(
  text: string,
  font: TextFontKey = "sans",
  bold?: boolean,
  italic?: boolean
): boolean {
  return (
    text.length === 0 ||
    isCharWinAnsiEncodable(text.replace(/\r?\n/g, " "), getEmbedder(font, bold, italic))
  );
}

function getMeasureCtx(): CanvasRenderingContext2D | null {
  if (measureCanvasCtx !== undefined) return measureCanvasCtx;
  if (typeof document === "undefined") return (measureCanvasCtx = null);
  const c = document.createElement("canvas");
  c.width = 4;
  c.height = 4;
  return (measureCanvasCtx = c.getContext("2d"));
}

const WIDE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x11ff],
  [0x2e80, 0x9fff],
  [0xac00, 0xd7af],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe6f],
  [0xff00, 0xff60],
  [0x1f000, Infinity],
];

function estimateFallbackCharWidth(ch: string, size: number): number {
  const cp = ch.codePointAt(0) ?? 0;
  return WIDE_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi) ? size : size * 0.6;
}

export function measureTextWidthPt(
  text: string,
  font: TextFontKey,
  size: number,
  bold?: boolean,
  italic?: boolean
): number {
  if (text.length === 0) return 0;
  const emb = getEmbedder(font, bold, italic);
  try {
    return emb.widthOfTextAtSize(text, size);
  } catch {
    const ctx = getMeasureCtx();
    let total = 0;
    let asciiRun = "";
    const flushRun = (): void => {
      if (!asciiRun) return;
      total += emb.widthOfTextAtSize(asciiRun, size);
      asciiRun = "";
    };
    for (const ch of text) {
      if (isCharWinAnsiEncodable(ch, emb)) {
        asciiRun += ch;
      } else {
        flushRun();
        if (ctx) {
          ctx.font = buildCssFontString(font, size, bold, italic);
          const w = ctx.measureText(ch).width;
          total += Number.isFinite(w) && w > 0 ? w : estimateFallbackCharWidth(ch, size);
        } else {
          total += estimateFallbackCharWidth(ch, size);
        }
      }
    }
    flushRun();
    return total;
  }
}

function wrapParagraph(
  paragraph: string,
  maxWidth: number,
  measure: (s: string) => number
): string[] {
  if (paragraph.length === 0) return [""];
  if (measure(paragraph) <= maxWidth) return [paragraph];

  const tokens = paragraph.match(/\S+\s*|\s+/g) ?? [paragraph];
  const lines: string[] = [];
  let current = "";

  for (const token of tokens) {
    const candidate = current + token;
    if (measure(candidate.replace(/\s+$/, "")) <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current.length > 0) {
      lines.push(current.replace(/\s+$/, ""));
      current = "";
    }
    const cleanToken = token.replace(/^\s+/, "");
    if (cleanToken.length === 0) continue;
    const trimmed = cleanToken.replace(/\s+$/, "");
    if (measure(trimmed) <= maxWidth) {
      current = cleanToken;
      continue;
    }
    let chunk = "";
    for (const ch of trimmed) {
      const next = chunk + ch;
      if (chunk.length > 0 && measure(next) > maxWidth) {
        lines.push(chunk);
        chunk = ch;
      } else {
        chunk = next;
      }
    }
    current = chunk;
  }

  if (current.length > 0 || lines.length === 0) lines.push(current.replace(/\s+$/, ""));
  return lines;
}

export function layoutTextBox(
  box: Pick<SlideTextBox, "text" | "font" | "size" | "bold" | "italic" | "align" | "bullets" | "width">
): TextBoxLayout {
  const size = Math.max(6, finiteOr(box.size, DEFAULT_TEXT_FONT_SIZE));
  const emb = getEmbedder(box.font, box.bold, box.italic);
  const lineHeight = size * TEXT_LINE_HEIGHT_RATIO;
  const ascent = ((emb.font.Ascender || 718) / 1000) * size;
  const descent = (Math.abs(emb.font.Descender || -207) / 1000) * size;
  const baselineOffset = (lineHeight - (ascent + descent)) * 0.5 + ascent;
  const bulletIndent = box.bullets ? size * TEXT_BULLET_INDENT_RATIO : 0;
  const textStartX = TEXT_BOX_PAD_X + bulletIndent;
  const availWidth = Math.max(size, box.width - TEXT_BOX_PAD_X * 2 - bulletIndent);
  const align = box.align ?? "left";
  const measure = (s: string) => measureTextWidthPt(s, box.font, size, box.bold, box.italic);

  const normalizedText = box.text.replace(/\r\n?/g, "\n");
  const paragraphs = normalizedText.split("\n");
  const lines: LaidOutTextLine[] = [];

  for (let p = 0; p < paragraphs.length; p++) {
    const wrapped = wrapParagraph(paragraphs[p] ?? "", availWidth, measure);
    for (let li = 0; li < wrapped.length; li++) {
      const lineText = wrapped[li] ?? "";
      const width = measure(lineText);
      let x = textStartX;
      if (align === "center") x = textStartX + Math.max(0, (availWidth - width) * 0.5);
      else if (align === "right") x = textStartX + Math.max(0, availWidth - width);
      const topY = TEXT_BOX_PAD_Y + lines.length * lineHeight;
      const baselineY = topY + baselineOffset;
      lines.push({
        text: lineText,
        width,
        x,
        topY,
        baselineY,
        hasBullet: Boolean(box.bullets) && li === 0,
        bulletX: TEXT_BOX_PAD_X,
        underlineY: baselineY + Math.max(1, size * 0.12),
        underlineThickness: Math.max(0.75, size * 0.06),
        paragraphIndex: p,
      });
    }
  }

  const contentHeight = Math.max(lineHeight, lines.length * lineHeight);
  return {
    lines,
    lineHeight,
    ascent,
    descent,
    contentHeight,
    boxHeight: round2(contentHeight + TEXT_BOX_PAD_Y * 2),
    winAnsiSafe: canEncodeTextWinAnsi(normalizedText, box.font, box.bold, box.italic),
  };
}

export function drawTextBoxOn2DContext(
  ctx: CanvasRenderingContext2D,
  box: SlideTextBox,
  layout?: TextBoxLayout
): void {
  const computed = layout ?? layoutTextBox(box);
  const boxH = Math.max(box.height, computed.boxHeight);

  if (box.background && box.background.length > 0) {
    ctx.fillStyle = box.background;
    ctx.fillRect(0, 0, box.width, boxH);
  }

  ctx.fillStyle = box.color;
  ctx.font = buildCssFontString(box.font, box.size, box.bold, box.italic);
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";

  for (const line of computed.lines) {
    if (line.hasBullet) ctx.fillText(TEXT_BULLET_CHAR, line.bulletX, line.baselineY);
    if (line.text.length > 0) {
      ctx.fillText(line.text, line.x, line.baselineY);
      if (box.underline) ctx.fillRect(line.x, line.underlineY, line.width, line.underlineThickness);
    }
  }
}

export function renderTextBoxToCanvas(
  box: SlideTextBox,
  pixelScale: number,
  maxPixels = 4_000_000
): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const layout = layoutTextBox(box);
  const boxW = Math.max(1, box.width);
  const boxH = Math.max(1, Math.max(box.height, layout.boxHeight));
  let scale = Math.max(0.5, pixelScale);
  let pw = Math.max(1, Math.ceil(boxW * scale));
  let ph = Math.max(1, Math.ceil(boxH * scale));
  if (pw * ph > maxPixels) {
    scale *= Math.sqrt(maxPixels / (pw * ph));
    pw = Math.max(1, Math.floor(boxW * scale));
    ph = Math.max(1, Math.floor(boxH * scale));
  }
  const canvas = document.createElement("canvas");
  canvas.width = pw;
  canvas.height = ph;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    canvas.width = 0;
    canvas.height = 0;
    return null;
  }
  ctx.setTransform(pw / boxW, 0, 0, ph / boxH, 0, 0);
  drawTextBoxOn2DContext(ctx, box, layout);
  return canvas;
}

export async function rasterizeTextBoxToPng(
  box: SlideTextBox,
  scale = 3
): Promise<Uint8Array | null> {
  const canvas = renderTextBoxToCanvas(box, scale);
  if (!canvas) return null;
  try {
    return await encodeCanvasToBytes(canvas, "image/png");
  } catch {
    return null;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
