import type { App, WorkspaceLeaf, WorkspaceWindow, WorkspaceWindowInitData } from "obsidian";
import type { ImageAssetProvider, SlideSize } from "../contracts";
import { el } from "../ui/dom";
import { tryExitFullscreen, tryPositionAndFullscreenWindow, type DisplayBounds } from "./displays";
import { attachPresentKeyListener, type PresentKeyAction } from "./keys";
import { LASER_TRAIL_TTL_MS, drawLaserTrail, syncCanvasPixelSize } from "./laser";
import { PresentInkStage } from "./liveInk";
import type { PdfDocumentProxy } from "./pdfRender";
import { SlideCanvasCache, fitSlideFrame } from "./slideCache";
import type { AudienceStateSnapshot, LaserPoint, PresentState } from "./state";

export interface AudienceWindowOptions {
  app: App;
  pdfDoc: PdfDocumentProxy;
  slideSizes: readonly SlideSize[];
  targetDisplay: DisplayBounds | null;
  disableNativeFullscreen?: boolean;
  imageProvider?: ImageAssetProvider;
  getKeyState: () => Pick<PresentState, "overviewOpen" | "numberBuffer">;
  onKeyAction: (action: PresentKeyAction) => void;
  onClosed: () => void;
}

function sameList<T>(a: readonly T[] | undefined, b: readonly T[]): boolean {
  if (!a || a.length !== b.length) return false;
  if (a === b) return true;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function safeCall(fn: () => void): void {
  try {
    fn();
  } catch {
    void 0;
  }
}

interface AudienceDom {
  overlay: HTMLDivElement;
  stage: HTMLDivElement;
  frame: HTMLDivElement;
  pdfSlot: HTMLDivElement;
  inkHost: HTMLDivElement;
  liveMirror: HTMLCanvasElement;
  laserCanvas: HTMLCanvasElement;
  blackMask: HTMLDivElement;
}

export class AudienceWindowView {
  private readonly cleanups: Array<() => void> = [];
  private readonly renderLaserBound: () => void;
  private leaf: WorkspaceLeaf | null = null;
  private win: Window | null = null;
  private doc: Document | null = null;
  private dom: AudienceDom | null = null;
  private inkStage: PresentInkStage | null = null;
  private slideCache: SlideCanvasCache | null = null;
  private lastSnapshot: AudienceStateSnapshot | null = null;
  private laserPoints: readonly LaserPoint[] = [];
  private laserRafId: number | null = null;
  private closed = false;

  constructor(private readonly options: AudienceWindowOptions) {
    this.renderLaserBound = () => {
      this.laserRafId = null;
      this.renderLaserFrame();
    };
  }

  async open(): Promise<{ opened: boolean; positionedFullscreen: boolean }> {
    const { app, targetDisplay } = this.options;
    if (this.closed || typeof app.workspace.openPopoutLeaf !== "function") {
      return { opened: false, positionedFullscreen: false };
    }

    const initData: WorkspaceWindowInitData = targetDisplay
      ? {
          x: Math.round(targetDisplay.x),
          y: Math.round(targetDisplay.y),
          size: { width: Math.round(targetDisplay.width), height: Math.round(targetDisplay.height) },
        }
      : { size: { width: 960, height: 600 } };

    let leaf: WorkspaceLeaf;
    try {
      leaf = app.workspace.openPopoutLeaf(initData);
    } catch {
      return { opened: false, positionedFullscreen: false };
    }

    const container = leaf.getContainer() as WorkspaceWindow | null;
    const win = container?.win ?? leaf.view?.containerEl?.win ?? null;
    const doc = container?.doc ?? win?.document ?? null;
    if (!win || !doc?.body) {
      safeCall(() => leaf.detach());
      return { opened: false, positionedFullscreen: false };
    }

    this.leaf = leaf;
    this.win = win;
    this.doc = doc;
    doc.title = "Slide Ink Audience";
    doc.body.classList.add("slide-ink-audience-window", "slide-ink-presenting");

    const pdfSlot = el("div", { doc, class: "slide-ink-present-pdf-slot" });
    const inkHost = el("div", {
      doc,
      class: "slide-ink-present-ink-host is-readonly",
      data: { role: "audience-ink" },
    });
    const liveMirror = el("canvas", {
      doc,
      class: "slide-ink-present-live-mirror",
      data: { role: "audience-live-ink" },
      hidden: true,
    });
    const laserCanvas = el("canvas", {
      doc,
      class: "slide-ink-present-laser-canvas",
      data: { role: "audience-laser" },
    });
    const blackMask = el("div", { doc, class: "slide-ink-present-black-screen", hidden: true });
    const frame = el(
      "div",
      { doc, class: "slide-ink-present-slide-frame" },
      pdfSlot,
      inkHost,
      liveMirror,
      laserCanvas,
    );
    const stage = el("div", { doc, class: "slide-ink-present-stage" }, frame);
    const overlay = el(
      "div",
      {
        doc,
        class: "slide-ink-present-overlay is-audience",
        data: { presentRole: "audience", slide: "1", blackScreen: "false" },
      },
      stage,
      blackMask,
    );
    overlay.tabIndex = -1;
    doc.body.appendChild(overlay);
    this.dom = { overlay, stage, frame, pdfSlot, inkHost, liveMirror, laserCanvas, blackMask };

    this.inkStage = new PresentInkStage({
      host: inkHost,
      readonly: true,
      getLayers: () => this.lastSnapshot?.layers ?? [],
      getImageProvider: () => this.options.imageProvider,
    });
    this.slideCache = new SlideCanvasCache({
      pdfDoc: this.options.pdfDoc,
      slideSizes: this.options.slideSizes,
      doc,
    });

    const ResizeObs =
      (win as Window & { ResizeObserver?: typeof ResizeObserver }).ResizeObserver ?? ResizeObserver;
    const resizeObserver = new ResizeObs(() => {
      if (!this.closed && this.lastSnapshot) this.renderSlideAndInk(this.lastSnapshot);
    });
    resizeObserver.observe(stage);

    const onBeforeUnload = (): void => this.handleExternalClose();
    win.addEventListener("beforeunload", onBeforeUnload);
    const closeRef = app.workspace.on("window-close", (_wsWin, closedWin) => {
      if (closedWin === this.win) this.handleExternalClose();
    });

    this.cleanups.push(
      attachPresentKeyListener(win, this.options.getKeyState, this.options.onKeyAction),
      () => resizeObserver.disconnect(),
      () => win.removeEventListener("beforeunload", onBeforeUnload),
      () => app.workspace.offref(closeRef),
    );

    const positionedFullscreen =
      targetDisplay && !this.options.disableNativeFullscreen
        ? await tryPositionAndFullscreenWindow(win, overlay, targetDisplay)
        : false;
    return { opened: true, positionedFullscreen };
  }

  getWindow(): Window | null {
    return this.win;
  }

  applyState(snapshot: AudienceStateSnapshot): void {
    if (this.closed) return;
    const prev = this.lastSnapshot;
    this.lastSnapshot = snapshot;

    if (this.dom) {
      this.dom.overlay.dataset.slide = String(snapshot.slide);
      this.dom.overlay.dataset.blackScreen = String(snapshot.blackScreen);
      this.dom.blackMask.hidden = !snapshot.blackScreen;
    }

    if (!prev || prev.slide !== snapshot.slide) {
      this.clearLiveMirror();
      this.renderSlideAndInk(snapshot);
    } else if (
      !sameList(prev.strokes, snapshot.strokes) ||
      !sameList(prev.objects, snapshot.objects) ||
      !sameList(prev.layers, snapshot.layers)
    ) {
      this.syncInk(snapshot);
    }

    this.laserPoints = snapshot.blackScreen ? [] : snapshot.laserTrail;
    if (this.win && this.laserRafId === null) {
      this.laserRafId = this.win.requestAnimationFrame(this.renderLaserBound);
    }
  }

  blitLiveCanvas(sourceCanvas: HTMLCanvasElement): void {
    const mirror = this.dom?.liveMirror;
    if (this.closed || !mirror || sourceCanvas.width <= 0 || sourceCanvas.height <= 0) return;
    if (mirror.width !== sourceCanvas.width || mirror.height !== sourceCanvas.height) {
      mirror.width = sourceCanvas.width;
      mirror.height = sourceCanvas.height;
    }
    const ctx = mirror.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, mirror.width, mirror.height);
    ctx.drawImage(sourceCanvas, 0, 0);
    mirror.hidden = false;
    this.dom!.inkHost.classList.add("is-mirrored");
  }

  clearLiveMirror(): void {
    if (!this.dom) return;
    this.dom.inkHost.classList.remove("is-mirrored");
    const { liveMirror } = this.dom;
    if (liveMirror.hidden) return;
    liveMirror.hidden = true;
    const ctx = liveMirror.getContext("2d");
    if (ctx && liveMirror.width > 0 && liveMirror.height > 0) {
      ctx.clearRect(0, 0, liveMirror.width, liveMirror.height);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const { doc, win, leaf } = this;
    this.cleanupInternal();
    if (doc) await tryExitFullscreen(doc);
    if (leaf) safeCall(() => leaf.detach());
    if (win && !win.closed) safeCall(() => win.close());
  }

  private handleExternalClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.cleanupInternal();
    this.options.onClosed();
  }

  private cleanupInternal(): void {
    if (this.laserRafId !== null && this.win) {
      this.win.cancelAnimationFrame(this.laserRafId);
      this.laserRafId = null;
    }
    while (this.cleanups.length > 0) this.cleanups.pop()?.();
    this.slideCache?.dispose();
    this.slideCache = null;
    this.inkStage?.destroy();
    this.inkStage = null;
    if (this.dom) {
      this.dom.liveMirror.width = 0;
      this.dom.liveMirror.height = 0;
      this.dom.laserCanvas.width = 0;
      this.dom.laserCanvas.height = 0;
      this.dom.overlay.remove();
      this.dom = null;
    }
    this.doc?.body?.classList.remove("slide-ink-audience-window", "slide-ink-presenting");
    this.leaf = null;
    this.win = null;
    this.doc = null;
  }

  private renderSlideAndInk(snapshot: AudienceStateSnapshot): void {
    if (!this.dom || !this.slideCache || !this.win) return;
    const rect = this.dom.stage.getBoundingClientRect();
    const width = rect.width > 1 ? rect.width : this.win.innerWidth;
    const height = rect.height > 1 ? rect.height : this.win.innerHeight;
    const fit = fitSlideFrame(this.dom.frame, snapshot.slideSize, width, height);
    const dpr = Math.max(1, this.win.devicePixelRatio || 1);

    this.slideCache.renderToSlot({
      currentSlide: snapshot.slide,
      containerWidth: width,
      containerHeight: height,
      dpr,
      slot: this.dom.pdfSlot,
      isCurrentSlide: (s) => !this.closed && this.lastSnapshot?.slide === s,
    });

    this.syncInk(snapshot, fit.cssScale, dpr);
    syncCanvasPixelSize(this.dom.laserCanvas, this.dom.frame, this.win);
  }

  private syncInk(snapshot: AudienceStateSnapshot, explicitScale?: number, explicitDpr?: number): void {
    if (!this.dom || !this.win || !this.inkStage) return;
    const rect = this.dom.frame.getBoundingClientRect();
    const cssScale =
      explicitScale ??
      (snapshot.slideSize.width > 0 ? Math.max(0.05, rect.width / snapshot.slideSize.width) : 1);
    const dpr = explicitDpr ?? Math.max(1, this.win.devicePixelRatio || 1);
    this.inkStage.mountSlide(
      snapshot.slide,
      snapshot.slideSize,
      snapshot.strokes,
      cssScale,
      dpr,
      snapshot.objects,
    );
  }

  private renderLaserFrame(): void {
    if (this.closed || !this.dom || !this.win) return;
    syncCanvasPixelSize(this.dom.laserCanvas, this.dom.frame, this.win);
    const ctx = this.dom.laserCanvas.getContext("2d");
    if (!ctx) return;
    const alive = drawLaserTrail(
      ctx,
      this.laserPoints,
      this.dom.laserCanvas.width,
      this.dom.laserCanvas.height,
      performance.now(),
      LASER_TRAIL_TTL_MS,
    );
    if (alive && this.win) this.laserRafId = this.win.requestAnimationFrame(this.renderLaserBound);
  }
}
