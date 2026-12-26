interface WakeLockSentinelLike {
  released?: boolean;
  release(): Promise<void>;
}

interface NavigatorWithWakeLock {
  wakeLock?: { request(type: "screen"): Promise<WakeLockSentinelLike> };
}

export class WakeLockManager {
  private readonly doc: Document | undefined;
  private attachedDoc: Document | undefined;
  private sentinel: WakeLockSentinelLike | null = null;
  private active = false;
  private readonly onVisibilityChange = (): void => {
    if (this.active && this.attachedDoc?.visibilityState === "visible") {
      void this.request();
    }
  };

  constructor(doc?: Document) {
    this.doc = doc;
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    const targetDoc = this.doc ?? (typeof activeDocument !== "undefined" ? activeDocument : undefined);
    this.attachedDoc = targetDoc;
    targetDoc?.addEventListener("visibilitychange", this.onVisibilityChange);
    void this.request();
  }

  async stop(): Promise<void> {
    this.active = false;
    this.attachedDoc?.removeEventListener("visibilitychange", this.onVisibilityChange);
    this.attachedDoc = undefined;
    const current = this.sentinel;
    this.sentinel = null;
    if (current && !current.released) await current.release().catch(() => undefined);
  }

  private async request(): Promise<void> {
    if (!this.active || typeof navigator === "undefined") return;
    const wakeLock = (navigator as unknown as NavigatorWithWakeLock).wakeLock;
    if (typeof wakeLock?.request !== "function" || (this.sentinel && !this.sentinel.released)) return;
    try {
      const lock = await wakeLock.request("screen");
      if (!this.active) {
        await lock.release().catch(() => undefined);
        return;
      }
      this.sentinel = lock;
    } catch {
      void 0;
    }
  }
}
