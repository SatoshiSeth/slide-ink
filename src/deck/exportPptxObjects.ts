import type { DeckLayer, SlideInk, SlideTextBox } from "../contracts";
import { detectImageKind } from "../ink/imageImport";
import { orderSlideItemsForDraw } from "../ink/strokeOrder";
import {
  TEXT_BOX_PAD_X,
  TEXT_BOX_PAD_Y,
  TEXT_BULLET_CHAR,
  TEXT_BULLET_INDENT_RATIO,
  TEXT_LINE_HEIGHT_RATIO,
  layoutTextBox,
  resolvePptxFontFamily,
} from "../ink/textLayout";
import { clamp, finiteOr, isFiniteNumber } from "../util/numbers";
import {
  EMU_PER_PT,
  SLIDE_INK_SHAPE_NAME_PREFIX,
  buildStrokeShapeSpec,
  computeSlideScale,
  parseColorToHex,
  serializeInkShapeXml,
  srgbClrXml,
  toOoxmlAlpha,
  type InkShapeSpec,
  type SlideBoxEmu,
} from "./exportPptxInk";
import { escapeXmlAttr, escapeXmlText, sanitizeXmlText, xfrmXml } from "./exportPptxPackage";

export interface PptxImageAsset {
  bytes: Uint8Array;
  ext: "png" | "jpg";
}

interface PlacedBox extends SlideBoxEmu {
  rot: number;
  alpha: number;
}

interface PptxPictureSpec extends PlacedBox {
  file: string;
}

interface PptxTextSpec extends PlacedBox {
  box: SlideTextBox;
  scaleX: number;
  scaleY: number;
}

export type PptxSlideItem =
  | { kind: "ink"; spec: InkShapeSpec }
  | { kind: "picture"; spec: PptxPictureSpec; asset: PptxImageAsset }
  | { kind: "text"; spec: PptxTextSpec };

export function filterInkByPageOrder(
  inkBySlide: ReadonlyMap<number, SlideInk>,
  pageOrder?: readonly number[],
): ReadonlyMap<number, SlideInk> {
  if (!pageOrder) return inkBySlide;
  const out = new Map<number, SlideInk>();
  for (const key of pageOrder) {
    const ink = inkBySlide.get(key);
    if (ink) out.set(key, ink);
  }
  return out;
}

export function createMediaAllocator(
  entries: Record<string, Uint8Array>,
  assets: Map<string, PptxImageAsset>,
  usedExtensions: Set<"png" | "jpg">,
  prefix: "image" | "object",
): (file: string) => { path: string; ext: "png" | "jpg" } | null {
  const byFile = new Map<string, string>();
  const usedLower = new Set(Object.keys(entries).map((k) => k.toLowerCase()));
  return (file) => {
    const asset = assets.get(file);
    if (!asset) return null;
    const existing = byFile.get(file);
    if (existing) return { path: existing, ext: asset.ext };
    let num = 1;
    while (usedLower.has(`ppt/media/${prefix}${num}.${asset.ext}`)) num++;
    const path = `ppt/media/${prefix}${num}.${asset.ext}`;
    usedLower.add(path);
    byFile.set(file, path);
    usedExtensions.add(asset.ext);
    if (!entries[path]) entries[path] = asset.bytes;
    return { path, ext: asset.ext };
  };
}

export async function loadPptxImageAssets(
  inkBySlide: ReadonlyMap<number, SlideInk>,
  layers: readonly DeckLayer[] | undefined,
  readImageBytes: ((file: string) => Promise<Uint8Array | null>) | undefined,
  onWarning?: (message: string) => void,
): Promise<Map<string, PptxImageAsset>> {
  const assets = new Map<string, PptxImageAsset>();
  if (!readImageBytes) return assets;
  const seen = new Set<string>();
  for (const ink of inkBySlide.values()) {
    for (const item of orderSlideItemsForDraw(ink.strokes, ink.objects, layers, true)) {
      if (item.kind !== "object" || item.object.type !== "image") continue;
      const { file } = item.object;
      if (seen.has(file)) continue;
      seen.add(file);
      const bytes = await readImageBytes(file).catch(() => null);
      if (!bytes?.byteLength) {
        onWarning?.(`Skipped a missing picture (${file}) in the PowerPoint export.`);
        continue;
      }
      const kind = detectImageKind(bytes);
      if (kind !== "png" && kind !== "jpg") {
        onWarning?.(
          `Skipped a picture (${file}) with an unsupported format in the PowerPoint export.`,
        );
        continue;
      }
      assets.set(file, { bytes, ext: kind });
    }
  }
  return assets;
}

export function buildPptxSlideItems(
  slideInk: SlideInk,
  box: SlideBoxEmu,
  layers: readonly DeckLayer[] | undefined,
  assets: Map<string, PptxImageAsset>,
): PptxSlideItem[] {
  const { scaleX, scaleY } = computeSlideScale(slideInk, box);
  const units: PptxSlideItem[] = [];
  for (const item of orderSlideItemsForDraw(slideInk.strokes, slideInk.objects, layers, true)) {
    if (item.kind === "stroke") {
      const spec = buildStrokeShapeSpec(item.stroke, box, scaleX, scaleY);
      if (spec) units.push({ kind: "ink", spec });
      continue;
    }
    const obj = item.object;
    const objH = obj.type === "text" ? Math.max(obj.height, layoutTextBox(obj).boxHeight) : obj.height;
    const placed: PlacedBox = {
      x: Math.round(box.x + obj.x * scaleX),
      y: Math.round(box.y + obj.y * scaleY),
      cx: Math.max(1, Math.round(obj.width * scaleX)),
      cy: Math.max(1, Math.round(objH * scaleY)),
      rot: isFiniteNumber(obj.rotation) ? ((obj.rotation % 360) + 360) % 360 : 0,
      alpha: clamp(finiteOr(obj.opacity, 1), 0.05, 1),
    };
    if (obj.type === "image") {
      const asset = assets.get(obj.file);
      if (asset) units.push({ kind: "picture", asset, spec: { ...placed, file: obj.file } });
    } else {
      units.push({ kind: "text", spec: { ...placed, box: obj, scaleX, scaleY } });
    }
  }
  return units;
}

function serializePptxTextBoxXml(spec: PptxTextSpec, id: number, name: string): string {
  const { box, scaleX, scaleY } = spec;
  const padX = Math.max(0, Math.round(TEXT_BOX_PAD_X * scaleX));
  const padY = Math.max(0, Math.round(TEXT_BOX_PAD_Y * scaleY));
  const fillOf = (color: string) =>
    `<a:solidFill>${srgbClrXml(parseColorToHex(color), toOoxmlAlpha(spec.alpha))}</a:solidFill>`;
  const fill = box.background ? fillOf(box.background) : "<a:noFill/>";
  const sz = Math.max(100, Math.round((box.size * scaleY * 100) / EMU_PER_PT));
  const lineSpc = Math.max(
    100,
    Math.round((box.size * TEXT_LINE_HEIGHT_RATIO * scaleY * 100) / EMU_PER_PT),
  );
  const align = box.align === "center" ? "ctr" : box.align === "right" ? "r" : "l";
  const bullet = box.bullets
    ? `<a:buFont typeface="Arial"/><a:buChar char="${escapeXmlAttr(TEXT_BULLET_CHAR)}"/>`
    : "<a:buNone/>";
  const indent = Math.round(box.size * TEXT_BULLET_INDENT_RATIO * scaleX);
  const pPr =
    `<a:pPr${box.bullets ? ` marL="${indent}" indent="${-indent}"` : ""} algn="${align}">` +
    `<a:lnSpc><a:spcPts val="${lineSpc}"/></a:lnSpc>${bullet}</a:pPr>`;
  const runAttrs = [
    'lang="en-US"',
    `sz="${sz}"`,
    box.bold && 'b="1"',
    box.italic && 'i="1"',
    box.underline && 'u="sng"',
    'dirty="0"',
  ]
    .filter(Boolean)
    .join(" ");
  const rPr =
    `<a:rPr ${runAttrs}>${fillOf(box.color)}` +
    `<a:latin typeface="${escapeXmlAttr(resolvePptxFontFamily(box.font))}"/></a:rPr>`;

  const body = sanitizeXmlText(box.text)
    .split("\n")
    .map((line) => {
      const run = line ? `<a:r>${rPr}<a:t>${escapeXmlText(line)}</a:t></a:r>` : "";
      return `<a:p>${pPr}${run}<a:endParaRPr lang="en-US" sz="${sz}"/></a:p>`;
    })
    .join("");

  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${escapeXmlAttr(name)}"/>` +
    `<p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr>${xfrmXml(spec.x, spec.y, spec.cx, spec.cy, spec.rot)}` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fill}<a:ln><a:noFill/></a:ln></p:spPr>` +
    `<p:txBody><a:bodyPr wrap="square" lIns="${padX}" tIns="${padY}" rIns="${padX}" ` +
    `bIns="${padY}" anchor="t"><a:noAutofit/></a:bodyPr><a:lstStyle/>${body}</p:txBody></p:sp>`
  );
}

function serializePptxPictureXml(
  spec: PptxPictureSpec,
  relId: string,
  id: number,
  name: string,
): string {
  const alpha = toOoxmlAlpha(spec.alpha);
  return (
    `<p:pic><p:nvPicPr><p:cNvPr id="${id}" name="${escapeXmlAttr(name)}"/>` +
    `<p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>` +
    `<p:blipFill><a:blip r:embed="${escapeXmlAttr(relId)}">` +
    `${alpha !== null ? `<a:alphaModFix amt="${alpha}"/>` : ""}</a:blip>` +
    `<a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
    `<p:spPr>${xfrmXml(spec.x, spec.y, spec.cx, spec.cy, spec.rot)}` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
  );
}

export function serializeSlideUnits(
  units: readonly PptxSlideItem[],
  allocateId: () => number,
  addPictureRel: (file: string) => string | null,
): { shapes: Array<{ kind: PptxSlideItem["kind"]; xml: string }>; strokeCount: number } {
  const shapes: Array<{ kind: PptxSlideItem["kind"]; xml: string }> = [];
  let inkIdx = 0;
  let pictureIdx = 0;
  let textIdx = 0;
  for (const unit of units) {
    if (unit.kind === "ink") {
      shapes.push({
        kind: "ink",
        xml: serializeInkShapeXml(
          unit.spec,
          allocateId(),
          `${SLIDE_INK_SHAPE_NAME_PREFIX} ${++inkIdx}`,
        ),
      });
    } else if (unit.kind === "picture") {
      pictureIdx++;
      const relId = addPictureRel(unit.spec.file);
      if (relId) {
        shapes.push({
          kind: "picture",
          xml: serializePptxPictureXml(
            unit.spec,
            relId,
            allocateId(),
            `${SLIDE_INK_SHAPE_NAME_PREFIX} Picture ${pictureIdx}`,
          ),
        });
      }
    } else {
      shapes.push({
        kind: "text",
        xml: serializePptxTextBoxXml(
          unit.spec,
          allocateId(),
          `${SLIDE_INK_SHAPE_NAME_PREFIX} Text ${++textIdx}`,
        ),
      });
    }
  }
  return { shapes, strokeCount: inkIdx };
}
