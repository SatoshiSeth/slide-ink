import type { DeckLayer, SlideObject, SlideRect, SlideSize } from "../contracts";
import { isItemLayerHidden, isItemLayerLocked } from "../deck/layers";
import { clamp, round2 } from "../util/numbers";
import {
  buildLayerOrderInfo,
  compareSlideItemDrawOrder,
  type DrawableSlideItem,
} from "./strokeOrder";
import type { StrokeBounds } from "./strokeShape";
import { MIN_TEXT_BOX_WIDTH, layoutTextBox } from "./textLayout";

export type ObjectHandleKind = "nw" | "ne" | "se" | "sw" | "w" | "e" | "rotate";

export interface HandlePosition {
  kind: ObjectHandleKind;
  x: number;
  y: number;
}

const MIN_IMAGE_EDGE = 24;
const HANDLE_TOUCH_RADIUS_CSS = 22;
const HANDLE_VISUAL_RADIUS_CSS = 6;
const ROTATE_STEM_CSS = 28;
const round1 = (v: number): number => Math.round(v * 10) / 10;

export function rotatePointAround(
  x: number,
  y: number,
  cx: number,
  cy: number,
  deg: number
): [number, number] {
  if (!deg) return [x, y];
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = x - cx;
  const dy = y - cy;
  return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos];
}

export function objectCorners(obj: SlideObject): [number, number][] {
  const cx = obj.x + obj.width * 0.5;
  const cy = obj.y + obj.height * 0.5;
  const rot = obj.rotation ?? 0;
  return [
    rotatePointAround(obj.x, obj.y, cx, cy, rot),
    rotatePointAround(obj.x + obj.width, obj.y, cx, cy, rot),
    rotatePointAround(obj.x + obj.width, obj.y + obj.height, cx, cy, rot),
    rotatePointAround(obj.x, obj.y + obj.height, cx, cy, rot),
  ];
}

function pointsBounds(points: ReadonlyArray<readonly [number, number]>, pad = 0): StrokeBounds {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [px, py] of points) {
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }
  return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
}

export function objectBoundingBox(obj: SlideObject): SlideRect {
  if (!(obj.rotation ?? 0)) {
    return { x: obj.x, y: obj.y, width: obj.width, height: obj.height };
  }
  const b = pointsBounds(objectCorners(obj));
  return {
    x: b.minX,
    y: b.minY,
    width: Math.max(0, b.maxX - b.minX),
    height: Math.max(0, b.maxY - b.minY),
  };
}

export function objectToStrokeBounds(obj: SlideObject, pad = 2): StrokeBounds {
  const r = objectBoundingBox(obj);
  return { minX: r.x - pad, minY: r.y - pad, maxX: r.x + r.width + pad, maxY: r.y + r.height + pad };
}

export function hitTestObject(obj: SlideObject, x: number, y: number, pad = 4): boolean {
  const [lx, ly] = rotatePointAround(
    x, y, obj.x + obj.width * 0.5, obj.y + obj.height * 0.5, -(obj.rotation ?? 0)
  );
  return (
    lx >= obj.x - pad &&
    lx <= obj.x + obj.width + pad &&
    ly >= obj.y - pad &&
    ly <= obj.y + obj.height + pad
  );
}

export function findTopmostObjectAtPoint(
  objects: readonly SlideObject[],
  x: number,
  y: number,
  pad: number,
  layers?: readonly DeckLayer[]
): SlideObject | null {
  const layerInfo = layers && layers.length > 0 ? buildLayerOrderInfo(layers) : undefined;
  let best: SlideObject | null = null;
  let bestItem: DrawableSlideItem | null = null;
  for (const obj of objects) {
    if (isItemLayerHidden(obj.layer, layers) || isItemLayerLocked(obj.layer, layers)) continue;
    if (!hitTestObject(obj, x, y, pad)) continue;
    const cand: DrawableSlideItem = { kind: "object", object: obj };
    if (!bestItem || compareSlideItemDrawOrder(cand, bestItem, layerInfo) > 0) {
      best = obj;
      bestItem = cand;
    }
  }
  return best;
}

export function getObjectHandles(obj: SlideObject, cssScale: number): HandlePosition[] {
  const cx = obj.x + obj.width * 0.5;
  const cy = obj.y + obj.height * 0.5;
  const rot = obj.rotation ?? 0;
  const stem = Math.max(16, ROTATE_STEM_CSS / Math.max(0.25, cssScale));
  const local: Array<[ObjectHandleKind, number, number]> =
    obj.type === "image"
      ? [
          ["nw", obj.x, obj.y],
          ["ne", obj.x + obj.width, obj.y],
          ["se", obj.x + obj.width, obj.y + obj.height],
          ["sw", obj.x, obj.y + obj.height],
        ]
      : [
          ["w", obj.x, cy],
          ["e", obj.x + obj.width, cy],
        ];
  local.push(["rotate", cx, obj.y - stem]);
  return local.map(([kind, px, py]) => {
    const [rx, ry] = rotatePointAround(px, py, cx, cy, rot);
    return { kind, x: rx, y: ry };
  });
}

export function hitTestObjectHandle(
  obj: SlideObject,
  x: number,
  y: number,
  cssScale: number
): ObjectHandleKind | null {
  const safeScale = Math.max(0.25, cssScale);
  const hitRadiusSq = Math.max(8, HANDLE_TOUCH_RADIUS_CSS / safeScale) ** 2;
  let best: ObjectHandleKind | null = null;
  let bestDistSq = Infinity;
  for (const h of getObjectHandles(obj, safeScale)) {
    const dSq = (x - h.x) ** 2 + (y - h.y) ** 2;
    if (dSq <= hitRadiusSq && dSq < bestDistSq) {
      best = h.kind;
      bestDistSq = dSq;
    }
  }
  return best;
}

export function computeObjectHandleOverlayBounds(
  obj: SlideObject,
  cssScale: number
): StrokeBounds {
  const safeScale = Math.max(0.25, cssScale);
  const pad = Math.max(12, (HANDLE_VISUAL_RADIUS_CSS + 10) / safeScale);
  const pts: Array<readonly [number, number]> = [
    ...objectCorners(obj),
    ...getObjectHandles(obj, safeScale).map((h): [number, number] => [h.x, h.y]),
  ];
  return pointsBounds(pts, pad);
}

export function drawObjectSelectionHandles(
  ctx: CanvasRenderingContext2D,
  obj: SlideObject,
  cssScale: number,
  scaleX: number,
  scaleY: number,
  coverRect: SlideRect
): StrokeBounds {
  const safeScale = Math.max(0.25, cssScale);
  const invCss = 1 / safeScale;
  const cx = obj.x + obj.width * 0.5;
  const cy = obj.y + obj.height * 0.5;
  const rot = obj.rotation ?? 0;
  const handles = getObjectHandles(obj, safeScale);
  const rotHandle = handles.find((h) => h.kind === "rotate");
  const [topMidX, topMidY] = rotatePointAround(cx, obj.y, cx, cy, rot);
  const corners = objectCorners(obj);

  ctx.save();
  ctx.setTransform(scaleX, 0, 0, scaleY, -coverRect.x * scaleX, -coverRect.y * scaleY);
  ctx.beginPath();
  ctx.moveTo(corners[0]![0], corners[0]![1]);
  for (let i = 1; i < corners.length; i++) ctx.lineTo(corners[i]![0], corners[i]![1]);
  ctx.closePath();

  ctx.strokeStyle = "rgba(255, 255, 255, 0.9)";
  ctx.lineWidth = Math.max(1.5, 3 * invCss);
  if (typeof ctx.setLineDash === "function") ctx.setLineDash([]);
  ctx.stroke();

  ctx.strokeStyle = "#2563eb";
  ctx.lineWidth = Math.max(0.9, 1.5 * invCss);
  ctx.stroke();

  if (rotHandle) {
    ctx.beginPath();
    ctx.moveTo(topMidX, topMidY);
    ctx.lineTo(rotHandle.x, rotHandle.y);
    ctx.stroke();
  }

  const r = Math.max(3.5, HANDLE_VISUAL_RADIUS_CSS * invCss);
  ctx.fillStyle = "#ffffff";
  ctx.lineWidth = Math.max(1.1, 1.75 * invCss);
  for (const h of handles) {
    ctx.beginPath();
    ctx.arc(h.x, h.y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  ctx.restore();
  return computeObjectHandleOverlayBounds(obj, safeScale);
}

export function computeResizedObject(
  initial: SlideObject,
  handle: Exclude<ObjectHandleKind, "rotate">,
  curX: number,
  curY: number,
  slideSize: SlideSize
): SlideObject {
  const rot = initial.rotation ?? 0;
  const cx = initial.x + initial.width * 0.5;
  const cy = initial.y + initial.height * 0.5;
  const [localCurX, localCurY] = rotatePointAround(curX, curY, cx, cy, -rot);
  let nextW: number, nextH: number, nextLocalCx: number, nextLocalCy: number;

  if (initial.type === "text") {
    const isLeft = handle === "w" || handle === "nw" || handle === "sw";
    let left = initial.x;
    let right = initial.x + initial.width;
    if (isLeft) left = Math.min(right - MIN_TEXT_BOX_WIDTH, localCurX);
    else right = Math.max(left + MIN_TEXT_BOX_WIDTH, localCurX);
    nextW = clamp(right - left, MIN_TEXT_BOX_WIDTH, Math.max(MIN_TEXT_BOX_WIDTH, slideSize.width * 1.5));
    if (isLeft) left = right - nextW;
    else right = left + nextW;
    nextW = round2(nextW);
    nextH = round2(layoutTextBox({ ...initial, width: nextW }).boxHeight);
    nextLocalCx = (left + right) * 0.5;
    nextLocalCy = initial.y + nextH * 0.5;
  } else {
    const aspect = Math.max(0.05, initial.width / Math.max(1, initial.height));
    const isLeft = handle === "nw" || handle === "sw";
    const isTop = handle === "nw" || handle === "ne";
    const anchorX = isLeft ? initial.x + initial.width : initial.x;
    const anchorY = isTop ? initial.y + initial.height : initial.y;
    const dirX = isLeft ? -1 : 1;
    const dirY = isTop ? -1 : 1;
    const scaleW = Math.max(MIN_IMAGE_EDGE, (localCurX - anchorX) * dirX) / Math.max(1, initial.width);
    const scaleH = Math.max(MIN_IMAGE_EDGE, (localCurY - anchorY) * dirY) / Math.max(1, initial.height);
    const chosenScale = Math.abs(scaleW - 1) >= Math.abs(scaleH - 1) ? scaleW : scaleH;
    const maxW = Math.max(MIN_IMAGE_EDGE, slideSize.width * 2);
    const maxH = Math.max(MIN_IMAGE_EDGE, slideSize.height * 2);
    nextW = clamp(initial.width * chosenScale, MIN_IMAGE_EDGE, maxW);
    nextH = nextW / aspect;
    if (nextH < MIN_IMAGE_EDGE) {
      nextH = MIN_IMAGE_EDGE;
      nextW = nextH * aspect;
    } else if (nextH > maxH) {
      nextH = maxH;
      nextW = nextH * aspect;
    }
    nextW = round2(nextW);
    nextH = round2(nextH);
    nextLocalCx = anchorX + dirX * nextW * 0.5;
    nextLocalCy = anchorY + dirY * nextH * 0.5;
  }

  const [worldCx, worldCy] = rotatePointAround(nextLocalCx, nextLocalCy, cx, cy, rot);
  return {
    ...initial,
    x: round2(worldCx - nextW * 0.5),
    y: round2(worldCy - nextH * 0.5),
    width: nextW,
    height: nextH,
  };
}

export function computeRotatedObject(
  initial: SlideObject,
  startX: number,
  startY: number,
  curX: number,
  curY: number,
  snap15 = false
): SlideObject {
  const cx = initial.x + initial.width * 0.5;
  const cy = initial.y + initial.height * 0.5;
  const deltaDeg =
    ((Math.atan2(curY - cy, curX - cx) - Math.atan2(startY - cy, startX - cx)) * 180) / Math.PI;
  let nextDeg = (initial.rotation ?? 0) + deltaDeg;
  while (nextDeg > 180) nextDeg -= 360;
  while (nextDeg <= -180) nextDeg += 360;
  nextDeg = snap15 ? Math.round(nextDeg / 15) * 15 : round1(nextDeg);
  if (Math.abs(nextDeg) < 0.05) nextDeg = 0;
  const next: SlideObject = { ...initial };
  if (nextDeg === 0) delete next.rotation;
  else next.rotation = nextDeg;
  return next;
}
