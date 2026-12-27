import { rectPath } from "./geometry";
import { drawMetafile } from "./metafile";
import { EMU_PER_PT, insetRect, readInsets } from "./paint";
import { flatRecolor, pictureDpi, readRecolor, recolorColor, recolorPixels, type Recolor } from "./recolor";
import { clamp01, parsePercent } from "./theme";
import type { DrawScope, Path, PdfImage, Rect, Rgba, XmlNode } from "./types";
import { child, num, path } from "./xml";

export const LINK = /^(?:https?:|mailto:)/i;
const METAFILE = /\.(?:emf|wmf|emz|wmz)$/i;
const MIME_NAMES: Readonly<Record<string, string>> = {
  jpg: "jpeg",
  tif: "tiff",
  emf: "x-emf",
  wmf: "x-wmf",
  svg: "svg+xml",
};

export type PictureCache = Map<string, PdfImage | null>;

type PictureScope = Pick<DrawScope, "page" | "pdf" | "fonts" | "host" | "pack" | "part" | "theme" | "warn"> & {
  readonly images: PictureCache;
};

async function makeImage(scope: PictureScope, target: string, recolor: Recolor | null): Promise<PdfImage | null> {
  const { pdf, host } = scope;
  const bytes = scope.pack.bytes(target);
  if (!bytes) return null;
  const extension = target.slice(target.lastIndexOf(".") + 1).toLowerCase();
  const mime = `image/${MIME_NAMES[extension] ?? extension}`;
  const plain = recolor ? null : pdf.addImage(bytes);
  if (plain) return plain;
  const decode = recolor ? recolorPixels(bytes, mime, host, recolor) : host.decodeImage?.(bytes, mime);
  const pixels = await decode?.catch(() => null);
  if (pixels?.width && pixels.height) return pdf.addPixels(pixels.rgba, pixels.width, pixels.height);
  if (!recolor) scope.warn(`Skipped a picture in a format that cannot be read here (${extension.toUpperCase()}).`);
  return null;
}

async function loadImage(scope: PictureScope, target: string, recolor: Recolor | null): Promise<PdfImage | null> {
  const key = recolor ? `${target} ${JSON.stringify(recolor)}` : target;
  if (!scope.images.has(key)) scope.images.set(key, await makeImage(scope, target, recolor));
  return scope.images.get(key)!;
}

function drawTiles({ page, pack }: PictureScope, target: string, image: PdfImage, tile: XmlNode, box: Rect, alpha: number): void {
  const points = 72 / pictureDpi(pack.bytes(target)!);
  const w = Math.max(1, image.width * points * parsePercent(tile.attrs.sx, 1));
  const h = Math.max(1, image.height * points * parsePercent(tile.attrs.sy, 1));
  const align = tile.attrs.algn ?? "tl";
  const place = (offset: number, space: number, near: string, far: string): number =>
    offset / EMU_PER_PT + (align.includes(near) ? 0 : align.includes(far) ? space : space / 2);
  const x = box.x + place(num(tile, "tx"), box.w - w, "l", "r");
  const y = box.y + place(num(tile, "ty"), box.h - h, "t", "b");
  const covered = x <= box.x && y <= box.y && x + w >= box.x + box.w && y + h >= box.y + box.h;
  page.image(image, { x, y, w, h }, alpha, covered ? undefined : box);
}

export async function drawBlipFill(
  scope: PictureScope,
  blipFill: XmlNode,
  box: Rect,
  clip?: readonly Path[],
  placeholder?: Rgba,
): Promise<void> {
  const { page } = scope;
  const blip = child(blipFill, "blip");
  const target = scope.part.target(blip?.attrs["r:embed"] ?? blip?.attrs["r:link"] ?? "");
  const alpha = clamp01(parsePercent(child(blip, "alphaModFix")?.attrs.amt, 1));
  if (!target || LINK.test(target) || box.w <= 0 || box.h <= 0 || !alpha) return;
  const recolor = readRecolor(blip, scope.theme, placeholder);
  const crop = readInsets(child(blipFill, "srcRect"));
  const stretch = readInsets(path(blipFill, "stretch", "fillRect"));
  const tile = child(blipFill, "tile");
  const clipped = Boolean(clip || tile || [...crop, ...stretch].some(Boolean));
  if (clipped) {
    page.save();
    page.clip(clip?.flat() ?? rectPath(box));
  }
  const shown = insetRect(box, stretch);
  const [l, t, r, b] = crop;
  const w = shown.w / Math.max(1e-4, 1 - l - r);
  const h = shown.h / Math.max(1e-4, 1 - t - b);
  const place = { x: shown.x - l * w, y: shown.y - t * h, w, h };
  const change = recolor && recolorColor(recolor);
  const tint = (color: Rgba): Rgba => ({ ...(change?.(color) ?? color), a: color.a * alpha });
  const metafile = !tile && METAFILE.test(target) && scope.pack.bytes(target);
  const drawn = metafile && drawMetafile(page, scope.pdf, scope.fonts, metafile, place, tint);
  const recolored = !drawn && recolor && (await loadImage(scope, target, recolor));
  const image = drawn ? null : recolored || (await loadImage(scope, target, null));
  if (image && tile) drawTiles(scope, target, image, tile, box, alpha);
  else if (image) page.image(image, place, alpha);
  const overlay = image && recolor && !recolored && flatRecolor(recolor);
  if (overlay) {
    for (const area of clip ?? [rectPath(box)]) {
      page.fill(area, { kind: "solid", color: { ...overlay, a: overlay.a * alpha } });
    }
  }
  if (clipped) page.restore();
}
