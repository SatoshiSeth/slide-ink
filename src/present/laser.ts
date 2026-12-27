import { clamp, isFiniteNumber } from "../util/numbers";
import type { LaserPoint } from "./state";
import { createElIn } from "../util/createElIn";

export const LASER_TRAIL_TTL_MS = 450;
const LASER_MAX_POINTS = 64;
const LASER_MIN_DIST_SQ = 0.00001;

export interface RenderedLaserPoint {
  x: number;
  y: number;
  alpha: number;
}

const laserAlpha = (nowMs: number, t: number, ttlMs: number): number =>
  1 - Math.min(1, Math.max(0, nowMs - t) / ttlMs);

export function syncCanvasPixelSize(
  canvas: HTMLCanvasElement,
  refEl: HTMLElement,
  win: Window = window,
): DOMRect {
  const rect = refEl.getBoundingClientRect();
  const dpr = clamp(win.devicePixelRatio || 1, 1, 2);
  const pixelW = Math.max(1, Math.round(rect.width * dpr));
  const pixelH = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== pixelW || canvas.height !== pixelH) {
    canvas.width = pixelW;
    canvas.height = pixelH;
  }
  return rect;
}

export class LaserTrail {
  readonly ttlMs: number;
  private readonly points: LaserPoint[] = [];

  constructor(ttlMs = LASER_TRAIL_TTL_MS) {
    this.ttlMs = Math.max(50, ttlMs);
  }

  add(x: number, y: number, nowMs: number): void {
    this.prune(nowMs);
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) return;
    const clampedX = clamp(x, 0, 1);
    const clampedY = clamp(y, 0, 1);
    const last = this.points.at(-1);
    if (last) {
      const dx = clampedX - last.x;
      const dy = clampedY - last.y;
      if (dx * dx + dy * dy < LASER_MIN_DIST_SQ && nowMs - last.t < 24) {
        last.t = nowMs;
        return;
      }
    }
    this.points.push({ x: clampedX, y: clampedY, t: nowMs });
    if (this.points.length > LASER_MAX_POINTS) {
      this.points.splice(0, this.points.length - LASER_MAX_POINTS);
    }
  }

  prune(nowMs: number): boolean {
    const cutoff = nowMs - this.ttlMs;
    let firstValid = 0;
    while (firstValid < this.points.length && this.points[firstValid]!.t < cutoff) firstValid++;
    if (firstValid > 0) this.points.splice(0, firstValid);
    return this.points.length > 0;
  }

  getRenderedPoints(nowMs: number): RenderedLaserPoint[] {
    this.prune(nowMs);
    const out: RenderedLaserPoint[] = [];
    for (const pt of this.points) {
      const alpha = laserAlpha(nowMs, pt.t, this.ttlMs);
      if (alpha > 0) out.push({ x: pt.x, y: pt.y, alpha });
    }
    return out;
  }

  peekPoints(nowMs: number): readonly LaserPoint[] {
    this.prune(nowMs);
    return this.points;
  }

  getSnapshot(nowMs: number): LaserPoint[] {
    this.prune(nowMs);
    return this.points.map((pt) => ({ x: pt.x, y: pt.y, t: pt.t }));
  }

  hasPoints(nowMs: number): boolean {
    return this.prune(nowMs);
  }

  clear(): void {
    this.points.length = 0;
  }
}

export function drawLaserTrail(
  ctx: CanvasRenderingContext2D,
  points: readonly LaserPoint[],
  pixelWidth: number,
  pixelHeight: number,
  nowMs: number,
  ttlMs = LASER_TRAIL_TTL_MS,
): boolean {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, pixelWidth, pixelHeight);
  if (points.length === 0 || pixelWidth <= 0 || pixelHeight <= 0) return false;

  const baseUnit = Math.max(6, Math.min(pixelWidth, pixelHeight) * 0.011);
  let alive = false;

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    const ratio = laserAlpha(nowMs, curr.t, ttlMs);
    if (ratio <= 0.01) continue;
    alive = true;
    ctx.strokeStyle = `rgba(239, 68, 68, ${(ratio * 0.65).toFixed(3)})`;
    ctx.lineWidth = Math.max(1.5, baseUnit * 0.85 * ratio);
    ctx.beginPath();
    ctx.moveTo(prev.x * pixelWidth, prev.y * pixelHeight);
    ctx.lineTo(curr.x * pixelWidth, curr.y * pixelHeight);
    ctx.stroke();
  }

  const last = points[points.length - 1]!;
  const lastRatio = laserAlpha(nowMs, last.t, ttlMs);
  if (lastRatio > 0.01) {
    alive = true;
    const headX = last.x * pixelWidth;
    const headY = last.y * pixelHeight;
    const outerR = baseUnit * 1.9;
    const grad = ctx.createRadialGradient(headX, headY, 0, headX, headY, outerR);
    grad.addColorStop(0, `rgba(255, 240, 240, ${(lastRatio * 0.98).toFixed(3)})`);
    grad.addColorStop(0.28, `rgba(239, 68, 68, ${(lastRatio * 0.95).toFixed(3)})`);
    grad.addColorStop(0.6, `rgba(239, 68, 68, ${(lastRatio * 0.35).toFixed(3)})`);
    grad.addColorStop(1, "rgba(239, 68, 68, 0)");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(headX, headY, outerR, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.restore();
  return alive;
}

export interface LaserOverlayOptions {
  host: HTMLElement;
  onTrailChange?: (points: LaserPoint[]) => void;
}

export class LaserOverlay {
  readonly canvas: HTMLCanvasElement;
  private readonly ownerWin: Window;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly trail = new LaserTrail();
  private readonly onTrailChange?: (points: LaserPoint[]) => void;
  private readonly detachListeners: () => void;
  private readonly renderBound: () => void;
  private active = false;
  private pointerActiveId: number | null = null;
  private rafId: number | null = null;
  private cachedLeft = 0;
  private cachedTop = 0;
  private cachedInvW = 1;
  private cachedInvH = 1;

  constructor(options: LaserOverlayOptions) {
    this.onTrailChange = options.onTrailChange;
    this.ownerWin = options.host.ownerDocument.defaultView ?? window;
    this.canvas = createElIn(options.host.ownerDocument, "canvas");
    this.canvas.className = "slide-ink-present-laser-canvas";
    this.canvas.dataset.role = "laser-overlay";
    options.host.appendChild(this.canvas);
    this.ctx = this.canvas.getContext("2d");
    this.renderBound = () => {
      this.rafId = null;
      this.renderFrame();
    };

    const onPointerEnter = (): void => {
      if (this.active) this.cacheBoundsFromRect(this.canvas.getBoundingClientRect());
    };
    const onPointerDown = (event: PointerEvent): void => {
      if (!this.active) return;
      event.preventDefault();
      event.stopPropagation();
      this.cacheBoundsFromRect(this.canvas.getBoundingClientRect());
      this.pointerActiveId = event.pointerId;
      try {
        this.canvas.setPointerCapture(event.pointerId);
      } catch {
        void 0;
      }
      this.pushEventPoint(event);
    };
    const onPointerMove = (event: PointerEvent): void => {
      if (!this.active) return;
      if (event.pointerType === "touch" && this.pointerActiveId !== event.pointerId) return;
      const isPenHover =
        event.pointerType === "pen" &&
        event.buttons === 0 &&
        event.pressure <= 0 &&
        this.pointerActiveId !== event.pointerId;
      if (!isPenHover) event.stopPropagation();
      this.pushEventPoint(event);
    };
    const onPointerUp = (event: PointerEvent): void => {
      if (this.pointerActiveId !== event.pointerId) return;
      this.pointerActiveId = null;
      try {
        if (this.canvas.hasPointerCapture(event.pointerId)) {
          this.canvas.releasePointerCapture(event.pointerId);
        }
      } catch {
        void 0;
      }
    };

    const bindings: Array<[string, EventListener, AddEventListenerOptions?]> = [
      ["pointerenter", onPointerEnter, { passive: true }],
      ["pointerdown", onPointerDown as EventListener],
      ["pointermove", onPointerMove as EventListener],
      ["pointerup", onPointerUp as EventListener],
      ["pointercancel", onPointerUp as EventListener],
    ];
    for (const [type, fn, opts] of bindings) this.canvas.addEventListener(type, fn, opts);
    this.detachListeners = () => {
      for (const [type, fn] of bindings) this.canvas.removeEventListener(type, fn);
    };
  }

  setActive(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    this.canvas.classList.toggle("is-active", active);
    if (active) {
      this.syncCanvasSize();
    } else {
      this.pointerActiveId = null;
      this.clear();
    }
  }

  syncCanvasSize(): void {
    this.cacheBoundsFromRect(syncCanvasPixelSize(this.canvas, this.canvas, this.ownerWin));
  }

  clear(): void {
    this.trail.clear();
    if (this.rafId !== null) {
      this.ownerWin.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.ctx && this.canvas.width > 0 && this.canvas.height > 0) {
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
    this.onTrailChange?.([]);
  }

  destroy(): void {
    this.clear();
    this.detachListeners();
    this.canvas.width = 0;
    this.canvas.height = 0;
    this.canvas.remove();
  }

  private cacheBoundsFromRect(rect: DOMRect): void {
    this.cachedLeft = rect.left;
    this.cachedTop = rect.top;
    this.cachedInvW = rect.width > 1e-6 ? 1 / rect.width : 1;
    this.cachedInvH = rect.height > 1e-6 ? 1 / rect.height : 1;
  }

  private pushEventPoint(event: PointerEvent): void {
    const now = performance.now();
    this.trail.add(
      (event.clientX - this.cachedLeft) * this.cachedInvW,
      (event.clientY - this.cachedTop) * this.cachedInvH,
      now,
    );
    this.onTrailChange?.(this.trail.getSnapshot(now));
    if (this.rafId === null) this.rafId = this.ownerWin.requestAnimationFrame(this.renderBound);
  }

  private renderFrame(): void {
    if (!this.ctx) return;
    const now = performance.now();
    const alive = drawLaserTrail(
      this.ctx,
      this.trail.peekPoints(now),
      this.canvas.width,
      this.canvas.height,
      now,
      this.trail.ttlMs,
    );
    if (alive) this.rafId = this.ownerWin.requestAnimationFrame(this.renderBound);
    else this.onTrailChange?.([]);
  }
}
