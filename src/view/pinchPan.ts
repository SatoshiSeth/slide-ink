import { clamp } from "../util/numbers";

export interface PinchPanTarget {
  scroller: HTMLElement;
  content: HTMLElement;
  getZoom(): number;
  clampZoom(zoom: number): number;
  commitZoom(zoom: number, from: ClientPoint, to: ClientPoint): void;
}

export interface ClientPoint {
  x: number;
  y: number;
}

const ZOOM_START_PX = 12;
const VELOCITY_WINDOW_MS = 80;
const MIN_GLIDE_SPEED = 0.08;
const GLIDE_DECAY_MS = 325;

export class PinchPanGesture {
  private startDistance = 0;
  private startScroll: ClientPoint = { x: 0, y: 0 };
  private startPoint: ClientPoint = { x: 0, y: 0 };
  private point: ClientPoint = { x: 0, y: 0 };
  private zoom: number | null = null;
  private samples: { t: number; x: number; y: number }[] = [];
  private tracking = false;
  private glideFrame: number | null = null;

  constructor(private readonly target: PinchPanTarget) {}

  get active(): boolean {
    return this.tracking;
  }

  start(touches: TouchList): void {
    this.stopGlide();
    const { point, distance } = this.read(touches);
    const { scroller } = this.target;
    this.tracking = true;
    this.zoom = null;
    this.startDistance = distance;
    this.startPoint = point;
    this.point = point;
    this.startScroll = { x: scroller.scrollLeft, y: scroller.scrollTop };
    this.samples = [];
  }

  move(touches: TouchList, now: number): void {
    const { point, distance } = this.read(touches);
    this.point = point;
    const { scroller } = this.target;
    if (this.zoom === null) {
      scroller.scrollLeft = this.startScroll.x - (point.x - this.startPoint.x);
      scroller.scrollTop = this.startScroll.y - (point.y - this.startPoint.y);
      if (this.startDistance <= 1 || Math.abs(distance - this.startDistance) <= ZOOM_START_PX) {
        this.samples.push({ t: now, x: point.x, y: point.y });
        while (this.samples.length > 2 && now - this.samples[0]!.t > VELOCITY_WINDOW_MS) {
          this.samples.shift();
        }
        return;
      }
      this.startDistance = distance;
      this.startPoint = point;
      this.startScroll = { x: scroller.scrollLeft, y: scroller.scrollTop };
    }
    this.zoom = this.target.clampZoom(this.target.getZoom() * (distance / this.startDistance));
    this.previewZoom(this.zoom);
  }

  end(now: number): void {
    if (!this.tracking) return;
    this.tracking = false;
    if (this.zoom !== null) {
      const zoom = this.zoom;
      this.zoom = null;
      this.target.commitZoom(zoom, this.startPoint, this.point);
      return;
    }
    this.glide(now);
  }

  cancel(): void {
    this.tracking = false;
    this.zoom = null;
    this.stopGlide();
  }

  stopGlide(): void {
    if (this.glideFrame !== null) window.cancelAnimationFrame(this.glideFrame);
    this.glideFrame = null;
  }

  private read(touches: TouchList): { point: ClientPoint; distance: number } {
    const a = touches[0]!;
    const b = touches[1]!;
    return {
      point: { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 },
      distance: Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY),
    };
  }

  private previewZoom(zoom: number): void {
    const { scroller, content } = this.target;
    const rect = scroller.getBoundingClientRect();
    const ratio = zoom / Math.max(0.05, this.target.getZoom());
    const scaledWidth = content.offsetWidth * ratio;
    const scaledHeight = content.offsetHeight * ratio;
    const left = clamp(
      (this.startScroll.x + this.startPoint.x - rect.left) * ratio - (this.point.x - rect.left),
      0,
      Math.max(0, scaledWidth - scroller.clientWidth),
    );
    const top = clamp(
      (this.startScroll.y + this.startPoint.y - rect.top) * ratio - (this.point.y - rect.top),
      0,
      Math.max(0, scaledHeight - scroller.clientHeight),
    );
    const shiftX =
      scaledWidth > scroller.clientWidth
        ? scroller.scrollLeft - left
        : (scroller.clientWidth - scaledWidth) / 2 + scroller.scrollLeft;
    content.style.removeProperty("transform-origin");
    content.style.transform = `translate(${shiftX}px, ${scroller.scrollTop - top}px) scale(${ratio})`;
  }

  private glide(now: number): void {
    const first = this.samples[0];
    const last = this.samples.at(-1);
    if (!first || !last || last.t <= first.t || now - last.t > VELOCITY_WINDOW_MS) return;
    const vx = (first.x - last.x) / (last.t - first.t);
    const vy = (first.y - last.y) / (last.t - first.t);
    const { scroller } = this.target;
    let x = scroller.scrollLeft;
    let y = scroller.scrollTop;
    let previous = now;
    let speed = 1;
    const step = (time: number): void => {
      const elapsed = clamp(time - previous, 0, 34);
      previous = time;
      speed *= Math.exp(-elapsed / GLIDE_DECAY_MS);
      if (Math.hypot(vx, vy) * speed < MIN_GLIDE_SPEED) {
        this.glideFrame = null;
        return;
      }
      x += vx * speed * elapsed;
      y += vy * speed * elapsed;
      scroller.scrollLeft = x;
      scroller.scrollTop = y;
      this.glideFrame = window.requestAnimationFrame(step);
    };
    this.glideFrame = window.requestAnimationFrame(step);
  }
}
