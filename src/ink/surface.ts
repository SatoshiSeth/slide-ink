import {
  POINT_STRIDE,
  type ActiveTool,
  type DeckLayer,
  type InkChange,
  type InkSelection,
  type InkSurface,
  type InkSurfaceOptions,
  type InkTool,
  type SlideObject,
  type SlideRect,
  type Stroke,
  type ToolStyle,
} from "../contracts";
import { findLayerById, isItemLayerHidden, isItemLayerLocked } from "../deck/layers";
import { clamp, finiteOr, isFiniteNumber, round2 } from "../util/numbers";
import { recordLostUp, recordOrphanMove, recordSlowFrame, recordStrokeGap } from "./counters";
import { MAX_GL_CANVAS_PIXELS, SlideGpuLayer, sharedGpuRenderer } from "./gpuRenderer";
import { HoldDetector } from "./holdDetector";
import {
  computeObjectHandleOverlayBounds,
  computeResizedObject,
  computeRotatedObject,
  drawObjectSelectionHandles,
  findTopmostObjectAtPoint,
  hitTestObject,
  hitTestObjectHandle,
  objectBoundingBox,
  objectToStrokeBounds,
  type ObjectHandleKind,
} from "./objectHandles";
import {
  handleSharedTouchEnd,
  handleSharedTouchMove,
  handleSharedTouchStart,
  isPencilBusy,
  isTouchRejected,
  notePencilActivity,
  notePenPointerDown,
  notePenPointerUp,
  registerFingerHold,
  registerFingerPickup,
  unregisterFingerHold,
  unregisterFingerPickup,
} from "./palmRejection";
import {
  boundsToSlideRect,
  clampMoveDelta,
  clusterNearbyItems,
  expandGroupSelection,
  isPointInSlideRect,
  moveMixedItems,
  objectToSelectableItem,
  replaceObjectPreservingOrigin,
  selectItemsInLoop,
  strokeToSelectableItem,
  toggleItemSelection,
  type SelectableItem,
} from "./selection";
import {
  adjustSnappedShape,
  generateShapePoints,
  recognizeShape,
  type RecognizedShape,
} from "./shapeRecognize";
import { StrokeSpatialIndex } from "./spatialIndex";
import { buildLayerOrderInfo, compareSlideItemDrawOrder } from "./strokeOrder";
import {
  computePointRadius,
  computeShapedBounds,
  computeStrokeBounds,
  isDrawableInkTool,
  resolveStyleOpacity,
  shapePencilPoints,
  shapePoints,
  unionBounds,
  type StrokeBounds,
} from "./strokeShape";
import { generateStrokeId } from "../deck/id";
import {
  DEFAULT_TEXT_BOX_WIDTH,
  DEFAULT_TEXT_FONT_SIZE,
  MIN_TEXT_BOX_WIDTH,
  TEXT_BOX_PAD_Y,
  TEXT_LINE_HEIGHT_RATIO,
  drawTextBoxOn2DContext,
  layoutTextBox,
} from "./textLayout";
import { createElIn } from "../util/createElIn";

export type InkDrawMode = "raf" | "direct";

export interface DiagnosticsObserver {
  onPointerHandler(
    durationMs: number, sampleCount: number, isMove: boolean, eventTimeStamp: number,
    nowMs: number, coalescedCount: number, predictedCount: number,
    hasCoalescedMethod: boolean, hasPredictedMethod: boolean
  ): void;
  onWetFrame(
    durationMs: number, frameNowMs: number, latestInputTimeStamp: number, drawMode: InkDrawMode
  ): void;
  onFinishStroke(durationMs: number): void;
  onStylusTouchStart(nowMs: number): void;
  onPenPointerDown(nowMs: number): void;
  onStrokeActiveChange(active: boolean): void;
  onStrokeGap(gapMs: number): void;
  onRecoveredStalePointerDown?(): void;
  onRecoveredOrphanMove?(): void;
  onRawStrokeStart?(
    tool: InkTool, color: string, width: number, pressure: boolean,
    pointerType: string, drawMode: InkDrawMode
  ): void;
  onRawSample?(
    x: number, y: number, pressure: number, t: number,
    tiltX: number, tiltY: number, coalescedIndex: number
  ): void;
  onRawStrokeEnd?(strokeId: string): void;
}

export interface InternalInkSurface extends InkSurface {
  setDrawMode(mode: InkDrawMode): void;
  getCanvasPixelInfo(): {
    width: number;
    height: number;
    sharedGlWidth: number;
    sharedGlHeight: number;
    coverRect: SlideRect;
  };
}

const VIEWPORT_TILE_THRESHOLD_PIXELS = 6_000_000;
const VIEWPORT_MARGIN_CSS = 96;
const MAX_PREDICTED_POINTS = 4;
const MAX_PREDICTION_DIST = 24;
const MIN_SAMPLE_DIST_SQ = 0.08 * 0.08;
const MIN_PRESSURE_DELTA = 0.015;
const GAP_THRESHOLD_MS = 100;
const GAP_MIN_MOVE_DIST = 1.5;
const INCREMENTAL_SYNC_LIMIT = 32;
const MAX_TIMESTAMP_DRIFT_MS = 600_000;
const HOLD_MS = 500;
const HOLD_RADIUS_PX = 6;
const FINGER_HOLD_RADIUS_PX = 10;
const LASSO_MIN_MOVE_PX = 6;
const DRAG_SNAPSHOT_MAX_PIXELS = 4_000_000;
const SNAP_CUE_DURATION_MS = 220;
const WEBGL_UNAVAILABLE_TEXT = "Unable to draw ink: WebGL2 is not available on this device.";

type ActiveMode =
  | "draw" | "erase" | "drag" | "finger-drag"
  | "lasso" | "select-maybe-drag" | "resize" | "rotate" | "text-place";

type HitItem = { kind: "stroke"; stroke: Stroke } | { kind: "object"; object: SlideObject };
interface PixelRect { x0: number; y0: number; x1: number; y1: number; }

const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const hitIdOf = (hit: HitItem): string => (hit.kind === "stroke" ? hit.stroke.id : hit.object.id);
const sameRefs = <T>(a: readonly T[], b: readonly T[]): boolean =>
  a === b || (a.length === b.length && a.every((v, i) => v === b[i]));
const boundsOverlap = (a: StrokeBounds, b: StrokeBounds): boolean =>
  a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;

function unionPixelRect(a: PixelRect | null, b: PixelRect | null): PixelRect | null {
  if (!a) return b;
  if (!b) return a;
  return {
    x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1),
  };
}

function findTouchById(list: TouchList, id: number): Touch | null {
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (t && t.identifier === id) return t;
  }
  return null;
}

function insertStrokeSorted(strokes: Stroke[], stroke: Stroke): boolean {
  const len = strokes.length;
  if (len === 0 || compareIds(strokes[len - 1]!.id, stroke.id) < 0) {
    strokes.push(stroke);
    return true;
  }
  let lo = 0, hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareIds(strokes[mid]!.id, stroke.id) < 0) lo = mid + 1;
    else hi = mid;
  }
  strokes.splice(lo, 0, stroke);
  return lo === len;
}

function growFloat64(arr: Float64Array<ArrayBuffer>, needed: number): Float64Array<ArrayBuffer> {
  if (needed <= arr.length) return arr;
  let next = arr.length;
  while (next < needed) next *= 2;
  const copy = new Float64Array(next);
  copy.set(arr);
  return copy;
}

export function clampCanvasDimensions(
  cssWidth: number, cssHeight: number, devicePixelRatio: number
): { width: number; height: number } {
  const dpr = Math.max(1, finiteOr(devicePixelRatio, 1));
  const rawW = Math.max(1, Math.round(Math.max(1, cssWidth) * dpr));
  const rawH = Math.max(1, Math.round(Math.max(1, cssHeight) * dpr));
  const total = rawW * rawH;
  if (total <= MAX_GL_CANVAS_PIXELS) return { width: rawW, height: rawH };
  const scale = Math.sqrt(MAX_GL_CANVAS_PIXELS / total);
  return { width: Math.max(1, Math.floor(rawW * scale)), height: Math.max(1, Math.floor(rawH * scale)) };
}

function isScrollTargetRelevant(target: EventTarget | null, element: HTMLElement): boolean {
  if (!target) return false;
  const doc = element.ownerDocument;
  const win = doc?.defaultView;
  if ((win && target === win) || (doc && target === doc)) {
    return true;
  }
  const maybeNode = target as { contains?: (node: unknown) => boolean };
  if (typeof maybeNode.contains === "function") return maybeNode.contains(element);
  for (let cur = element.parentElement; cur; cur = cur.parentElement) {
    if (cur === (target as unknown as HTMLElement)) return true;
  }
  return false;
}

function trySetPointerCapture(el: HTMLElement, pointerId: number): void {
  try {
    el.setPointerCapture(pointerId);
  } catch {
    return;
  }
}

function tryReleasePointerCapture(el: HTMLElement, pointerId: number): void {
  try {
    if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId);
  } catch {
    return;
  }
}

function computeRangeBounds(
  pts: Float64Array, startIdx: number, endIdx: number, pad: number,
  predicted?: Float64Array, predictedCount = 0
): StrokeBounds | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = startIdx; i < endIdx; i++) {
    const x = pts[i * POINT_STRIDE]!, y = pts[i * POINT_STRIDE + 1]!;
    if (x - pad < minX) minX = x - pad;
    if (x + pad > maxX) maxX = x + pad;
    if (y - pad < minY) minY = y - pad;
    if (y + pad > maxY) maxY = y + pad;
  }
  if (predicted) {
    for (let i = 0; i < predictedCount; i++) {
      const x = predicted[i * POINT_STRIDE]!, y = predicted[i * POINT_STRIDE + 1]!;
      if (x - pad < minX) minX = x - pad;
      if (x + pad > maxX) maxX = x + pad;
      if (y - pad < minY) minY = y - pad;
      if (y + pad > maxY) maxY = y + pad;
    }
  }
  return minX <= maxX ? { minX, minY, maxX, maxY } : null;
}

function diffSortedStrokes(
  prev: readonly Stroke[], incoming: readonly Stroke[]
): { removed: Stroke[]; added: Stroke[]; tooMany: boolean } {
  const removed: Stroke[] = [], added: Stroke[] = [];
  let i = 0, j = 0;
  while (i < prev.length || j < incoming.length) {
    if (i < prev.length && j < incoming.length && prev[i] === incoming[j]) {
      i++;
      j++;
      continue;
    }
    let cmp: number;
    if (i >= prev.length) cmp = 1;
    else if (j >= incoming.length) cmp = -1;
    else cmp = compareIds(prev[i]!.id, incoming[j]!.id);
    if (cmp <= 0) removed.push(prev[i++]!);
    if (cmp >= 0) added.push(incoming[j++]!);
    if (removed.length + added.length > INCREMENTAL_SYNC_LIMIT) return { removed, added, tooMany: true };
  }
  return { removed, added, tooMany: false };
}

function capSnapshotSize(w: number, h: number): { width: number; height: number } {
  let dw = Math.max(1, Math.ceil(w)), dh = Math.max(1, Math.ceil(h));
  const maxPx = Math.min(MAX_GL_CANVAS_PIXELS, DRAG_SNAPSHOT_MAX_PIXELS);
  if (dw * dh > maxPx) {
    const sc = Math.sqrt(maxPx / (dw * dh));
    dw = Math.max(1, Math.floor(dw * sc));
    dh = Math.max(1, Math.floor(dh * sc));
  }
  return { width: dw, height: dh };
}

function computeSnapCueBounds(shape: RecognizedShape, pad: number): StrokeBounds {
  if (shape.kind === "line") {
    return {
      minX: Math.min(shape.x0, shape.x1) - pad, minY: Math.min(shape.y0, shape.y1) - pad,
      maxX: Math.max(shape.x0, shape.x1) + pad, maxY: Math.max(shape.y0, shape.y1) + pad,
    };
  }
  const maxR = shape.kind === "circle" ? shape.r : Math.max(shape.rx, shape.ry);
  return {
    minX: shape.cx - maxR - pad, minY: shape.cy - maxR - pad,
    maxX: shape.cx + maxR + pad, maxY: shape.cy + maxR + pad,
  };
}

export function createInkSurfaceInternal(
  options: InkSurfaceOptions,
  observer?: DiagnosticsObserver
): InternalInkSurface {
  const {
    host, size, onChange, onActiveChange, onSelectionChange,
    onBlockedDraw, onEditTextBox, onPlaceTextBox, imageProvider,
  } = options;
  const canPickUp = onSelectionChange !== undefined;
  const surfaceOwner = Symbol("ink-surface");

  const doc = host.ownerDocument;
  let win = doc.defaultView ?? window;
  const canvas = createElIn(doc, "canvas");
  Object.assign(canvas.style, {
    position: "absolute", top: "0%", left: "0%", width: "100%", height: "100%",
    display: "block", userSelect: "none", webkitUserSelect: "none", webkitTouchCallout: "none",
    touchAction: "pan-x pan-y pinch-zoom", pointerEvents: "auto",
  });
  host.appendChild(canvas);
  const ctx = canvas.getContext("2d");

  let errorBanner: HTMLElement | null = null;
  const showWebGlErrorBanner = (): void => {
    if (errorBanner) return;
    const banner = createElIn(doc, "div");
    banner.dataset.testid = "ink-webgl-error";
    banner.textContent = WEBGL_UNAVAILABLE_TEXT;
    Object.assign(banner.style, {
      position: "absolute", top: "8px", left: "8px", padding: "8px 12px", borderRadius: "6px",
      background: "rgba(185, 28, 28, 0.92)", color: "#ffffff", fontSize: "13px",
      fontWeight: "600", pointerEvents: "none",
    });
    host.appendChild(banner);
    errorBanner = banner;
  };

  let dryStrokes = options.strokes.slice().sort((a, b) => compareIds(a.id, b.id));
  let dryObjects: SlideObject[] = options.objects
    ? options.objects.slice().sort((a, b) => compareIds(a.id, b.id))
    : [];
  let deckLayers: readonly DeckLayer[] | undefined = options.layers;
  let activeLayerId: string | undefined = options.activeLayerId;
  let editingObjectId: string | null = null;
  const spatialIndex = new StrokeSpatialIndex(Math.max(24, Math.min(size.width, size.height) / 18));
  spatialIndex.rebuild(dryStrokes);

  let tool: ActiveTool = "pen", drawMode: InkDrawMode = "raf";
  let style: ToolStyle = { color: "#111827", width: 2.2 };
  let cssPixelsPerUnit = 1, dpr = 1;
  let visibleViewport: SlideRect | null = null, pendingViewport: SlideRect | null | undefined;
  let coverRect: SlideRect = { x: 0, y: 0, width: size.width, height: size.height };
  let isTiled = false, isViewportEmpty = false, pixelW = 0, pixelH = 0, scaleX = 1, scaleY = 1;
  let released = false, destroyed = false, fullDirty = true;
  let pendingDirtyRegions: StrokeBounds[] = [];

  let activePointerId: number | null = null, activePointerType: string | null = null;
  let activeMode: ActiveMode | null = null, activeStrokeTool: InkTool = "pen";
  let activeStrokeColor = style.color, activeStrokeWidth = style.width;
  let activeStrokeOpacity = 1, activeStrokePressure = true;
  let strokeStartNow = 0, strokeStartEventTs = 0, lastSampleDt = 0;
  let lastMoveNow = 0, lastMoveX = 0, lastMoveY = 0, latestInputTs = 0;
  let cachedOriginX = 0, cachedOriginY = 0, cachedLeft = 0, cachedTop = 0, cachedInvW = 1, cachedInvH = 1;
  let scrollDirty = false;

  let selectedIds: string[] = [], selectedIdSet = new Set<string>();
  let selectionBounds: SlideRect | null = null, prevSelectionOverlayBounds: StrokeBounds | null = null;
  let lastEmittedSelKey = "", lastTapTextId: string | null = null, lastTapTextTime = -Infinity;

  let baseCanvas: HTMLCanvasElement | null = null, baseCtx: CanvasRenderingContext2D | null = null;
  let dragCanvas: HTMLCanvasElement | null = null, dragCtx: CanvasRenderingContext2D | null = null;
  let dragStartSlideX = 0, dragStartSlideY = 0, dragOriginX = 0, dragOriginY = 0;
  let dragSpanW = 0, dragSpanH = 0, dragDx = 0, dragDy = 0;
  let dragNeedsRedraw = false, dragFirstFrame = false;
  let prevDragPixelRect: PixelRect | null = null;

  let transformHandle: ObjectHandleKind | null = null;
  let transformInitialObj: SlideObject | null = null, transformCurrentObj: SlideObject | null = null;
  let transformStartX = 0, transformStartY = 0, transformNeedsRedraw = false;

  let textPlaceStartX = 0, textPlaceStartY = 0, textPlaceCurX = 0, textPlaceCurY = 0;
  let textPlaceNeedsRedraw = false;

  let drawDownClientX = 0, drawDownClientY = 0, drawDownSlideX = 0, drawDownSlideY = 0;
  let drawMovedPastPickup = false, preDownSelectedIds: string[] = [];

  let selectShiftKey = false;
  let selectDownClientX = 0, selectDownClientY = 0, selectDownSlideX = 0, selectDownSlideY = 0;
  let lassoPoints: number[] = [], lassoMoved = false, lassoNeedsRedraw = false, lassoSnapshotReady = false;
  let prevLassoPixelRect: PixelRect | null = null;

  let fingerTouchId: number | null = null, fingerDownClientX = 0, fingerDownClientY = 0;
  let fingerDownTime = 0, fingerMoved = false, lastTouchHandledAt = -Infinity;

  let rawPoints = new Float64Array(4096 * POINT_STRIDE);
  let rawPointCount = 0, predictedPointCount = 0, drawnRawCount = 0;
  const predictedPoints = new Float64Array(MAX_PREDICTED_POINTS * POINT_STRIDE);
  let combinedScratch = new Float64Array((4096 + MAX_PREDICTED_POINTS) * POINT_STRIDE);
  let prevTailBounds: StrokeBounds | null = null, wetNeedsRedraw = false;
  let snappedInitial: RecognizedShape | null = null, snappedCurrent: RecognizedShape | null = null;
  let snapRefX = 0, snapRefY = 0, snapCueStartMs = -1, snapCueBounds: StrokeBounds | null = null;

  let eraseSamples = new Float64Array(1024 * 2);
  let eraseSampleCount = 0, eraseProcessedCount = 0, erasedInGesture: Stroke[] = [];
  const erasedIdSet = new Set<string>();
  let eraserPrevX = 0, eraserPrevY = 0, hasEraserPrev = false, prevEraserBounds: StrokeBounds | null = null;
  let rafId: number | null = null;

  const isVisible = (): boolean => !released && !isViewportEmpty;
  const canPaint = (): boolean => Boolean(ctx) && isVisible() && pixelW > 0 && pixelH > 0;
  const invCssScale = (): number => 1 / Math.max(0.25, cssPixelsPerUnit);
  const pointerHitRadius = (): number => Math.max(8, 12 * invCssScale());
  const toSlideX = (clientX: number): number => cachedOriginX + (clientX - cachedLeft) * cachedInvW;
  const toSlideY = (clientY: number): number => cachedOriginY + (clientY - cachedTop) * cachedInvH;
  const activeMaxRadius = (): number =>
    computePointRadius(
      1, activeStrokeWidth, activeStrokePressure,
      activeStrokeTool === "highlighter", activeStrokeTool === "pencil"
    ) + 4;

  const syncGpuLayer = (): void => {
    sharedGpuRenderer.syncLayerItems(gpuLayer, dryStrokes, dryObjects, deckLayers, editingObjectId);
  };

  const replaceDryObjects = (removedIds: ReadonlySet<string>, added: readonly SlideObject[]): void => {
    dryObjects = dryObjects
      .filter((o) => !removedIds.has(o.id))
      .concat(added)
      .sort((a, b) => compareIds(a.id, b.id));
  };

  const getActiveLayerBlockReason = (): "hidden" | "locked" | null => {
    const layer = findLayerById(deckLayers, activeLayerId);
    if (!layer) return null;
    if (layer.hidden || layer.deleted) return "hidden";
    return layer.locked ? "locked" : null;
  };

  const isStrokeInteractable = (s: Stroke): boolean =>
    isDrawableInkTool(s.tool) &&
    !isItemLayerHidden(s.layer, deckLayers) &&
    !isItemLayerLocked(s.layer, deckLayers);

  const isObjectInteractable = (o: SlideObject): boolean =>
    o.id !== editingObjectId &&
    !isItemLayerHidden(o.layer, deckLayers) &&
    !isItemLayerLocked(o.layer, deckLayers);

  const getSingleSelectedObject = (): SlideObject | null => {
    if (selectedIds.length !== 1) return null;
    const obj = dryObjects.find((o) => o.id === selectedIds[0]) ?? null;
    return obj && isObjectInteractable(obj) ? obj : null;
  };

  const gpuLayer = new SlideGpuLayer(() => {
    if (destroyed || !isVisible()) return;
    syncGpuLayer();
    redrawAllNow();
  });
  sharedGpuRenderer.registerLayer(gpuLayer);
  syncGpuLayer();
  if (sharedGpuRenderer.isUnavailable()) showWebGlErrorBanner();

  const unsubscribeImages =
    imageProvider?.subscribe((file) => {
      if (destroyed || released) return;
      let matched = false;
      for (const o of dryObjects) {
        if (o.type === "image" && o.file === file) {
          pendingDirtyRegions.push(objectToStrokeBounds(o, 6));
          matched = true;
        }
      }
      if (matched && !isViewportEmpty) scheduleFrame();
    }) ?? null;

  const followWindow = (): void => {
    const next = canvas.ownerDocument.defaultView;
    if (!next || next === win) return;
    cancelFrame();
    win.removeEventListener("scroll", onAnyScroll, { capture: true });
    win = next;
    win.addEventListener("scroll", onAnyScroll, { capture: true, passive: true });
  };

  const scheduleFrame = (): void => {
    if (destroyed || !isVisible()) return;
    followWindow();
    if (rafId === null) rafId = win.requestAnimationFrame(onAnimationFrame);
  };

  const cancelFrame = (): void => {
    if (rafId !== null) {
      win.cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  const redrawAllNow = (): void => {
    if (!isVisible()) return;
    fullDirty = true;
    flushDirty();
  };

  const setSlideTransform = (c2d: CanvasRenderingContext2D): void => {
    c2d.setTransform(scaleX, 0, 0, scaleY, -coverRect.x * scaleX, -coverRect.y * scaleY);
  };

  const blitBaseRect = (x0: number, y0: number, x1: number, y1: number): void => {
    const dw = x1 - x0, dh = y1 - y0;
    if (!ctx || !baseCanvas || dw <= 0 || dh <= 0) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(x0, y0, dw, dh);
    ctx.drawImage(baseCanvas, x0, y0, dw, dh, x0, y0, dw, dh);
  };

  const strokeDashedSelection = (c2d: CanvasRenderingContext2D, dashLen: number): void => {
    const invCss = invCssScale();
    c2d.strokeStyle = "rgba(255, 255, 255, 0.85)";
    c2d.lineWidth = Math.max(1.5, 3 * invCss);
    if (typeof c2d.setLineDash === "function") c2d.setLineDash([]);
    c2d.stroke();
    c2d.strokeStyle = "#2563eb";
    c2d.lineWidth = Math.max(0.9, 1.5 * invCss);
    if (typeof c2d.setLineDash === "function") c2d.setLineDash([dashLen * invCss, 4 * invCss]);
    c2d.stroke();
  };

  const renderSlideGpu = (
    targetCtx: CanvasRenderingContext2D,
    rx: number, ry: number, rw: number, rh: number, wetTool: InkTool | null
  ): boolean =>
    sharedGpuRenderer.renderRect(
      targetCtx, gpuLayer, wetTool, rx, ry, rw, rh,
      coverRect.x + rx / scaleX, coverRect.y + ry / scaleY, rw / scaleX, rh / scaleY,
      coverRect.x, coverRect.y, scaleX, scaleY, activeLayerId, imageProvider
    );

  const renderPixelRect = (
    rx: number, ry: number, rw: number, rh: number, wetTool: InkTool | null
  ): void => {
    if (!ctx || !isVisible() || rw <= 0 || rh <= 0) return;
    if (!renderSlideGpu(ctx, rx, ry, rw, rh, wetTool) && sharedGpuRenderer.isUnavailable()) {
      showWebGlErrorBanner();
    }
  };

  const toPixelRect = (
    minX: number, minY: number, maxX: number, maxY: number, padPx: number
  ): PixelRect => ({
    x0: Math.max(0, Math.floor((minX - coverRect.x) * scaleX) - padPx),
    y0: Math.max(0, Math.floor((minY - coverRect.y) * scaleY) - padPx),
    x1: Math.min(pixelW, Math.ceil((maxX - coverRect.x) * scaleX) + padPx),
    y1: Math.min(pixelH, Math.ceil((maxY - coverRect.y) * scaleY) + padPx),
  });

  const renderRegion = (bounds: StrokeBounds, wetTool: InkTool | null): void => {
    if (pixelW <= 0 || pixelH <= 0) return;
    const r = toPixelRect(bounds.minX, bounds.minY, bounds.maxX, bounds.maxY, 4);
    if (r.x1 > r.x0 && r.y1 > r.y0) renderPixelRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0, wetTool);
  };

  const selectionOverlayPad = (): number => clamp(6 * invCssScale(), 3, 10);

  const expandSelectionOverlayBounds = (rect: SlideRect): StrokeBounds => {
    const pad = selectionOverlayPad() + 6 * invCssScale() + 3;
    return {
      minX: rect.x - pad, minY: rect.y - pad,
      maxX: rect.x + rect.width + pad, maxY: rect.y + rect.height + pad,
    };
  };

  const drawSelectionBox = (rect: SlideRect, lifted: boolean): StrokeBounds | null => {
    if (!canPaint()) return null;
    const c2d = ctx!, pad = selectionOverlayPad();
    c2d.save();
    setSlideTransform(c2d);
    c2d.beginPath();
    c2d.rect(rect.x - pad, rect.y - pad, rect.width + pad * 2, rect.height + pad * 2);
    if (lifted) {
      c2d.fillStyle = "rgba(59, 130, 246, 0.08)";
      c2d.fill();
    }
    strokeDashedSelection(c2d, 6);
    c2d.restore();
    return expandSelectionOverlayBounds(rect);
  };

  const drawCurrentSelectionOverlay = (): StrokeBounds | null => {
    if (!canPaint() || !selectionBounds) return null;
    const singleObj = getSingleSelectedObject();
    return singleObj
      ? drawObjectSelectionHandles(ctx!, singleObj, cssPixelsPerUnit, scaleX, scaleY, coverRect)
      : drawSelectionBox(selectionBounds, false);
  };

  const flushDirty = (): void => {
    const wetTool = activeMode === "draw" && rawPointCount > 0 ? activeStrokeTool : null;
    const canDrawSel =
      selectionBounds !== null &&
      (activeMode === null || activeMode === "draw" || activeMode === "erase" ||
        activeMode === "select-maybe-drag");
    if (fullDirty) {
      fullDirty = false;
      pendingDirtyRegions.length = 0;
      if (pixelW > 0 && pixelH > 0) renderPixelRect(0, 0, pixelW, pixelH, wetTool);
      prevSelectionOverlayBounds = canDrawSel ? drawCurrentSelectionOverlay() : null;
      return;
    }
    const regions = pendingDirtyRegions;
    pendingDirtyRegions = [];
    const touchesOverlay = Boolean(
      prevSelectionOverlayBounds && regions.some((r) => boundsOverlap(r, prevSelectionOverlayBounds!))
    );
    if (touchesOverlay && prevSelectionOverlayBounds) regions.push(prevSelectionOverlayBounds);
    for (let i = 0; i < regions.length; i++) renderRegion(regions[i]!, wetTool);
    if (canDrawSel && selectionBounds) {
      if (touchesOverlay || !prevSelectionOverlayBounds) {
        prevSelectionOverlayBounds = drawCurrentSelectionOverlay();
      }
    } else if (touchesOverlay) {
      prevSelectionOverlayBounds = null;
    }
  };

  const zeroCanvas = (): void => {
    pixelW = pixelH = canvas.width = canvas.height = 0;
    sharedGpuRenderer.setLayerSize(gpuLayer, 0, 0);
    cancelFrame();
  };

  const setViewportEmpty = (): void => {
    isViewportEmpty = true;
    isTiled = false;
    zeroCanvas();
  };

  const applyLayout = (forceResizeCheck: boolean): void => {
    if (destroyed || released) return;
    if (visibleViewport && (visibleViewport.width <= 0 || visibleViewport.height <= 0)) {
      setViewportEmpty();
      return;
    }
    const fullPixels =
      Math.round(Math.max(1, size.width * cssPixelsPerUnit) * dpr) *
      Math.round(Math.max(1, size.height * cssPixelsPerUnit) * dpr);
    const shouldTile = visibleViewport !== null && fullPixels > VIEWPORT_TILE_THRESHOLD_PIXELS;

    let nextCover: SlideRect = { x: 0, y: 0, width: size.width, height: size.height };
    if (shouldTile && visibleViewport) {
      const vx0 = clamp(visibleViewport.x, 0, size.width);
      const vy0 = clamp(visibleViewport.y, 0, size.height);
      const vx1 = clamp(visibleViewport.x + visibleViewport.width, 0, size.width);
      const vy1 = clamp(visibleViewport.y + visibleViewport.height, 0, size.height);
      if (vx1 <= vx0 || vy1 <= vy0) {
        setViewportEmpty();
        return;
      }
      const margin = VIEWPORT_MARGIN_CSS / Math.max(0.05, cssPixelsPerUnit);
      const cx0 = clamp(vx0 - margin, 0, size.width), cy0 = clamp(vy0 - margin, 0, size.height);
      const desiredW = Math.max(1e-3, clamp(vx1 + margin, 0, size.width) - cx0);
      const desiredH = Math.max(1e-3, clamp(vy1 + margin, 0, size.height) - cy0);
      if (
        !forceResizeCheck && !isViewportEmpty && isTiled &&
        vx0 >= coverRect.x && vy0 >= coverRect.y &&
        vx1 <= coverRect.x + coverRect.width && vy1 <= coverRect.y + coverRect.height &&
        coverRect.width <= desiredW * 1.15 && coverRect.height <= desiredH * 1.15
      ) {
        return;
      }
      nextCover = { x: cx0, y: cy0, width: desiredW, height: desiredH };
    }

    const dims = clampCanvasDimensions(
      nextCover.width * cssPixelsPerUnit, nextCover.height * cssPixelsPerUnit, dpr
    );
    const rectChanged =
      isViewportEmpty || isTiled !== shouldTile ||
      Math.abs(nextCover.x - coverRect.x) > 1e-4 || Math.abs(nextCover.y - coverRect.y) > 1e-4 ||
      Math.abs(nextCover.width - coverRect.width) > 1e-4 ||
      Math.abs(nextCover.height - coverRect.height) > 1e-4;
    const sizeChanged = dims.width !== pixelW || dims.height !== pixelH || canvas.width !== dims.width;
    isViewportEmpty = false;
    isTiled = shouldTile;
    coverRect = nextCover;

    if (rectChanged) {
      const invW = size.width > 1e-6 ? 100 / size.width : 100;
      const invH = size.height > 1e-6 ? 100 / size.height : 100;
      Object.assign(canvas.style, {
        left: `${coverRect.x * invW}%`, top: `${coverRect.y * invH}%`,
        width: `${coverRect.width * invW}%`, height: `${coverRect.height * invH}%`,
      });
    }
    if (sizeChanged || rectChanged) {
      pixelW = dims.width;
      pixelH = dims.height;
      if (canvas.width !== pixelW || canvas.height !== pixelH) {
        canvas.width = pixelW;
        canvas.height = pixelH;
      }
      sharedGpuRenderer.setLayerSize(gpuLayer, pixelW, pixelH);
      scaleX = pixelW / Math.max(1e-6, coverRect.width);
      scaleY = pixelH / Math.max(1e-6, coverRect.height);
      drawnRawCount = 0;
      prevTailBounds = null;
      redrawAllNow();
      if (activeMode === "draw") {
        wetNeedsRedraw = true;
        scheduleFrame();
      }
    } else if (forceResizeCheck) {
      redrawAllNow();
    }
  };

  const applyPendingViewport = (): void => {
    if (pendingViewport === undefined) return;
    visibleViewport = pendingViewport ? { ...pendingViewport } : null;
    pendingViewport = undefined;
    applyLayout(false);
  };

  const resetDrawBuffers = (): void => {
    rawPointCount = 0;
    predictedPointCount = 0;
    drawnRawCount = 0;
    prevTailBounds = null;
    wetNeedsRedraw = false;
  };

  const resetEraseState = (): void => {
    erasedInGesture = [];
    erasedIdSet.clear();
    eraseSampleCount = 0;
    eraseProcessedCount = 0;
    hasEraserPrev = false;
  };

  const renderWetFrame = (mode: InkDrawMode): void => {
    wetNeedsRedraw = false;
    if (!isVisible() || activeMode !== "draw" || rawPointCount <= 0) return;
    const frameStart = performance.now();
    const isHl = activeStrokeTool === "highlighter", isPencil = activeStrokeTool === "pencil";

    let pts = rawPoints, totalPts = rawPointCount;
    if (predictedPointCount > 0) {
      totalPts = rawPointCount + predictedPointCount;
      combinedScratch = growFloat64(combinedScratch, totalPts * POINT_STRIDE);
      const rawFloats = rawPointCount * POINT_STRIDE;
      combinedScratch.set(rawPoints.subarray(0, rawFloats), 0);
      combinedScratch.set(predictedPoints.subarray(0, predictedPointCount * POINT_STRIDE), rawFloats);
      pts = combinedScratch;
    }
    const shaped = isPencil
      ? shapePencilPoints(pts, totalPts, activeStrokeWidth, activeStrokePressure)
      : shapePoints(pts, totalPts, activeStrokeWidth, activeStrokePressure, isHl);
    const wetZ = gpuLayer.computeWetSlot(activeStrokeTool, activeLayerId).z;
    sharedGpuRenderer.uploadWetStroke(shaped, activeStrokeTool, activeStrokeColor, activeStrokeOpacity, wetZ);

    const maxR = activeMaxRadius();
    const shapeBoundsNow = computeShapedBounds(shaped, 4, isPencil ? 4 : 3);
    const dirtyBounds =
      drawnRawCount === 0
        ? unionBounds(unionBounds(shapeBoundsNow, prevTailBounds), snapCueBounds)
        : unionBounds(
            prevTailBounds,
            computeRangeBounds(
              rawPoints, Math.max(0, drawnRawCount - 3), rawPointCount,
              maxR, predictedPoints, predictedPointCount
            )
          );
    if (dirtyBounds) renderRegion(dirtyBounds, activeStrokeTool);

    prevTailBounds =
      snappedCurrent !== null
        ? shapeBoundsNow
        : computeRangeBounds(
            rawPoints, Math.max(0, rawPointCount - 3), rawPointCount,
            maxR, predictedPoints, predictedPointCount
          );
    drawnRawCount = rawPointCount;

    if (snapCueStartMs >= 0) renderSnapCueOverlay();

    const frameEnd = performance.now();
    const frameDurationMs = frameEnd - frameStart;
    recordSlowFrame(frameDurationMs);
    observer?.onWetFrame(frameDurationMs, frameEnd, latestInputTs, mode);
  };

  const renderSnapCueOverlay = (): void => {
    if (snapCueStartMs < 0) return;
    const elapsed = performance.now() - snapCueStartMs;
    if (elapsed >= SNAP_CUE_DURATION_MS || activeMode !== "draw" || !snappedCurrent || !canPaint()) {
      snapCueStartMs = -1;
      if (snapCueBounds && isVisible()) {
        renderRegion(snapCueBounds, activeMode === "draw" && rawPointCount > 0 ? activeStrokeTool : null);
      }
      snapCueBounds = null;
      return;
    }

    const c2d = ctx!, t = clamp(elapsed / SNAP_CUE_DURATION_MS, 0, 1);
    const expand = (2 + 4 * t) / Math.max(0.5, cssPixelsPerUnit);
    const nextBounds = computeSnapCueBounds(snappedCurrent, activeStrokeWidth * 0.5 + expand + 4);

    c2d.save();
    setSlideTransform(c2d);
    c2d.strokeStyle = `rgba(59, 130, 246, ${(0.55 * (1 - t)).toFixed(3)})`;
    c2d.lineWidth = Math.max(1, 2 / Math.max(0.5, cssPixelsPerUnit));
    c2d.beginPath();
    if (snappedCurrent.kind === "line") {
      c2d.moveTo(snappedCurrent.x0, snappedCurrent.y0);
      c2d.lineTo(snappedCurrent.x1, snappedCurrent.y1);
    } else {
      const rx = (snappedCurrent.kind === "circle" ? snappedCurrent.r : snappedCurrent.rx) + expand;
      const ry = (snappedCurrent.kind === "circle" ? snappedCurrent.r : snappedCurrent.ry) + expand;
      const th = snappedCurrent.kind === "circle" ? 0 : snappedCurrent.theta;
      const c = Math.cos(th), s = Math.sin(th);
      for (let i = 0; i <= 48; i++) {
        const a = (i / 48) * Math.PI * 2;
        const lx = Math.cos(a) * rx, ly = Math.sin(a) * ry;
        const px = snappedCurrent.cx + lx * c - ly * s;
        const py = snappedCurrent.cy + lx * s + ly * c;
        if (i === 0) c2d.moveTo(px, py);
        else c2d.lineTo(px, py);
      }
      c2d.closePath();
    }
    c2d.stroke();
    c2d.restore();
    snapCueBounds = unionBounds(snapCueBounds, nextBounds);
    scheduleFrame();
  };

  const applySnappedShapePoints = (shape: RecognizedShape): void => {
    const shapePts = generateShapePoints(shape);
    rawPoints = growFloat64(rawPoints, shapePts.length);
    rawPoints.set(shapePts, 0);
    rawPointCount = shapePts.length / POINT_STRIDE;
    predictedPointCount = 0;
    drawnRawCount = 0;
    wetNeedsRedraw = true;
  };

  const handleDrawHold = (): void => {
    if (destroyed || released || activeMode !== "draw" || snappedInitial !== null || rawPointCount < 2) {
      return;
    }
    const recognized = recognizeShape(rawPoints, rawPointCount, cssPixelsPerUnit);
    if (!recognized) return;

    snapRefX = rawPoints[(rawPointCount - 1) * POINT_STRIDE]!;
    snapRefY = rawPoints[(rawPointCount - 1) * POINT_STRIDE + 1]!;
    snappedInitial = snappedCurrent = recognized;
    activeStrokePressure = false;
    prevTailBounds = unionBounds(
      prevTailBounds,
      computeRangeBounds(
        rawPoints, 0, rawPointCount, activeMaxRadius(), predictedPoints, predictedPointCount
      )
    );
    snapCueStartMs = performance.now();
    applySnappedShapePoints(recognized);
    if (drawMode === "direct") renderWetFrame("direct");
    scheduleFrame();
  };

  const buildSelectableItems = (): SelectableItem[] => [
    ...dryStrokes
      .filter(isStrokeInteractable)
      .map((s) => strokeToSelectableItem(s, spatialIndex.getBounds(s.id) ?? computeStrokeBounds(s))),
    ...dryObjects.filter(isObjectInteractable).map(objectToSelectableItem),
  ];

  const getItemBoundsById = (id: string): StrokeBounds | null => {
    const sb = spatialIndex.getBounds(id);
    if (sb) {
      const s = dryStrokes.find((st) => st.id === id);
      return s && isStrokeInteractable(s) ? sb : null;
    }
    const obj = dryObjects.find((o) => o.id === id);
    if (obj && isObjectInteractable(obj)) {
      const rect = objectBoundingBox(obj);
      return { minX: rect.x, minY: rect.y, maxX: rect.x + rect.width, maxY: rect.y + rect.height };
    }
    return null;
  };

  const computeSelectedBoundsFromIndex = (ids: readonly string[]): SlideRect | null => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const id of ids) {
      const b = getItemBoundsById(id);
      if (!b) continue;
      if (b.minX < minX) minX = b.minX;
      if (b.minY < minY) minY = b.minY;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.maxY > maxY) maxY = b.maxY;
    }
    return minX <= maxX && minY <= maxY ? boundsToSlideRect({ minX, minY, maxX, maxY }) : null;
  };

  const setSelectedIds = (ids: string[]): void => {
    selectedIds = ids;
    selectedIdSet = new Set(ids);
    selectionBounds = computeSelectedBoundsFromIndex(ids);
  };

  const clearSelectionState = (): void => {
    selectedIds = [];
    selectedIdSet.clear();
    selectionBounds = null;
    prevSelectionOverlayBounds = null;
  };

  const emitSelectionChange = (): void => {
    const payload: InkSelection | null =
      selectedIds.length > 0 && selectionBounds
        ? { ids: selectedIds.slice(), bounds: { ...selectionBounds } }
        : null;
    const b = payload?.bounds;
    const key = payload
      ? `${payload.ids.join(",")}|${b!.x.toFixed(2)},${b!.y.toFixed(2)},` +
        `${b!.width.toFixed(2)},${b!.height.toFixed(2)}`
      : "";
    if (key === lastEmittedSelKey) return;
    lastEmittedSelKey = key;
    onSelectionChange?.(payload);
  };

  const applySelectionInternal = (ids: readonly string[], notify: boolean): void => {
    const prevOverlay = prevSelectionOverlayBounds;
    const valid: string[] = [], seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id) || !getItemBoundsById(id)) continue;
      seen.add(id);
      valid.push(id);
    }
    selectedIds = valid;
    selectedIdSet = seen;
    selectionBounds = computeSelectedBoundsFromIndex(valid);
    if (prevOverlay) pendingDirtyRegions.push(prevOverlay);
    const singleObj = getSingleSelectedObject();
    if (singleObj) pendingDirtyRegions.push(computeObjectHandleOverlayBounds(singleObj, cssPixelsPerUnit));
    else if (selectionBounds) pendingDirtyRegions.push(expandSelectionOverlayBounds(selectionBounds));
    if (isVisible() && (prevOverlay || selectionBounds)) scheduleFrame();
    if (notify) emitSelectionChange();
  };

  const pruneSelection = (forceApply: boolean): void => {
    if (selectedIds.length === 0) return;
    const kept = selectedIds.filter((id) => getItemBoundsById(id) !== null);
    if (forceApply || kept.length !== selectedIds.length) applySelectionInternal(kept, true);
  };

  const resyncFull = (prune: boolean): void => {
    syncGpuLayer();
    fullDirty = true;
    pendingDirtyRegions.length = 0;
    if (prune) pruneSelection(true);
    if (isVisible()) scheduleFrame();
  };

  const findTopmostHitAtPoint = (
    x: number, y: number, strokeRadius: number, objectPad = 4
  ): HitItem | null => {
    const layerInfo = deckLayers && deckLayers.length > 0 ? buildLayerOrderInfo(deckLayers) : undefined;
    const hitStroke = spatialIndex.queryPointHit(x, y, strokeRadius, isStrokeInteractable, layerInfo);
    const hitObj = findTopmostObjectAtPoint(
      editingObjectId ? dryObjects.filter((o) => o.id !== editingObjectId) : dryObjects,
      x, y, objectPad, deckLayers
    );
    if (hitStroke && hitObj) {
      const cmp = compareSlideItemDrawOrder(
        { kind: "object", object: hitObj }, { kind: "stroke", stroke: hitStroke }, layerInfo
      );
      return cmp >= 0 ? { kind: "object", object: hitObj } : { kind: "stroke", stroke: hitStroke };
    }
    if (hitObj) return { kind: "object", object: hitObj };
    return hitStroke ? { kind: "stroke", stroke: hitStroke } : null;
  };

  const resolvePickupIds = (hit: HitItem, existingSelected: readonly string[]): string[] => {
    const hitId = hitIdOf(hit);
    if (existingSelected.length > 0 && existingSelected.includes(hitId)) {
      const valid = existingSelected.filter((id) => getItemBoundsById(id) !== null);
      if (valid.length > 0) return valid;
    }
    const items = buildSelectableItems();
    return hit.kind === "object"
      ? expandGroupSelection(items, [hit.object.id])
      : clusterNearbyItems(items, hit.stroke.id);
  };

  const releaseScratchCanvases = (): void => {
    if (baseCanvas) baseCanvas.width = baseCanvas.height = 0;
    if (dragCanvas) dragCanvas.width = dragCanvas.height = 0;
    prevDragPixelRect = prevLassoPixelRect = null;
    lassoSnapshotReady = false;
  };

  const ensureScratchCanvas = (kind: "base" | "drag"): CanvasRenderingContext2D | null => {
    if (kind === "base") {
      if (!baseCanvas) {
        baseCanvas = createElIn(doc, "canvas");
        baseCtx = baseCanvas.getContext("2d");
      }
      return baseCtx;
    }
    if (!dragCanvas) {
      dragCanvas = createElIn(doc, "canvas");
      dragCtx = dragCanvas.getContext("2d");
    }
    return dragCtx;
  };

  const renderOffscreenSnapshots = (
    bgStrokes: readonly Stroke[], bgObjects: readonly SlideObject[],
    fgStrokes: readonly Stroke[], fgObjects: readonly SlideObject[],
    fgLayers: readonly DeckLayer[] | undefined, fgActiveLayer: string | undefined,
    originX: number, originY: number, spanW: number, spanH: number
  ): void => {
    if (!isVisible() || pixelW <= 0 || pixelH <= 0) return;
    const bCtx = ensureScratchCanvas("base"), dCtx = ensureScratchCanvas("drag");
    if (!bCtx || !dCtx || !baseCanvas || !dragCanvas) return;

    baseCanvas.width = pixelW;
    baseCanvas.height = pixelH;
    sharedGpuRenderer.syncLayerItems(gpuLayer, bgStrokes, bgObjects, deckLayers, editingObjectId);
    renderSlideGpu(bCtx, 0, 0, pixelW, pixelH, null);

    const dims = capSnapshotSize(spanW * scaleX, spanH * scaleY);
    dragCanvas.width = dims.width;
    dragCanvas.height = dims.height;

    const tempLayer = new SlideGpuLayer(() => undefined);
    sharedGpuRenderer.syncLayerItems(tempLayer, fgStrokes, fgObjects, fgLayers, null);
    sharedGpuRenderer.renderRect(
      dCtx, tempLayer, null, 0, 0, dims.width, dims.height,
      originX, originY, spanW, spanH, originX, originY,
      dims.width / Math.max(1, spanW), dims.height / Math.max(1, spanH),
      fgActiveLayer, imageProvider
    );
    sharedGpuRenderer.releaseLayer(tempLayer, false);
  };

  const beginDragSnapshots = (ids: readonly string[]): boolean => {
    const idSet = new Set(ids);
    const unselectedStrokes: Stroke[] = [], selectedStrokes: Stroke[] = [];
    for (const s of dryStrokes) (idSet.has(s.id) ? selectedStrokes : unselectedStrokes).push(s);
    const unselectedObjects: SlideObject[] = [], selectedObjects: SlideObject[] = [];
    for (const o of dryObjects) (idSet.has(o.id) ? selectedObjects : unselectedObjects).push(o);
    if (selectedStrokes.length === 0 && selectedObjects.length === 0) return false;
    const selBounds = computeSelectedBoundsFromIndex(ids);
    if (!selBounds) return false;
    selectionBounds = selBounds;
    dragDx = dragDy = 0;
    prevDragPixelRect = null;
    dragFirstFrame = dragNeedsRedraw = true;
    dragOriginX = selBounds.x - 4;
    dragOriginY = selBounds.y - 4;
    dragSpanW = Math.max(1, selBounds.width + 8);
    dragSpanH = Math.max(1, selBounds.height + 8);
    renderOffscreenSnapshots(
      unselectedStrokes, unselectedObjects, selectedStrokes, selectedObjects,
      deckLayers, activeLayerId, dragOriginX, dragOriginY, dragSpanW, dragSpanH
    );
    return true;
  };

  const renderDragFrame = (): void => {
    dragNeedsRedraw = false;
    if (!canPaint() || !selectionBounds || !baseCanvas || !dragCanvas) return;
    if (baseCanvas.width <= 0 || dragCanvas.width <= 0) return;

    const dstX = (dragOriginX + dragDx - coverRect.x) * scaleX;
    const dstY = (dragOriginY + dragDy - coverRect.y) * scaleY;
    const dstW = dragSpanW * scaleX, dstH = dragSpanH * scaleY;
    const padPx = Math.ceil((selectionOverlayPad() + 8 * invCssScale() + 4) * Math.max(scaleX, scaleY));
    const nextRect: PixelRect = {
      x0: Math.max(0, Math.floor(dstX - padPx)), y0: Math.max(0, Math.floor(dstY - padPx)),
      x1: Math.min(pixelW, Math.ceil(dstX + dstW + padPx)),
      y1: Math.min(pixelH, Math.ceil(dstY + dstH + padPx)),
    };
    const dirty = dragFirstFrame
      ? { x0: 0, y0: 0, x1: pixelW, y1: pixelH }
      : unionPixelRect(prevDragPixelRect, nextRect)!;
    dragFirstFrame = false;

    blitBaseRect(dirty.x0, dirty.y0, dirty.x1, dirty.y1);
    ctx!.drawImage(dragCanvas, 0, 0, dragCanvas.width, dragCanvas.height, dstX, dstY, dstW, dstH);
    prevSelectionOverlayBounds = drawSelectionBox(
      {
        x: selectionBounds.x + dragDx, y: selectionBounds.y + dragDy,
        width: selectionBounds.width, height: selectionBounds.height,
      },
      true
    );
    prevDragPixelRect = nextRect;
  };

  const drawOrScheduleDrag = (): void => {
    if (drawMode === "direct") renderDragFrame();
    else scheduleFrame();
  };

  const updateDragPosition = (clientX: number, clientY: number): void => {
    if (!selectionBounds) return;
    const curX = toSlideX(clientX), curY = toSlideY(clientY);
    if (!Number.isFinite(curX) || !Number.isFinite(curY)) return;
    const clamped = clampMoveDelta(selectionBounds, curX - dragStartSlideX, curY - dragStartSlideY, size);
    dragDx = clamped.dx;
    dragDy = clamped.dy;
    dragNeedsRedraw = true;
  };

  const commitOrCancelDrag = (commit: boolean): InkChange | null => {
    const oldBounds = selectionBounds ? expandSelectionOverlayBounds(selectionBounds) : null;
    const movedBounds = selectionBounds
      ? expandSelectionOverlayBounds({
          x: selectionBounds.x + dragDx, y: selectionBounds.y + dragDy,
          width: selectionBounds.width, height: selectionBounds.height,
        })
      : null;
    releaseScratchCanvases();
    dragNeedsRedraw = false;

    if (commit && (Math.abs(dragDx) > 0.01 || Math.abs(dragDy) > 0.01)) {
      const res = moveMixedItems(
        dryStrokes.filter((s) => selectedIdSet.has(s.id)),
        dryObjects.filter((o) => selectedIdSet.has(o.id)),
        dragDx, dragDy, size, generateStrokeId
      );
      dragDx = dragDy = 0;
      const addedObjects = res.change.addedObjects ?? [];
      const removedObjects = res.change.removedObjects ?? [];
      if (res.change.added.length > 0 || addedObjects.length > 0) {
        const removedStrokeIds = new Set(res.change.removed.map((s) => s.id));
        dryStrokes = dryStrokes.filter((s) => !removedStrokeIds.has(s.id));
        for (const s of res.change.removed) spatialIndex.remove(s.id);
        for (const s of res.change.added) {
          insertStrokeSorted(dryStrokes, s);
          spatialIndex.insert(s);
        }
        if (addedObjects.length > 0 || removedObjects.length > 0) {
          replaceDryObjects(new Set(removedObjects.map((o) => o.id)), addedObjects);
        }
        syncGpuLayer();
        setSelectedIds(res.ids);
        const dirty = unionBounds(
          unionBounds(oldBounds, movedBounds),
          selectionBounds ? expandSelectionOverlayBounds(selectionBounds) : null
        );
        if (isVisible()) {
          if (dirty && !fullDirty) {
            pendingDirtyRegions.push(dirty);
            flushDirty();
          } else {
            redrawAllNow();
          }
        }
        return res.change;
      }
    }

    dragDx = dragDy = 0;
    syncGpuLayer();
    if (!commit) clearSelectionState();
    redrawAllNow();
    return null;
  };

  const beginObjectTransform = (
    obj: SlideObject, handle: ObjectHandleKind, startX: number, startY: number
  ): void => {
    transformHandle = handle;
    transformInitialObj = transformCurrentObj = obj;
    transformStartX = startX;
    transformStartY = startY;
    transformNeedsRedraw = true;

    const unrotatedObj: SlideObject = { ...obj, x: 0, y: 0 };
    delete unrotatedObj.rotation;
    renderOffscreenSnapshots(
      dryStrokes, dryObjects.filter((o) => o.id !== obj.id),
      [], [unrotatedObj], undefined, undefined, 0, 0, obj.width, obj.height
    );
  };

  const updateTransformPosition = (
    clientX: number, clientY: number, shiftKey: boolean, allowDirect: boolean
  ): void => {
    if (!transformInitialObj || !transformHandle) return;
    const curX = toSlideX(clientX), curY = toSlideY(clientY);
    if (!Number.isFinite(curX) || !Number.isFinite(curY)) return;
    transformCurrentObj =
      activeMode === "rotate"
        ? computeRotatedObject(transformInitialObj, transformStartX, transformStartY, curX, curY, shiftKey)
        : computeResizedObject(
            transformInitialObj, transformHandle as Exclude<ObjectHandleKind, "rotate">, curX, curY, size
          );
    transformNeedsRedraw = true;
    if (allowDirect && drawMode === "direct") renderTransformFrame();
    else scheduleFrame();
  };

  const renderTransformFrame = (): void => {
    transformNeedsRedraw = false;
    if (!canPaint() || !transformCurrentObj || !baseCanvas || baseCanvas.width <= 0) return;

    blitBaseRect(0, 0, pixelW, pixelH);
    const c2d = ctx!, obj = transformCurrentObj;
    const rad = ((obj.rotation ?? 0) * Math.PI) / 180;
    const opacity = isFiniteNumber(obj.opacity) ? clamp(obj.opacity, 0.05, 1) : 1;

    c2d.save();
    setSlideTransform(c2d);
    c2d.translate(obj.x + obj.width * 0.5, obj.y + obj.height * 0.5);
    if (rad) c2d.rotate(rad);
    c2d.translate(-obj.width * 0.5, -obj.height * 0.5);
    if (obj.type === "text" && transformHandle !== "rotate") {
      c2d.globalAlpha = opacity;
      drawTextBoxOn2DContext(c2d, obj, layoutTextBox(obj));
    } else if (dragCanvas && dragCanvas.width > 0 && dragCanvas.height > 0) {
      c2d.drawImage(dragCanvas, 0, 0, dragCanvas.width, dragCanvas.height, 0, 0, obj.width, obj.height);
    }
    c2d.restore();

    prevSelectionOverlayBounds = drawObjectSelectionHandles(
      c2d, obj, cssPixelsPerUnit, scaleX, scaleY, coverRect
    );
  };

  const commitOrCancelTransform = (commit: boolean): InkChange | null => {
    const initial = transformInitialObj, current = transformCurrentObj;
    transformHandle = transformInitialObj = transformCurrentObj = null;
    transformNeedsRedraw = false;
    releaseScratchCanvases();

    if (
      commit && initial && current &&
      (Math.abs(current.x - initial.x) > 0.01 || Math.abs(current.y - initial.y) > 0.01 ||
        Math.abs(current.width - initial.width) > 0.01 || Math.abs(current.height - initial.height) > 0.01 ||
        Math.abs((current.rotation ?? 0) - (initial.rotation ?? 0)) > 0.05)
    ) {
      const res = replaceObjectPreservingOrigin(initial, current, generateStrokeId);
      const nextObj = res.change.addedObjects?.[0];
      if (nextObj) {
        replaceDryObjects(new Set([initial.id]), [nextObj]);
        syncGpuLayer();
        setSelectedIds(res.ids);
        redrawAllNow();
        return res.change;
      }
    }

    syncGpuLayer();
    redrawAllNow();
    return null;
  };

  const startTextPlace = (x: number, y: number): void => {
    activeMode = "text-place";
    textPlaceStartX = textPlaceCurX = x;
    textPlaceStartY = textPlaceCurY = y;
    textPlaceNeedsRedraw = true;
    beginLassoSnapshot();
    scheduleFrame();
  };

  const updateTextPlacePosition = (clientX: number, clientY: number): void => {
    const curX = toSlideX(clientX), curY = toSlideY(clientY);
    if (!Number.isFinite(curX) || !Number.isFinite(curY)) return;
    textPlaceCurX = curX;
    textPlaceCurY = curY;
    textPlaceNeedsRedraw = true;
    scheduleFrame();
  };

  const renderTextPlaceFrame = (): void => {
    textPlaceNeedsRedraw = false;
    if (!ctx || !lassoSnapshotReady || !baseCanvas || baseCanvas.width <= 0) return;
    blitBaseRect(0, 0, pixelW, pixelH);

    const x0 = Math.min(textPlaceStartX, textPlaceCurX);
    const y0 = Math.min(textPlaceStartY, textPlaceCurY);
    const w = Math.max(MIN_TEXT_BOX_WIDTH, Math.abs(textPlaceCurX - textPlaceStartX));
    const h = Math.max(
      DEFAULT_TEXT_FONT_SIZE * TEXT_LINE_HEIGHT_RATIO + TEXT_BOX_PAD_Y * 2,
      Math.abs(textPlaceCurY - textPlaceStartY)
    );
    const invCss = invCssScale();

    ctx.save();
    setSlideTransform(ctx);
    ctx.fillStyle = "rgba(59, 130, 246, 0.06)";
    ctx.fillRect(x0, y0, w, h);
    ctx.strokeStyle = "#2563eb";
    ctx.lineWidth = Math.max(1, 1.5 * invCss);
    if (typeof ctx.setLineDash === "function") ctx.setLineDash([5 * invCss, 4 * invCss]);
    ctx.strokeRect(x0, y0, w, h);
    ctx.restore();
  };

  const endTextPlacePreview = (): SlideRect => {
    textPlaceNeedsRedraw = false;
    releaseScratchCanvases();
    redrawAllNow();
    const draggedW = Math.abs(textPlaceCurX - textPlaceStartX);
    const minH = round2(DEFAULT_TEXT_FONT_SIZE * TEXT_LINE_HEIGHT_RATIO + TEXT_BOX_PAD_Y * 2);
    const width =
      draggedW >= 12
        ? round2(clamp(draggedW, MIN_TEXT_BOX_WIDTH, size.width))
        : round2(Math.min(DEFAULT_TEXT_BOX_WIDTH, Math.max(MIN_TEXT_BOX_WIDTH, size.width - 24)));
    const rawX = draggedW >= 12 ? Math.min(textPlaceStartX, textPlaceCurX) : textPlaceStartX;
    const rawY = draggedW >= 12 ? Math.min(textPlaceStartY, textPlaceCurY) : textPlaceStartY;
    return {
      x: round2(clamp(rawX, 8, Math.max(8, size.width - width - 8))),
      y: round2(clamp(rawY, 8, Math.max(8, size.height - minH - 8))),
      width, height: minH,
    };
  };

  const beginLassoSnapshot = (): void => {
    if (lassoSnapshotReady || !canPaint()) return;
    if (prevSelectionOverlayBounds) {
      renderRegion(prevSelectionOverlayBounds, null);
      prevSelectionOverlayBounds = null;
    }
    const bCtx = ensureScratchCanvas("base");
    if (!bCtx || !baseCanvas) return;
    baseCanvas.width = pixelW;
    baseCanvas.height = pixelH;
    bCtx.setTransform(1, 0, 0, 1, 0, 0);
    bCtx.clearRect(0, 0, pixelW, pixelH);
    bCtx.drawImage(canvas, 0, 0);
    lassoSnapshotReady = true;
    prevLassoPixelRect = null;
  };

  const renderLassoFrame = (): void => {
    lassoNeedsRedraw = false;
    if (!ctx || !lassoSnapshotReady || !baseCanvas || baseCanvas.width <= 0 || lassoPoints.length < 4) {
      return;
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < lassoPoints.length; i += 2) {
      const px = lassoPoints[i]!, py = lassoPoints[i + 1]!;
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    const nextRect = toPixelRect(minX, minY, maxX, maxY, Math.ceil(6 * Math.max(scaleX, scaleY)) + 6);
    const dirty = unionPixelRect(prevLassoPixelRect, nextRect)!;
    blitBaseRect(dirty.x0, dirty.y0, dirty.x1, dirty.y1);

    ctx.save();
    setSlideTransform(ctx);
    ctx.beginPath();
    ctx.moveTo(lassoPoints[0]!, lassoPoints[1]!);
    for (let i = 2; i < lassoPoints.length; i += 2) ctx.lineTo(lassoPoints[i]!, lassoPoints[i + 1]!);
    ctx.closePath();
    ctx.fillStyle = "rgba(59, 130, 246, 0.08)";
    ctx.fill();
    strokeDashedSelection(ctx, 5);
    ctx.restore();
    prevLassoPixelRect = nextRect;
  };

  const restoreLassoSnapshot = (): void => {
    if (lassoSnapshotReady && baseCanvas && baseCanvas.width > 0 && prevLassoPixelRect) {
      const r = prevLassoPixelRect;
      blitBaseRect(r.x0, r.y0, r.x1, r.y1);
    }
    releaseScratchCanvases();
  };

  const tryDoubleTapText = (hitId: string, now: number): boolean => {
    if (lastTapTextId === hitId && now - lastTapTextTime <= 420) {
      lastTapTextId = null;
      return true;
    }
    lastTapTextId = hitId;
    lastTapTextTime = now;
    return false;
  };

  const handleTapSelect = (clientX: number, clientY: number, shift: boolean): void => {
    refreshCachedRect();
    const hit = findTopmostHitAtPoint(toSlideX(clientX), toSlideY(clientY), pointerHitRadius(), 4);
    if (!hit) {
      lastTapTextId = null;
      if (!shift) applySelectionInternal([], true);
      return;
    }
    const hitId = hitIdOf(hit);
    if (!shift && hit.kind === "object" && hit.object.type === "text") {
      if (tryDoubleTapText(hitId, performance.now())) {
        applySelectionInternal([hitId], true);
        onEditTextBox?.(hitId);
        return;
      }
    } else {
      lastTapTextId = null;
    }
    const items = buildSelectableItems();
    applySelectionInternal(
      shift ? toggleItemSelection(items, selectedIds, hitId) : expandGroupSelection(items, [hitId]),
      true
    );
  };

  const beginDragFromPickup = (pickedIds: string[], startX: number, startY: number): void => {
    activeMode = "drag";
    dragStartSlideX = startX;
    dragStartSlideY = startY;
    applySelectionInternal(pickedIds, false);
    beginDragSnapshots(pickedIds);
    emitSelectionChange();
    drawOrScheduleDrag();
  };

  const handlePickupHold = (): void => {
    if (destroyed || released) return;
    if (activeMode === "draw") {
      if (drawMovedPastPickup || snappedInitial !== null) return;
      const hit = findTopmostHitAtPoint(drawDownSlideX, drawDownSlideY, pointerHitRadius(), 4);
      if (!hit) return;

      resetDrawBuffers();
      holdDetector.cancel();
      sharedGpuRenderer.uploadWetStroke(null, activeStrokeTool, activeStrokeColor, activeStrokeOpacity);
      const pickedIds = resolvePickupIds(hit, preDownSelectedIds);
      if (pickedIds.length > 0) beginDragFromPickup(pickedIds, drawDownSlideX, drawDownSlideY);
    } else if (activeMode === "lasso" && !lassoMoved) {
      const hit = findTopmostHitAtPoint(selectDownSlideX, selectDownSlideY, pointerHitRadius(), 4);
      if (!hit) return;
      const pickedIds = resolvePickupIds(hit, selectedIds);
      if (pickedIds.length > 0) beginDragFromPickup(pickedIds, selectDownSlideX, selectDownSlideY);
    }
  };

  const pickupHoldDetector = new HoldDetector({
    holdMs: HOLD_MS, moveRadiusPx: HOLD_RADIUS_PX, onHold: handlePickupHold,
  });

  const isTouchOwnedMode = (): boolean =>
    activePointerId === null &&
    (activeMode === "finger-drag" || activeMode === "resize" || activeMode === "rotate" ||
      activeMode === "text-place");

  const cancelFingerHoldOnly = (): void => {
    fingerHoldDetector.cancel();
    unregisterFingerHold(surfaceOwner);
    if (!isTouchOwnedMode()) fingerTouchId = null;
  };

  const endTouchGesture = (commit: boolean, now?: number): void => {
    fingerHoldDetector.cancel();
    unregisterFingerHold(surfaceOwner);
    if (!isTouchOwnedMode()) {
      fingerTouchId = null;
      return;
    }
    const mode = activeMode;
    unregisterFingerPickup(surfaceOwner);
    activeMode = null;
    fingerTouchId = null;
    scrollDirty = false;
    if (now !== undefined) lastTouchHandledAt = now;

    if (mode === "text-place") {
      const rect = commit ? endTextPlacePreview() : null;
      if (!commit) {
        textPlaceNeedsRedraw = false;
        releaseScratchCanvases();
        redrawAllNow();
      }
      onActiveChange(false);
      applyPendingViewport();
      if (rect) onPlaceTextBox?.(rect);
      return;
    }

    const change = mode === "finger-drag" ? commitOrCancelDrag(commit) : commitOrCancelTransform(commit);
    onActiveChange(false);
    applyPendingViewport();
    if (change) onChange(change);
    if (commit || mode === "finger-drag") emitSelectionChange();
  };

  const cancelTouchOrHold = (): void => {
    if (isTouchOwnedMode()) endTouchGesture(false);
    else cancelFingerHoldOnly();
  };

  const handleFingerHold = (clientX: number, clientY: number): void => {
    if (destroyed || released || activeMode !== null || fingerTouchId === null) return;
    const now = performance.now();
    if (isPencilBusy(now) || isTouchRejected(fingerTouchId)) {
      cancelFingerHoldOnly();
      return;
    }
    refreshCachedRect();
    const slideX = toSlideX(clientX), slideY = toSlideY(clientY);
    const hit = findTopmostHitAtPoint(slideX, slideY, Math.max(10, 16 * invCssScale()), 6);
    const pickedIds = hit ? resolvePickupIds(hit, selectedIds) : [];
    if (pickedIds.length === 0) {
      cancelFingerHoldOnly();
      return;
    }
    unregisterFingerHold(surfaceOwner);
    activeMode = "finger-drag";
    dragStartSlideX = slideX;
    dragStartSlideY = slideY;
    lastTouchHandledAt = now;
    registerFingerPickup(surfaceOwner, () => endTouchGesture(false));
    applySelectionInternal(pickedIds, false);
    beginDragSnapshots(pickedIds);
    onActiveChange(true);
    emitSelectionChange();
    scheduleFrame();
  };

  const fingerHoldDetector = new HoldDetector({
    holdMs: HOLD_MS, moveRadiusPx: FINGER_HOLD_RADIUS_PX, onHold: handleFingerHold,
  });

  const holdDetector = new HoldDetector({
    holdMs: HOLD_MS, moveRadiusPx: HOLD_RADIUS_PX, onHold: handleDrawHold,
  });

  const processEraseFrame = (force = false): void => {
    if ((!force && activeMode !== "erase") || eraseProcessedCount >= eraseSampleCount) return;
    const eraserRadius = Math.max(4, style.width * 0.5);
    let dirtyBounds: StrokeBounds | null = prevEraserBounds;
    let removedAny = false;

    for (let i = eraseProcessedCount; i < eraseSampleCount; i++) {
      const x = eraseSamples[i * 2]!, y = eraseSamples[i * 2 + 1]!;
      const x0 = hasEraserPrev ? eraserPrevX : x, y0 = hasEraserPrev ? eraserPrevY : y;
      eraserPrevX = x;
      eraserPrevY = y;
      hasEraserPrev = true;
      for (const hit of spatialIndex.queryEraseHits(x0, y0, x, y, eraserRadius, isStrokeInteractable)) {
        if (erasedIdSet.has(hit.id)) continue;
        erasedIdSet.add(hit.id);
        erasedInGesture.push(hit);
        dirtyBounds = unionBounds(dirtyBounds, spatialIndex.remove(hit.id));
        removedAny = true;
      }
    }
    eraseProcessedCount = eraseSampleCount;

    if (removedAny) {
      dryStrokes = dryStrokes.filter((s) => !erasedIdSet.has(s.id));
      syncGpuLayer();
    }
    if (fullDirty) flushDirty();
    else if (dirtyBounds) renderRegion(dirtyBounds, null);

    if (!force && hasEraserPrev && canPaint()) {
      const c2d = ctx!;
      c2d.save();
      setSlideTransform(c2d);
      c2d.strokeStyle = "rgba(100, 116, 139, 0.55)";
      c2d.lineWidth = Math.max(0.75, 1.2 / Math.max(0.5, scaleX));
      c2d.beginPath();
      c2d.arc(eraserPrevX, eraserPrevY, eraserRadius, 0, Math.PI * 2);
      c2d.stroke();
      c2d.restore();
      const pad = eraserRadius + 3;
      prevEraserBounds = {
        minX: eraserPrevX - pad, minY: eraserPrevY - pad,
        maxX: eraserPrevX + pad, maxY: eraserPrevY + pad,
      };
    } else {
      prevEraserBounds = null;
    }
  };

  const onAnimationFrame = (): void => {
    rafId = null;
    if (destroyed || !isVisible()) return;
    if (activeMode === "drag" || activeMode === "finger-drag") {
      if (dragNeedsRedraw) renderDragFrame();
      return;
    }
    if (activeMode === "resize" || activeMode === "rotate") {
      if (transformNeedsRedraw) renderTransformFrame();
      return;
    }
    if (activeMode === "text-place") {
      if (textPlaceNeedsRedraw) renderTextPlaceFrame();
      return;
    }
    if (activeMode === "lasso" && lassoMoved) {
      if (lassoNeedsRedraw) renderLassoFrame();
      return;
    }
    if (fullDirty || pendingDirtyRegions.length > 0) flushDirty();
    if (activeMode === "draw" && wetNeedsRedraw) {
      renderWetFrame("raf");
    } else if (activeMode === "draw" && snapCueStartMs >= 0) {
      if (snapCueBounds) renderRegion(snapCueBounds, activeStrokeTool);
      renderSnapCueOverlay();
    } else if (activeMode === "erase" && eraseProcessedCount < eraseSampleCount) {
      processEraseFrame(false);
    }
  };

  const refreshCachedRect = (): void => {
    const rect = canvas.getBoundingClientRect();
    cachedOriginX = coverRect.x;
    cachedOriginY = coverRect.y;
    cachedLeft = rect.left;
    cachedTop = rect.top;
    cachedInvW = rect.width > 1e-6 ? coverRect.width / rect.width : 1;
    cachedInvH = rect.height > 1e-6 ? coverRect.height / rect.height : 1;
    scrollDirty = false;
  };

  const captureDrawSample = (
    sample: PointerEvent, isPen: boolean, fallbackNow: number, idx: number
  ): void => {
    const x = cachedOriginX + (sample.clientX - cachedLeft) * cachedInvW;
    const y = cachedOriginY + (sample.clientY - cachedTop) * cachedInvH;
    let pressure = isPen && sample.pressure > 0 ? sample.pressure : 0.5;
    if (activeStrokeTool === "pencil" && isPen) {
      const tiltDeg = Math.hypot(finiteOr(sample.tiltX, 0), finiteOr(sample.tiltY, 0));
      if (tiltDeg > 0.5) pressure = clamp(pressure * (1.06 - 0.26 * Math.min(1, tiltDeg / 70)), 0.1, 1);
    }
    let rawDt = fallbackNow - strokeStartNow;
    if (strokeStartEventTs > 0 && Number.isFinite(sample.timeStamp) && sample.timeStamp > 0) {
      const diff = sample.timeStamp - strokeStartEventTs;
      if (diff >= -1000 && diff <= MAX_TIMESTAMP_DRIFT_MS) rawDt = diff;
    }
    const dt = (lastSampleDt = Math.max(lastSampleDt, Math.round(Math.max(0, rawDt))));
    observer?.onRawSample?.(x, y, pressure, dt, sample.tiltX ?? 0, sample.tiltY ?? 0, idx);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const rx = round2(x), ry = round2(y);
    const rp = Math.round((Number.isFinite(pressure) ? pressure : 0.5) * 1000) / 1000;
    if (rawPointCount > 0) {
      const prev = (rawPointCount - 1) * POINT_STRIDE;
      const dx = rx - rawPoints[prev]!, dy = ry - rawPoints[prev + 1]!;
      const dp = Math.abs(rp - rawPoints[prev + 2]!);
      if (dx * dx + dy * dy < MIN_SAMPLE_DIST_SQ && dp < MIN_PRESSURE_DELTA) return;
    }
    rawPoints = growFloat64(rawPoints, (rawPointCount + 1) * POINT_STRIDE);
    const base = rawPointCount * POINT_STRIDE;
    rawPoints[base] = rx;
    rawPoints[base + 1] = ry;
    rawPoints[base + 2] = rp;
    rawPoints[base + 3] = dt;
    rawPointCount++;
  };

  const finishActiveGesture = (): void => {
    holdDetector.cancel();
    pickupHoldDetector.cancel();
    if (activeMode === null) return;
    if (isTouchOwnedMode()) {
      endTouchGesture(true);
      return;
    }
    const mode = activeMode, wasPen = activePointerType === "pen";
    const wasSnapped = snappedCurrent !== null, activeCueBounds = snapCueBounds;
    snappedInitial = snappedCurrent = snapCueBounds = null;
    snapCueStartMs = -1;
    activeMode = activePointerId = activePointerType = null;
    scrollDirty = false;
    if (wasPen) notePenPointerUp(surfaceOwner, performance.now());

    let change: InkChange | null = null;
    let placedTextRect: SlideRect | null = null;
    if (mode === "draw") {
      const finishStart = performance.now();
      sharedGpuRenderer.uploadWetStroke(null, activeStrokeTool, activeStrokeColor, activeStrokeOpacity);
      if (rawPointCount > 0) {
        const finishedStroke: Stroke = {
          id: generateStrokeId(),
          tool: activeStrokeTool,
          color: activeStrokeColor,
          width: activeStrokeWidth,
          pressure: activeStrokePressure,
          opacity: activeStrokeOpacity,
          ...(activeLayerId ? { layer: activeLayerId } : {}),
          points: Array.from(rawPoints.subarray(0, rawPointCount * POINT_STRIDE)),
        };
        const isTopmost = insertStrokeSorted(dryStrokes, finishedStroke);
        const strokeBounds = spatialIndex.insert(finishedStroke);
        if (isTopmost) sharedGpuRenderer.appendLayerStroke(gpuLayer, finishedStroke);
        else syncGpuLayer();

        if (isVisible()) {
          if (fullDirty) {
            flushDirty();
          } else {
            if (pendingDirtyRegions.length > 0) flushDirty();
            const dirtyFinish =
              !isTopmost || drawnRawCount === 0 || wasSnapped || activeCueBounds !== null
                ? unionBounds(unionBounds(strokeBounds, prevTailBounds), activeCueBounds)
                : unionBounds(
                    prevTailBounds,
                    computeRangeBounds(
                      rawPoints, Math.max(0, drawnRawCount - 3), rawPointCount, activeMaxRadius()
                    )
                  );
            if (dirtyFinish) renderRegion(dirtyFinish, null);
          }
        }
        observer?.onRawStrokeEnd?.(finishedStroke.id);
        change = { added: [finishedStroke], removed: [] };
      }
      resetDrawBuffers();
      observer?.onFinishStroke(performance.now() - finishStart);
    } else if (mode === "erase") {
      processEraseFrame(true);
      if (prevEraserBounds && isVisible()) {
        renderRegion(prevEraserBounds, null);
        prevEraserBounds = null;
      }
      if (erasedInGesture.length > 0) change = { added: [], removed: erasedInGesture };
      resetEraseState();
    } else if (mode === "drag") {
      change = commitOrCancelDrag(true);
    } else if (mode === "resize" || mode === "rotate") {
      change = commitOrCancelTransform(true);
    } else if (mode === "text-place") {
      placedTextRect = endTextPlacePreview();
    } else if (mode === "select-maybe-drag") {
      const hit = findTopmostHitAtPoint(selectDownSlideX, selectDownSlideY, pointerHitRadius(), 4);
      if (hit) {
        const hitId = hitIdOf(hit);
        if (hit.kind === "object" && hit.object.type === "text" && selectedIdSet.has(hitId)) {
          if (tryDoubleTapText(hitId, performance.now())) onEditTextBox?.(hitId);
        } else if (!selectedIdSet.has(hitId)) {
          lastTapTextId = null;
          applySelectionInternal(expandGroupSelection(buildSelectableItems(), [hitId]), true);
        }
      }
    } else if (mode === "lasso") {
      const wasLoop = lassoMoved, loopPts = lassoPoints, shift = selectShiftKey;
      lassoMoved = lassoNeedsRedraw = false;
      lassoPoints = [];
      restoreLassoSnapshot();
      if (!wasLoop) {
        handleTapSelect(selectDownClientX, selectDownClientY, shift);
      } else {
        const byId = new Map<string, Stroke>(dryStrokes.map((s) => [s.id, s]));
        const loopHits = selectItemsInLoop(buildSelectableItems(), loopPts, {
          getSamplePoints: (id) => byId.get(id)?.points ?? null,
        });
        applySelectionInternal(shift ? Array.from(new Set([...selectedIds, ...loopHits])) : loopHits, true);
      }
    }

    observer?.onStrokeActiveChange(false);
    onActiveChange(false);
    applyPendingViewport();
    if (change) onChange(change);
    if (mode === "drag" || mode === "resize" || mode === "rotate") emitSelectionChange();
    if (placedTextRect) onPlaceTextBox?.(placedTextRect);
  };

  const resolveTs = (ts: number, now: number): number =>
    Number.isFinite(ts) && ts > 0 && Math.abs(now - ts) < 5000 && ts <= now + 2 ? ts : now;

  const isInsideSelection = (x: number, y: number, singleObj: SlideObject | null): boolean => {
    if (selectShiftKey || !selectionBounds) return false;
    const boxPad = Math.max(6, 8 * invCssScale());
    if (singleObj !== null) {
      if (hitTestObject(singleObj, x, y, boxPad)) return true;
    } else if (isPointInSlideRect(x, y, selectionBounds, boxPad)) {
      return true;
    }
    const hit = findTopmostHitAtPoint(x, y, pointerHitRadius(), 4);
    return hit !== null && selectedIdSet.has(hitIdOf(hit));
  };

  const beginGesture = (
    event: PointerEvent, startNow: number, pType: string, isOrphanMove: boolean
  ): void => {
    refreshCachedRect();
    activePointerId = event.pointerId;
    activePointerType = pType;
    if (pType === "pen") notePenPointerDown(surfaceOwner, startNow, finishActiveGesture);
    trySetPointerCapture(canvas, event.pointerId);

    const x = toSlideX(event.clientX), y = toSlideY(event.clientY);
    strokeStartNow = lastMoveNow = startNow;
    strokeStartEventTs = Number.isFinite(event.timeStamp) && event.timeStamp > 0 ? event.timeStamp : 0;
    lastSampleDt = 0;
    lastMoveX = x;
    lastMoveY = y;
    latestInputTs = resolveTs(event.timeStamp, startNow);

    const singleObj = canPickUp ? getSingleSelectedObject() : null;
    const hitHandle = singleObj ? hitTestObjectHandle(singleObj, x, y, cssPixelsPerUnit) : null;

    if (hitHandle && singleObj) {
      activeMode = hitHandle === "rotate" ? "rotate" : "resize";
      beginObjectTransform(singleObj, hitHandle, x, y);
      if (drawMode === "direct") renderTransformFrame();
      else scheduleFrame();
    } else if (tool === "select") {
      selectShiftKey = Boolean(event.shiftKey);
      selectDownClientX = event.clientX;
      selectDownClientY = event.clientY;
      selectDownSlideX = x;
      selectDownSlideY = y;
      if (isInsideSelection(x, y, singleObj)) {
        activeMode = "select-maybe-drag";
      } else {
        activeMode = "lasso";
        lassoPoints = [x, y];
        lassoMoved = lassoNeedsRedraw = false;
        if (!selectShiftKey && canPickUp) pickupHoldDetector.start(event.clientX, event.clientY, startNow);
      }
    } else if (tool === "eraser") {
      if (selectedIds.length > 0) applySelectionInternal([], true);
      activeMode = "erase";
      resetEraseState();
      prevEraserBounds = null;
      eraseSampleCount = 1;
      eraseSamples = growFloat64(eraseSamples, 2);
      eraseSamples[0] = x;
      eraseSamples[1] = y;
    } else {
      const blocked = getActiveLayerBlockReason();
      if (blocked) {
        activePointerId = activePointerType = null;
        if (pType === "pen") notePenPointerUp(surfaceOwner, startNow);
        onBlockedDraw?.(blocked);
        return;
      }
      if (tool === "text") {
        if (selectedIds.length > 0) applySelectionInternal([], true);
        startTextPlace(x, y);
      } else {
        preDownSelectedIds = selectedIds.length > 0 ? selectedIds.slice() : [];
        if (selectedIds.length > 0) applySelectionInternal([], true);
        activeMode = "draw";
        activeStrokeTool = tool;
        activeStrokeColor = style.color;
        activeStrokeWidth = style.width;
        activeStrokeOpacity = round2(resolveStyleOpacity(tool, style.opacity));
        activeStrokePressure = pType === "pen" && (tool === "pen" || tool === "pencil");
        resetDrawBuffers();
        snappedInitial = snappedCurrent = snapCueBounds = null;
        snapCueStartMs = -1;
        drawDownClientX = event.clientX;
        drawDownClientY = event.clientY;
        drawDownSlideX = x;
        drawDownSlideY = y;
        drawMovedPastPickup = false;
        observer?.onRawStrokeStart?.(
          activeStrokeTool, activeStrokeColor, activeStrokeWidth, activeStrokePressure, pType, drawMode
        );
        captureDrawSample(event, pType === "pen", startNow, 0);
        if (canPickUp) pickupHoldDetector.start(event.clientX, event.clientY, startNow);
        wetNeedsRedraw = true;
      }
    }

    if (isOrphanMove) {
      recordOrphanMove();
      observer?.onRecoveredOrphanMove?.();
    }
    observer?.onStrokeActiveChange(true);
    onActiveChange(true);
  };

  const dispatchGestureStartFrame = (): void => {
    if (activeMode === "draw" && drawMode === "direct") renderWetFrame("direct");
    else if (activeMode === "draw" || activeMode === "erase") scheduleFrame();
  };

  const onPointerDown = (event: PointerEvent): void => {
    const startNow = performance.now(), pType = event.pointerType;
    if ((pType !== "pen" && pType !== "mouse") || (pType === "mouse" && event.button !== 0)) return;
    if (pType === "mouse" && startNow - lastTouchHandledAt < 400) return;
    if (pType === "pen" && event.button !== 0 && event.buttons === 0) return;

    if (pType === "pen") {
      cancelTouchOrHold();
      observer?.onPenPointerDown(startNow);
    }
    if (activeMode !== null) {
      if (pType === "pen") {
        recordLostUp();
        observer?.onRecoveredStalePointerDown?.();
        finishActiveGesture();
      } else if (activePointerType === "mouse") {
        finishActiveGesture();
      } else {
        return;
      }
    }

    event.preventDefault();
    beginGesture(event, startNow, pType, false);
    dispatchGestureStartFrame();
    observer?.onPointerHandler(
      performance.now() - startNow, 1, false, latestInputTs, startNow, 0, 0,
      typeof event.getCoalescedEvents === "function", typeof event.getPredictedEvents === "function"
    );
  };

  const onPointerMove = (event: PointerEvent): void => {
    const startNow = performance.now(), pType = event.pointerType;
    const hasCoalesced = typeof event.getCoalescedEvents === "function";
    const hasPredicted = typeof event.getPredictedEvents === "function";

    if (activeMode === null || event.pointerId !== activePointerId) {
      if (pType === "pen" && (event.buttons & 1) !== 0 && event.pressure > 0) {
        cancelTouchOrHold();
        if (activeMode !== null) finishActiveGesture();
        const coalesced = hasCoalesced ? event.getCoalescedEvents() : null;
        const count = coalesced && coalesced.length > 0 ? coalesced.length : 1;
        beginGesture(coalesced && coalesced.length > 0 ? coalesced[0]! : event, startNow, "pen", true);
        if (coalesced && coalesced.length > 1 && activeMode === "draw") {
          for (let i = 1; i < coalesced.length; i++) captureDrawSample(coalesced[i]!, true, startNow, i);
        }
        dispatchGestureStartFrame();
        observer?.onPointerHandler(
          performance.now() - startNow, count, true, latestInputTs, startNow,
          coalesced ? coalesced.length : 0, 0, hasCoalesced, hasPredicted
        );
      }
      return;
    }

    const isPen = activePointerType === "pen";
    if (!isPen && (event.buttons & 1) === 0) {
      finishActiveGesture();
      return;
    }
    if (isPen && event.buttons === 0 && event.pressure <= 0) {
      recordLostUp();
      finishActiveGesture();
      return;
    }
    if (isPen) notePencilActivity(startNow);
    if (scrollDirty) refreshCachedRect();

    if (activeMode === "drag") {
      updateDragPosition(event.clientX, event.clientY);
      drawOrScheduleDrag();
      return;
    }
    if (activeMode === "resize" || activeMode === "rotate") {
      updateTransformPosition(event.clientX, event.clientY, Boolean(event.shiftKey), true);
      return;
    }
    if (activeMode === "text-place") {
      updateTextPlacePosition(event.clientX, event.clientY);
      return;
    }
    if (activeMode === "select-maybe-drag") {
      if (Math.hypot(event.clientX - selectDownClientX, event.clientY - selectDownClientY) > 4) {
        activeMode = "drag";
        dragStartSlideX = selectDownSlideX;
        dragStartSlideY = selectDownSlideY;
        beginDragSnapshots(selectedIds);
        updateDragPosition(event.clientX, event.clientY);
        drawOrScheduleDrag();
      }
      return;
    }
    if (activeMode === "lasso") {
      const curX = toSlideX(event.clientX), curY = toSlideY(event.clientY);
      if (!lassoMoved) {
        const dist = Math.hypot(event.clientX - selectDownClientX, event.clientY - selectDownClientY);
        if (dist > LASSO_MIN_MOVE_PX) {
          lassoMoved = true;
          pickupHoldDetector.cancel();
          beginLassoSnapshot();
        } else {
          pickupHoldDetector.move(event.clientX, event.clientY, startNow);
          return;
        }
      }
      if (Number.isFinite(curX) && Number.isFinite(curY)) {
        const lastIdx = lassoPoints.length - 2;
        const step =
          lastIdx < 0
            ? Infinity
            : Math.hypot(curX - lassoPoints[lastIdx]!, curY - lassoPoints[lastIdx + 1]!);
        if (step >= 1.5) {
          lassoPoints.push(curX, curY);
          lassoNeedsRedraw = true;
          scheduleFrame();
        }
      }
      return;
    }

    const coalesced = hasCoalesced ? event.getCoalescedEvents() : null;
    const coalescedLen = coalesced ? coalesced.length : 0;
    const count = coalescedLen > 0 ? coalescedLen : 1;
    latestInputTs = resolveTs(event.timeStamp, startNow);
    let observedPredicted = 0;

    if (activeMode === "draw") {
      if (snappedInitial !== null) {
        const curX = toSlideX(event.clientX), curY = toSlideY(event.clientY);
        if (Number.isFinite(curX) && Number.isFinite(curY)) {
          snappedCurrent = adjustSnappedShape(
            snappedInitial, snapRefX, snapRefY, curX, curY, cssPixelsPerUnit
          );
          applySnappedShapePoints(snappedCurrent);
          if (drawMode === "direct") renderWetFrame("direct");
          else scheduleFrame();
        }
      } else {
        for (let i = 0; i < count; i++) {
          captureDrawSample(coalescedLen > 0 ? coalesced![i]! : event, isPen, startNow, i);
        }
        if (!drawMovedPastPickup) {
          if (Math.hypot(event.clientX - drawDownClientX, event.clientY - drawDownClientY) > HOLD_RADIUS_PX) {
            drawMovedPastPickup = true;
            pickupHoldDetector.cancel();
            holdDetector.start(event.clientX, event.clientY, startNow);
          } else {
            pickupHoldDetector.move(event.clientX, event.clientY, startNow);
          }
        } else {
          holdDetector.move(event.clientX, event.clientY, startNow);
        }
        if (rawPointCount > 0) {
          const curX = rawPoints[(rawPointCount - 1) * POINT_STRIDE]!;
          const curY = rawPoints[(rawPointCount - 1) * POINT_STRIDE + 1]!;
          const gapMs = startNow - lastMoveNow;
          const moved = Math.hypot(curX - lastMoveX, curY - lastMoveY);
          if (gapMs > GAP_THRESHOLD_MS && moved > GAP_MIN_MOVE_DIST) {
            recordStrokeGap();
            observer?.onStrokeGap(gapMs);
          }
          lastMoveNow = startNow;
          lastMoveX = curX;
          lastMoveY = curY;
        }

        predictedPointCount = 0;
        if (hasPredicted && rawPointCount > 0) {
          const predicted = event.getPredictedEvents();
          if (predicted && predicted.length > 0) {
            observedPredicted = predicted.length;
            const ax = rawPoints[(rawPointCount - 1) * POINT_STRIDE]!;
            const ay = rawPoints[(rawPointCount - 1) * POINT_STRIDE + 1]!;
            for (let i = 0; i < Math.min(MAX_PREDICTED_POINTS, predicted.length); i++) {
              const pe = predicted[i]!;
              const px = cachedOriginX + (pe.clientX - cachedLeft) * cachedInvW;
              const py = cachedOriginY + (pe.clientY - cachedTop) * cachedInvH;
              const bad = !Number.isFinite(px) || !Number.isFinite(py);
              if (bad || Math.hypot(px - ax, py - ay) > MAX_PREDICTION_DIST) break;
              const pb = predictedPointCount * POINT_STRIDE;
              predictedPoints[pb] = px;
              predictedPoints[pb + 1] = py;
              predictedPoints[pb + 2] = isPen && pe.pressure > 0 ? pe.pressure : 0.5;
              predictedPoints[pb + 3] = lastSampleDt + (i + 1) * 4;
              predictedPointCount++;
            }
          }
        }
        wetNeedsRedraw = true;
        if (drawMode === "direct") renderWetFrame("direct");
        else scheduleFrame();
      }
    } else if (activeMode === "erase") {
      eraseSamples = growFloat64(eraseSamples, (eraseSampleCount + count) * 2);
      for (let i = 0; i < count; i++) {
        const s = coalescedLen > 0 ? coalesced![i]! : event;
        eraseSamples[eraseSampleCount * 2] = cachedOriginX + (s.clientX - cachedLeft) * cachedInvW;
        eraseSamples[eraseSampleCount * 2 + 1] = cachedOriginY + (s.clientY - cachedTop) * cachedInvH;
        eraseSampleCount++;
      }
      scheduleFrame();
    }

    observer?.onPointerHandler(
      performance.now() - startNow, count, true, latestInputTs, startNow,
      coalescedLen, observedPredicted, hasCoalesced, hasPredicted
    );
  };

  const onPointerEnd = (event: PointerEvent): void => {
    if (activeMode === null || event.pointerId !== activePointerId) return;
    tryReleasePointerCapture(canvas, event.pointerId);
    finishActiveGesture();
  };

  const onAnyScroll = (event: Event): void => {
    if (activeMode !== null && isScrollTargetRelevant(event.target, canvas)) scrollDirty = true;
  };

  const canvasListeners: readonly [string, EventListener, AddEventListenerOptions?][] = [
    [
      "touchstart",
      ((e: TouchEvent) => {
        const now = performance.now(), res = handleSharedTouchStart(e, now);
        if (res.hasStylus) {
          observer?.onStylusTouchStart(now);
          cancelTouchOrHold();
        }
        if (res.blocked) {
          cancelTouchOrHold();
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (e.touches.length >= 2) {
          cancelTouchOrHold();
          return;
        }
        if (e.touches.length !== 1 || activeMode !== null) return;

        const t = e.touches[0]!;
        fingerTouchId = t.identifier;
        fingerDownClientX = t.clientX;
        fingerDownClientY = t.clientY;
        fingerDownTime = now;
        fingerMoved = false;

        const singleObj = canPickUp ? getSingleSelectedObject() : null;
        if (singleObj) {
          refreshCachedRect();
          const sx = toSlideX(t.clientX), sy = toSlideY(t.clientY);
          const handle = hitTestObjectHandle(singleObj, sx, sy, cssPixelsPerUnit);
          if (handle) {
            e.preventDefault();
            lastTouchHandledAt = now;
            activeMode = handle === "rotate" ? "rotate" : "resize";
            registerFingerPickup(surfaceOwner, () => endTouchGesture(false));
            beginObjectTransform(singleObj, handle, sx, sy);
            onActiveChange(true);
            scheduleFrame();
            return;
          }
        }
        if (tool === "text") {
          const blocked = getActiveLayerBlockReason();
          if (blocked) {
            fingerTouchId = null;
            onBlockedDraw?.(blocked);
            return;
          }
          refreshCachedRect();
          e.preventDefault();
          lastTouchHandledAt = now;
          startTextPlace(toSlideX(t.clientX), toSlideY(t.clientY));
          onActiveChange(true);
          return;
        }
        if (canPickUp) {
          registerFingerHold(surfaceOwner, cancelTouchOrHold);
          fingerHoldDetector.start(t.clientX, t.clientY, now);
        }
      }) as EventListener,
      { capture: true, passive: false },
    ],
    [
      "touchmove",
      ((e: TouchEvent) => {
        const now = performance.now();
        if (handleSharedTouchMove(e, now)) {
          cancelTouchOrHold();
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (e.touches.length >= 2) {
          cancelTouchOrHold();
          return;
        }
        if (fingerTouchId === null) return;
        const t = findTouchById(e.touches, fingerTouchId);
        if (isTouchOwnedMode()) {
          if (!t) {
            if (activeMode === "finger-drag") endTouchGesture(true);
            return;
          }
          e.preventDefault();
          if (scrollDirty) refreshCachedRect();
          if (activeMode === "finger-drag") {
            updateDragPosition(t.clientX, t.clientY);
            drawOrScheduleDrag();
          } else if (activeMode === "text-place") {
            updateTextPlacePosition(t.clientX, t.clientY);
          } else {
            updateTransformPosition(t.clientX, t.clientY, false, false);
          }
          return;
        }
        if (fingerHoldDetector.isActive()) {
          if (!t) {
            cancelFingerHoldOnly();
          } else if (
            Math.hypot(t.clientX - fingerDownClientX, t.clientY - fingerDownClientY) >
            FINGER_HOLD_RADIUS_PX
          ) {
            fingerMoved = true;
            cancelFingerHoldOnly();
          } else {
            fingerHoldDetector.move(t.clientX, t.clientY, now);
          }
        }
      }) as EventListener,
      { capture: true, passive: false },
    ],
    [
      "touchend",
      ((e: TouchEvent) => {
        const now = performance.now();
        handleSharedTouchEnd(e, now);
        if (fingerTouchId === null) return;
        const ended = findTouchById(e.changedTouches, fingerTouchId);
        if (!ended) return;
        if (isTouchOwnedMode()) {
          endTouchGesture(true, now);
          return;
        }
        const wasQuickTap = !fingerMoved && now - fingerDownTime < 400 && tool === "select";
        cancelFingerHoldOnly();
        if (wasQuickTap && !isPencilBusy(now)) {
          lastTouchHandledAt = now;
          handleTapSelect(ended.clientX, ended.clientY, false);
        }
      }) as EventListener,
      { capture: true, passive: true },
    ],
    [
      "touchcancel",
      ((e: TouchEvent) => {
        handleSharedTouchEnd(e, performance.now());
        cancelTouchOrHold();
      }) as EventListener,
      { capture: true, passive: true },
    ],
    ["pointerdown", onPointerDown as EventListener],
    ["pointermove", onPointerMove as EventListener],
    ["pointerup", onPointerEnd as EventListener],
    ["pointercancel", onPointerEnd as EventListener],
    [
      "lostpointercapture",
      ((e: PointerEvent) => {
        if (activeMode !== null && e.pointerId === activePointerId) finishActiveGesture();
      }) as EventListener,
    ],
    ["selectstart", (e: Event) => e.preventDefault()],
  ];

  for (const [type, fn, opts] of canvasListeners) canvas.addEventListener(type, fn, opts);
  win.addEventListener?.("scroll", onAnyScroll, { capture: true, passive: true });

  const initRect = host.getBoundingClientRect();
  cssPixelsPerUnit = initRect.width > 1 && size.width > 0 ? initRect.width / size.width : 1;
  dpr = win.devicePixelRatio || 1;
  applyLayout(true);

  const teardownInteractions = (): void => {
    holdDetector.cancel();
    pickupHoldDetector.cancel();
    cancelTouchOrHold();
    if (activeMode !== null) finishActiveGesture();
    releaseScratchCanvases();
    if (selectedIds.length > 0) {
      clearSelectionState();
      emitSelectionChange();
    }
  };

  return {
    setTool(nextTool: ActiveTool, nextStyle: ToolStyle): void {
      const changed = tool !== nextTool;
      tool = nextTool;
      style = { color: nextStyle.color, width: nextStyle.width, opacity: nextStyle.opacity };
      if (changed && nextTool !== "select" && selectedIds.length > 0) applySelectionInternal([], true);
    },
    setDrawMode(mode: InkDrawMode): void {
      drawMode = mode;
    },
    setSelection(ids: string[]): void {
      if (!destroyed) applySelectionInternal(ids, true);
    },
    setStrokes(strokes: Stroke[]): void {
      if (destroyed) return;
      const incoming =
        activeMode === "erase" && erasedIdSet.size > 0
          ? strokes.filter((s) => !erasedIdSet.has(s.id))
          : strokes;
      const prev = dryStrokes;
      if (sameRefs(incoming, prev)) return;

      const { removed, added, tooMany } = diffSortedStrokes(prev, incoming);
      dryStrokes = incoming.slice();
      if (!tooMany && removed.length === 0 && added.length === 0) return;

      if (
        tooMany || fullDirty || !isVisible() ||
        pendingDirtyRegions.length + removed.length + added.length > INCREMENTAL_SYNC_LIMIT
      ) {
        spatialIndex.rebuild(dryStrokes);
        resyncFull(true);
        return;
      }
      syncGpuLayer();
      for (const s of removed) {
        const b = spatialIndex.remove(s.id);
        if (b) pendingDirtyRegions.push(b);
      }
      for (const s of added) {
        if (isDrawableInkTool(s.tool)) pendingDirtyRegions.push(spatialIndex.insert(s));
      }
      pruneSelection(false);
      scheduleFrame();
    },
    setObjects(objects: SlideObject[]): void {
      if (destroyed || released) return;
      const incoming = objects.slice().sort((a, b) => compareIds(a.id, b.id));
      if (sameRefs(incoming, dryObjects)) return;
      dryObjects = incoming;
      resyncFull(true);
    },
    setLayers(layers: readonly DeckLayer[], nextActiveLayerId?: string): void {
      if (destroyed) return;
      deckLayers = layers.slice();
      if (nextActiveLayerId !== undefined) activeLayerId = nextActiveLayerId;
      if (!released) resyncFull(true);
    },
    setEditingObjectId(id: string | null): void {
      if (destroyed || editingObjectId === id) return;
      editingObjectId = id;
      if (!released) resyncFull(false);
    },
    setScale(nextCssPixelsPerUnit: number, devicePixelRatio: number): void {
      if (destroyed) return;
      cssPixelsPerUnit = Math.max(0.05, nextCssPixelsPerUnit);
      dpr = Math.max(1, finiteOr(devicePixelRatio, 1));
      released = false;
      applyLayout(true);
    },
    setViewport(visible: SlideRect | null): void {
      if (destroyed) return;
      if (activeMode !== null) {
        pendingViewport = visible ? { ...visible } : null;
        return;
      }
      visibleViewport = visible ? { ...visible } : null;
      if (!released) applyLayout(false);
    },
    getCanvasPixelInfo() {
      const glSize = sharedGpuRenderer.getCanvasSize();
      return {
        width: canvas.width, height: canvas.height,
        sharedGlWidth: glSize.width, sharedGlHeight: glSize.height,
        coverRect: { ...coverRect },
      };
    },
    release(): void {
      if (destroyed) return;
      teardownInteractions();
      released = true;
      zeroCanvas();
      sharedGpuRenderer.releaseLayer(gpuLayer, false);
      fullDirty = true;
    },
    destroy(): void {
      if (destroyed) return;
      teardownInteractions();
      destroyed = true;
      released = true;
      zeroCanvas();
      for (const [type, fn, opts] of canvasListeners) {
        canvas.removeEventListener(type, fn, opts?.capture ? { capture: true } : undefined);
      }
      win.removeEventListener?.("scroll", onAnyScroll, { capture: true });
      unsubscribeImages?.();
      sharedGpuRenderer.releaseLayer(gpuLayer, true);
      canvas.remove();
      errorBanner?.remove();
      errorBanner = null;
      spatialIndex.clear();
    },
  };
}
