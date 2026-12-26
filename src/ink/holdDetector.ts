export interface HoldDetectorOptions {
  holdMs?: number;
  moveRadiusPx?: number;
  now?: () => number;
  onHold: (x: number, y: number) => void;
}

export class HoldDetector {
  private readonly holdMs: number;
  private readonly radiusSq: number;
  private readonly now: () => number;
  private readonly onHold: (x: number, y: number) => void;
  private timer: number | null = null;
  private active = false;
  private fired = false;
  private anchorX = 0;
  private anchorY = 0;
  private anchorTime = 0;
  private curX = 0;
  private curY = 0;

  constructor(options: HoldDetectorOptions) {
    this.holdMs = Math.max(50, options.holdMs ?? 500);
    const r = Math.max(0.5, options.moveRadiusPx ?? 6);
    this.radiusSq = r * r;
    this.now = options.now ?? (() => performance.now());
    this.onHold = options.onHold;
  }

  start(x: number, y: number, nowMs?: number): void {
    this.cancel();
    this.active = true;
    this.fired = false;
    this.anchorX = this.curX = x;
    this.anchorY = this.curY = y;
    this.anchorTime = nowMs ?? this.now();
    this.schedule(this.holdMs);
  }

  move(x: number, y: number, nowMs?: number): void {
    if (!this.active || this.fired) return;
    this.curX = x;
    this.curY = y;
    const dx = x - this.anchorX, dy = y - this.anchorY;
    if (dx * dx + dy * dy > this.radiusSq) {
      this.anchorX = x;
      this.anchorY = y;
      this.anchorTime = nowMs ?? this.now();
    }
  }

  cancel(): void {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    this.active = false;
    this.fired = false;
  }

  isActive(): boolean {
    return this.active;
  }

  hasFired(): boolean {
    return this.fired;
  }

  private schedule(delayMs: number): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.onTimer(), Math.max(16, Math.ceil(delayMs)));
  }

  private onTimer(): void {
    this.timer = null;
    if (!this.active || this.fired) return;
    const elapsed = this.now() - this.anchorTime;
    if (elapsed >= this.holdMs - 8) {
      const dx = this.curX - this.anchorX, dy = this.curY - this.anchorY;
      if (dx * dx + dy * dy <= this.radiusSq) {
        this.fired = true;
        this.onHold(this.curX, this.curY);
        return;
      }
      this.anchorX = this.curX;
      this.anchorY = this.curY;
      this.anchorTime = this.now();
      this.schedule(this.holdMs);
      return;
    }
    this.schedule(this.holdMs - elapsed);
  }
}
