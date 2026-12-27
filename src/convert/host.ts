import { clamp } from "../util/numbers";
import type { ConvertHost, RasterText, Rgba } from "./types";

const RASTER_SCALE = 4;
const MAX_RASTER_EDGE = 4096;
const MAX_DECODE_PIXELS = 16_777_216;
const GENERIC_FAMILIES = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
]);
const SYSTEM_FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "Hiragino Sans", "PingFang SC",' +
  ' "Noto Sans CJK JP", "Yu Gothic", "Apple Color Emoji", "Segoe UI Emoji",' +
  ' "Noto Color Emoji", sans-serif';

type Canvas2DContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type SurfaceCanvas = HTMLCanvasElement | OffscreenCanvas;

function getActiveDocument(): Document | null {
  if (typeof activeDocument !== "undefined") return activeDocument;
  return typeof window !== "undefined" && window.document ? window.document : null;
}

function createSurfaceCanvas(width: number, height: number): SurfaceCanvas | null {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  if (typeof OffscreenCanvas !== "undefined") {
    return new OffscreenCanvas(w, h);
  }
  const doc = getActiveDocument();
  if (!doc) return null;
  const canvas = doc.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  return canvas;
}

function get2dContext(canvas: SurfaceCanvas): Canvas2DContext | null {
  return canvas.getContext("2d", { willReadFrequently: true });
}

function releaseCanvas(canvas: SurfaceCanvas): void {
  if (typeof HTMLCanvasElement !== "undefined" && canvas instanceof HTMLCanvasElement) {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function formatFamily(family: string): string {
  const cleaned = family.replace(/["'\\\r\n;]/g, "").trim();
  if (!cleaned) return SYSTEM_FONT_STACK;
  const primary = GENERIC_FAMILIES.has(cleaned.toLowerCase()) ? cleaned : `"${cleaned}"`;
  return `${primary}, ${SYSTEM_FONT_STACK}`;
}

function buildCssFont(family: string, sizePx: number, bold: boolean, italic: boolean): string {
  return `${italic ? "italic " : ""}${bold ? "700 " : "400 "}${sizePx}px ${formatFamily(family)}`;
}

function channelByte(value: number): number {
  return Math.round(clamp(value, 0, 1) * 255);
}

function rgbaToCss(color: Rgba): string {
  return `rgba(${channelByte(color.r)}, ${channelByte(color.g)}, ${channelByte(color.b)}, ${clamp(color.a, 0, 1)})`;
}

function hasMagic(bytes: Uint8Array, offset: number, sig: readonly number[]): boolean {
  return bytes.byteLength >= offset + sig.length && sig.every((b, i) => bytes[offset + i] === b);
}

function resolveImageMime(bytes: Uint8Array, mime: string): string {
  const trimmed = mime.trim().toLowerCase();
  if (trimmed) return trimmed;
  if (hasMagic(bytes, 0, [0x89, 0x50, 0x4e, 0x47])) return "image/png";
  if (hasMagic(bytes, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (hasMagic(bytes, 0, [0x47, 0x49, 0x46])) return "image/gif";
  if (hasMagic(bytes, 0, [0x52, 0x49, 0x46, 0x46]) && hasMagic(bytes, 8, [0x57, 0x45, 0x42, 0x50])) {
    return "image/webp";
  }
  if (hasMagic(bytes, 0, [0x42, 0x4d])) return "image/bmp";
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 256)).trimStart();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) {
    return "image/svg+xml";
  }
  return "image/png";
}

function parseSvgFallbackSize(bytes: Uint8Array): { width: number; height: number } | null {
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 1024));
  const vb = /viewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)/i.exec(head);
  if (vb?.[1] && vb[2]) {
    const w = Number(vb[1]);
    const h = Number(vb[2]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return { width: Math.ceil(w), height: Math.ceil(h) };
    }
  }
  return null;
}

function drawSourceToPixels(
  source: CanvasImageSource,
  rawWidth: number,
  rawHeight: number,
): { rgba: Uint8ClampedArray; width: number; height: number } | null {
  if (!Number.isFinite(rawWidth) || !Number.isFinite(rawHeight) || rawWidth <= 0 || rawHeight <= 0) {
    return null;
  }
  let width = Math.max(1, Math.round(rawWidth));
  let height = Math.max(1, Math.round(rawHeight));
  const pixels = width * height;
  if (pixels > MAX_DECODE_PIXELS) {
    const factor = Math.sqrt(MAX_DECODE_PIXELS / pixels);
    width = Math.max(1, Math.floor(width * factor));
    height = Math.max(1, Math.floor(height * factor));
  }
  const canvas = createSurfaceCanvas(width, height);
  if (!canvas) return null;
  try {
    const ctx = get2dContext(canvas);
    if (!ctx) return null;
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(source, 0, 0, width, height);
    const data = ctx.getImageData(0, 0, width, height).data;
    return { rgba: data, width, height };
  } finally {
    releaseCanvas(canvas);
  }
}

async function loadImageElement(blob: Blob): Promise<HTMLImageElement | null> {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return null;
  const doc = getActiveDocument();
  const createImg = (): HTMLImageElement | null => {
    if (doc) return doc.createElement("img");
    if (typeof Image !== "undefined") return new Image();
    return null;
  };
  const img = createImg();
  if (!img) return null;
  const url = URL.createObjectURL(blob);
  try {
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("Image load failed"));
      img.src = url;
    });
    return img;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function createBrowserConvertHost(): ConvertHost {
  let measureCtx: Canvas2DContext | null | undefined;

  const getMeasureCtx = (): Canvas2DContext | null => {
    if (measureCtx !== undefined) return measureCtx;
    const canvas = createSurfaceCanvas(4, 4);
    measureCtx = canvas ? get2dContext(canvas) : null;
    return measureCtx;
  };

  return {
    textAdvance(text: string, family: string, size: number, bold: boolean, italic: boolean): number {
      if (!text || !Number.isFinite(size) || size <= 0) return 0;
      const ctx = getMeasureCtx();
      if (!ctx) return size * text.length * 0.6;
      ctx.font = buildCssFont(family, size, bold, italic);
      const measured = ctx.measureText(text).width;
      return Number.isFinite(measured) && measured >= 0 ? measured : size * text.length * 0.6;
    },

    rasterText(
      text: string,
      family: string,
      size: number,
      bold: boolean,
      italic: boolean,
      color: Rgba,
    ): RasterText | null {
      if (!text || !Number.isFinite(size) || size <= 0) return null;
      const probe = getMeasureCtx();
      if (!probe) return null;

      let scale = RASTER_SCALE;
      const measureAt = (s: number) => {
        probe.font = buildCssFont(family, size * s, bold, italic);
        const m = probe.measureText(text);
        const advancePx = Math.max(0, Number.isFinite(m.width) ? m.width : size * s * text.length * 0.6);
        const rightPx = Math.ceil(Math.max(advancePx, m.actualBoundingBoxRight || advancePx));
        const ascentPx = Math.max(
          1,
          Math.ceil(m.actualBoundingBoxAscent || m.fontBoundingBoxAscent || size * s * 0.9),
        );
        const descentPx = Math.max(
          1,
          Math.ceil(m.actualBoundingBoxDescent || m.fontBoundingBoxDescent || size * s * 0.25),
        );
        const pad = 2;
        return {
          advancePx,
          width: Math.max(1, rightPx + pad),
          height: Math.max(1, ascentPx + descentPx + pad * 2),
          baselinePx: ascentPx + pad,
        };
      };

      let box = measureAt(scale);
      const maxDim = Math.max(box.width, box.height);
      if (maxDim > MAX_RASTER_EDGE) {
        scale = Math.max(0.5, scale * (MAX_RASTER_EDGE / maxDim));
        box = measureAt(scale);
      }

      const width = Math.min(MAX_RASTER_EDGE, box.width);
      const height = Math.min(MAX_RASTER_EDGE, box.height);
      const canvas = createSurfaceCanvas(width, height);
      if (!canvas) return null;
      try {
        const ctx = get2dContext(canvas);
        if (!ctx) return null;
        ctx.clearRect(0, 0, width, height);
        ctx.font = buildCssFont(family, size * scale, bold, italic);
        ctx.textBaseline = "alphabetic";
        ctx.textAlign = "left";
        ctx.fillStyle = rgbaToCss(color);
        ctx.fillText(text, 0, box.baselinePx);
        const rgba = ctx.getImageData(0, 0, width, height).data;
        return {
          rgba,
          width,
          height,
          advance: box.advancePx / scale,
          ascent: box.baselinePx / scale,
          scale,
        };
      } catch {
        return null;
      } finally {
        releaseCanvas(canvas);
      }
    },

    async decodeImage(
      bytes: Uint8Array,
      mime: string,
    ): Promise<{ rgba: Uint8ClampedArray; width: number; height: number } | null> {
      if (!bytes.byteLength) return null;
      const resolvedMime = resolveImageMime(bytes, mime);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const blob = new Blob([copy], { type: resolvedMime });

      if (resolvedMime !== "image/svg+xml" && typeof createImageBitmap === "function") {
        const bitmap = await createImageBitmap(blob).catch(() => null);
        if (bitmap) {
          try {
            return drawSourceToPixels(bitmap, bitmap.width, bitmap.height);
          } finally {
            try {
              bitmap.close();
            } catch {
              void 0;
            }
          }
        }
      }

      const img = await loadImageElement(blob);
      if (!img) return null;
      let width = img.naturalWidth || img.width;
      let height = img.naturalHeight || img.height;
      if ((width <= 0 || height <= 0) && resolvedMime === "image/svg+xml") {
        const fallback = parseSvgFallbackSize(bytes);
        if (fallback) {
          width = fallback.width;
          height = fallback.height;
        }
      }
      return drawSourceToPixels(img, width, height);
    },

    pause(): Promise<void> {
      return new Promise((resolve) => {
        window.setTimeout(resolve, 0);
      });
    },
  };
}
