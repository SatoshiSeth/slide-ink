import type { SlideRect, SlideSize } from "../contracts";
import { computePdfSha256Hex } from "../deck/id";
import { clamp, round2 } from "../util/numbers";

export const MAX_IMPORT_IMAGE_EDGE = 2048;
const JPEG_REENCODE_QUALITY = 0.88;
const PLACEMENT_MAX_RATIO = 0.6;
const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "mif1", "msf1"]);

export type ImageKind = "png" | "jpg" | "webp" | "gif" | "heic" | "other";

const MIME_BY_KIND: Record<Exclude<ImageKind, "other">, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  heic: "image/heic",
};

const NAME_KIND_HINTS: ReadonlyArray<readonly [string, Exclude<ImageKind, "other">]> = [
  ["png", "png"],
  ["jpeg", "jpg"],
  ["jpg", "jpg"],
  ["webp", "webp"],
  ["gif", "gif"],
  ["heic", "heic"],
  ["heif", "heic"],
];

export interface PreparedImageAsset {
  bytes: Uint8Array;
  ext: "png" | "jpg";
  filename: string;
  width: number;
  height: number;
}

export interface DecodedImageSource {
  source: CanvasImageSource;
  width: number;
  height: number;
  close: () => void;
}

const hasBytesAt = (bytes: Uint8Array, offset: number, sig: readonly number[]): boolean =>
  bytes.byteLength >= offset + sig.length && sig.every((v, i) => bytes[offset + i] === v);

export function detectImageKind(bytes: Uint8Array, mimeOrName = ""): ImageKind {
  if (bytes.byteLength >= 8 && hasBytesAt(bytes, 0, [0x89, 0x50, 0x4e, 0x47])) return "png";
  if (hasBytesAt(bytes, 0, [0xff, 0xd8, 0xff])) return "jpg";
  if (hasBytesAt(bytes, 0, [0x52, 0x49, 0x46, 0x46]) && hasBytesAt(bytes, 8, [0x57, 0x45, 0x42, 0x50])) {
    return "webp";
  }
  if (bytes.byteLength >= 6 && hasBytesAt(bytes, 0, [0x47, 0x49, 0x46])) return "gif";
  if (bytes.byteLength >= 12 && hasBytesAt(bytes, 4, [0x66, 0x74, 0x79, 0x70])) {
    const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
    if (HEIC_BRANDS.has(brand)) return "heic";
  }
  const lower = mimeOrName.toLowerCase();
  return NAME_KIND_HINTS.find(([hint]) => lower.includes(hint))?.[1] ?? "other";
}

export function readPngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 24 || !hasBytesAt(bytes, 0, [0x89, 0x50, 0x4e, 0x47])) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return width > 0 && height > 0 ? { width, height } : null;
}

export function readJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 < bytes.byteLength) {
    if (bytes[offset] !== 0xff) break;
    while (offset < bytes.byteLength && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.byteLength) break;
    const marker = bytes[offset++]!;
    if (marker === 0xd9 || marker === 0xda || offset + 2 > bytes.byteLength) break;
    const len = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (len < 2 || offset + len > bytes.byteLength) break;
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof && offset + 7 <= bytes.byteLength) {
      const height = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
      const width = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += len;
  }
  return null;
}

function canvasHasTransparency(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
  try {
    const data = ctx.getImageData(0, 0, width, height).data;
    for (let i = 3; i < data.length; i += 4) if (data[i]! < 255) return true;
    return false;
  } catch {
    return false;
  }
}

export async function encodeCanvasToBytes(
  canvas: HTMLCanvasElement,
  mime: "image/png" | "image/jpeg",
  quality?: number
): Promise<Uint8Array> {
  if (typeof canvas.toBlob === "function") {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, quality));
    if (blob) return new Uint8Array(await blob.arrayBuffer());
  }
  const dataUrl = canvas.toDataURL(mime, quality);
  const comma = dataUrl.indexOf(",");
  if (comma < 0) throw new Error("Failed to encode image");
  const binary = atob(dataUrl.slice(comma + 1));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export async function decodeImageBytes(
  bytes: Uint8Array,
  mimeType: string
): Promise<DecodedImageSource> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: mimeType || "application/octet-stream" });

  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(blob).catch(() => null);
    if (bitmap) {
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close: () => {
          try {
            bitmap.close();
          } catch {
            return;
          }
        },
      };
    }
  }

  if (
    typeof Image === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    throw new Error("Image decoding is not supported in this environment.");
  }

  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not decode image."));
      el.src = url;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      close: () => undefined,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function buildAsset(
  bytes: Uint8Array,
  ext: "png" | "jpg",
  width: number,
  height: number
): Promise<PreparedImageAsset> {
  const hash = await computePdfSha256Hex(bytes);
  return { bytes, ext, filename: `${hash}.${ext}`, width, height };
}

export async function prepareImageForDeck(
  rawBytes: Uint8Array | ArrayBuffer,
  mimeOrName = ""
): Promise<PreparedImageAsset> {
  const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  if (bytes.byteLength === 0) throw new Error("Image file is empty.");

  const kind = detectImageKind(bytes, mimeOrName);
  let headerDims: { width: number; height: number } | null = null;
  if (kind === "png") headerDims = readPngDimensions(bytes);
  else if (kind === "jpg") headerDims = readJpegDimensions(bytes);

  if (
    (kind === "png" || kind === "jpg") &&
    headerDims &&
    Math.max(headerDims.width, headerDims.height) <= MAX_IMPORT_IMAGE_EDGE
  ) {
    return buildAsset(bytes, kind, headerDims.width, headerDims.height);
  }

  const fallbackMime = mimeOrName.includes("/") ? mimeOrName : "image/png";
  const mime = kind === "other" ? fallbackMime : MIME_BY_KIND[kind];
  const decoded = await decodeImageBytes(bytes, mime);
  try {
    if (decoded.width <= 0 || decoded.height <= 0) throw new Error("Invalid image dimensions.");
    const longest = Math.max(decoded.width, decoded.height);
    const resized = longest > MAX_IMPORT_IMAGE_EDGE;
    const scale = resized ? MAX_IMPORT_IMAGE_EDGE / longest : 1;
    const targetW = resized ? Math.max(1, Math.round(decoded.width * scale)) : decoded.width;
    const targetH = resized ? Math.max(1, Math.round(decoded.height * scale)) : decoded.height;
    if ((kind === "png" || kind === "jpg") && !resized) {
      return buildAsset(bytes, kind, decoded.width, decoded.height);
    }

    if (typeof document === "undefined") throw new Error("Canvas is unavailable to re-encode image.");
    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    try {
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Could not create 2D context for image import.");
      ctx.clearRect(0, 0, targetW, targetH);
      ctx.drawImage(decoded.source, 0, 0, targetW, targetH);
      const keepPng = kind !== "jpg" && canvasHasTransparency(ctx, targetW, targetH);
      if (!keepPng) {
        ctx.globalCompositeOperation = "destination-over";
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, targetW, targetH);
        ctx.globalCompositeOperation = "source-over";
      }
      const encoded = await encodeCanvasToBytes(
        canvas,
        keepPng ? "image/png" : "image/jpeg",
        keepPng ? undefined : JPEG_REENCODE_QUALITY
      );
      return buildAsset(encoded, keepPng ? "png" : "jpg", targetW, targetH);
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    decoded.close();
  }
}

export function computePlacedImageRect(
  imgWidth: number,
  imgHeight: number,
  slideSize: SlideSize,
  visibleRect?: SlideRect | null
): SlideRect {
  const safeImgW = Math.max(1, imgWidth), safeImgH = Math.max(1, imgHeight);
  const vis: SlideRect =
    visibleRect && visibleRect.width > 1 && visibleRect.height > 1
      ? {
          x: clamp(visibleRect.x, 0, slideSize.width),
          y: clamp(visibleRect.y, 0, slideSize.height),
          width: Math.min(slideSize.width, visibleRect.width),
          height: Math.min(slideSize.height, visibleRect.height),
        }
      : { x: 0, y: 0, width: slideSize.width, height: slideSize.height };

  const fitScale = Math.min(
    Math.max(24, vis.width * PLACEMENT_MAX_RATIO) / safeImgW,
    Math.max(24, vis.height * PLACEMENT_MAX_RATIO) / safeImgH
  );
  const width = round2(Math.max(24, safeImgW * fitScale));
  const height = round2(Math.max(24, safeImgH * fitScale));
  const x = round2(clamp(vis.x + (vis.width - width) * 0.5, 0, slideSize.width - width));
  const y = round2(clamp(vis.y + (vis.height - height) * 0.5, 0, slideSize.height - height));
  return { x, y, width, height };
}
