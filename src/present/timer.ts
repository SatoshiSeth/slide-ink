export class PresentTimer {
  private accumulatedMs = 0;
  private running = false;
  private startedAtMs = 0;

  start(nowMs: number): void {
    if (this.running) return;
    this.running = true;
    this.startedAtMs = nowMs;
  }

  pause(nowMs: number): void {
    if (!this.running) return;
    this.accumulatedMs += Math.max(0, nowMs - this.startedAtMs);
    this.running = false;
  }

  resume(nowMs: number): void {
    this.start(nowMs);
  }

  toggle(nowMs: number): boolean {
    if (this.running) this.pause(nowMs);
    else this.start(nowMs);
    return this.running;
  }

  reset(nowMs: number): void {
    this.accumulatedMs = 0;
    this.startedAtMs = nowMs;
  }

  isRunning(): boolean {
    return this.running;
  }

  getElapsedMs(nowMs: number): number {
    return this.running ? this.accumulatedMs + Math.max(0, nowMs - this.startedAtMs) : this.accumulatedMs;
  }
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

export function formatTimer(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mmss = `${pad2(Math.floor((totalSec % 3600) / 60))}:${pad2(totalSec % 60)}`;
  return hours > 0 ? `${hours}:${mmss}` : mmss;
}

export function formatClock(date: Date = new Date()): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}
