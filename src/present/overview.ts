import type { DeckLayer, ImageAssetProvider, SlideInk, SlideSize } from "../contracts";
import { imageFilesOf } from "../ink/imageLoader";
import { el } from "../ui/dom";
import { clearCanvases, onClickStop, safeCall } from "../view/toolStyleControls";
import {
  renderPdfPageToCanvas,
  renderSlideInkToCanvas,
  type PdfDocumentProxy,
  type PdfRenderTask,
} from "./pdfRender";

export interface SlideOverviewOptions {
  parent: HTMLElement;
  pdfDoc: PdfDocumentProxy;
  slideSizes: readonly SlideSize[];
  currentSlide: number;
  getSlideInk: (slide: number) => SlideInk | undefined;
  layers?: readonly DeckLayer[];
  imageProvider?: ImageAssetProvider;
  onSelectSlide: (slide: number) => void;
  onClose: () => void;
}

interface ThumbCard {
  slide: number;
  cardEl: HTMLButtonElement;
  pdfCanvas: HTMLCanvasElement;
  inkCanvas: HTMLCanvasElement;
  rendered: boolean;
  queued: boolean;
}

const MAX_THUMB_PIXELS = 85_000;
const THUMB_TARGET_WIDTH = 280;

export class SlideOverview {
  readonly rootEl: HTMLDivElement;
  private readonly options: SlideOverviewOptions;
  private readonly imagesInUse: ReadonlySet<string>;
  private readonly cards = new Map<number, ThumbCard>();
  private readonly queue: number[] = [];
  private observer: IntersectionObserver | null = null;
  private activeTask: PdfRenderTask | null = null;
  private rendering = false;
  private disposed = false;

  constructor(options: SlideOverviewOptions) {
    this.options = options;
    this.imagesInUse = new Set(
      [options.currentSlide, options.currentSlide + 1].flatMap((slide) =>
        imageFilesOf(options.getSlideInk(slide)?.objects),
      ),
    );

    const grid = el("div", { class: "slide-ink-overview-grid" });

    options.slideSizes.forEach((rawSize, index) => {
      const slide = index + 1;
      const size = rawSize ?? { width: 720, height: 450 };
      const isCurrent = slide === options.currentSlide;
      const boxRatio = 16 / 10;
      const slideRatio = Math.max(1, size.width) / Math.max(1, size.height);
      const boxStyle =
        slideRatio >= boxRatio
          ? { width: "100%", height: `${((boxRatio / slideRatio) * 100).toFixed(2)}%` }
          : { height: "100%", width: `${((slideRatio / boxRatio) * 100).toFixed(2)}%` };

      const pdfCanvas = el("canvas", { class: "slide-ink-overview-canvas" });
      const inkCanvas = el("canvas", { class: "slide-ink-overview-ink" });
      const slideBox = el(
        "div",
        { class: "slide-ink-overview-slide-box", style: boxStyle },
        pdfCanvas,
        inkCanvas,
      );
      const card = el(
        "button",
        {
          class: isCurrent ? "slide-ink-overview-card is-current" : "slide-ink-overview-card",
          label: `Jump to slide ${slide}`,
          data: { overviewSlide: String(slide) },
          attrs: isCurrent ? { "aria-current": "page" } : undefined,
          on: { click: onClickStop(() => options.onSelectSlide(slide)) },
        },
        el("div", { class: "slide-ink-overview-thumb" }, slideBox),
        el("span", { class: "slide-ink-overview-num", text: String(slide) }),
      );
      grid.appendChild(card);
      this.cards.set(slide, { slide, cardEl: card, pdfCanvas, inkCanvas, rendered: false, queued: false });
    });

    const titleWrap = el(
      "div",
      { class: "slide-ink-overview-title-wrap" },
      el("span", { class: "slide-ink-overview-title", text: "Slides" }),
      el("span", { class: "slide-ink-overview-count", text: `${options.slideSizes.length}` }),
    );
    const closeBtn = el("button", {
      class: "slide-ink-overview-close",
      label: "Close slide overview",
      data: { presentAction: "close-overview" },
      on: { click: onClickStop(() => options.onClose()) },
    }, el("span", { class: "slide-ink-present-btn-icon", icon: "x" }));
    const header = el("div", { class: "slide-ink-overview-header" }, titleWrap, closeBtn);
    const scroller = el("div", { class: "slide-ink-overview-scroll" }, grid);

    this.rootEl = el("div", {
      class: "slide-ink-overview",
      label: "Slide overview",
      data: { role: "slide-overview" },
      attrs: { role: "dialog", "aria-modal": "true" },
    }, header, scroller);
    options.parent.appendChild(this.rootEl);
    this.cards.get(options.currentSlide)?.cardEl.scrollIntoView({ block: "center" });

    if (typeof IntersectionObserver === "function") {
      this.observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const slideAttr = (entry.target as HTMLElement).dataset.overviewSlide;
            const slide = slideAttr ? Number.parseInt(slideAttr, 10) : 0;
            if (slide > 0) this.enqueueRender(slide);
          }
        },
        { root: scroller, rootMargin: "80px 0px" },
      );
      for (const card of this.cards.values()) this.observer.observe(card.cardEl);
    } else {
      const start = Math.max(1, options.currentSlide - 6);
      const end = Math.min(options.slideSizes.length, options.currentSlide + 12);
      for (let slide = start; slide <= end; slide++) this.enqueueRender(slide);
    }
  }

  getRenderedCount(): number {
    return Array.from(this.cards.values()).filter((card) => card.rendered).length;
  }

  destroy(): void {
    this.disposed = true;
    this.queue.length = 0;
    this.observer?.disconnect();
    this.observer = null;
    safeCall(() => this.activeTask?.cancel());
    this.activeTask = null;
    for (const card of this.cards.values()) clearCanvases(card.pdfCanvas, card.inkCanvas);
    this.cards.clear();
    this.rootEl.remove();
  }

  private enqueueRender(slide: number): void {
    const card = this.cards.get(slide);
    if (this.disposed || !card || card.rendered || card.queued) return;
    card.queued = true;
    this.queue.push(slide);
    if (!this.rendering) void this.drainQueue();
  }

  private async drainQueue(): Promise<void> {
    this.rendering = true;
    try {
      while (!this.disposed && this.queue.length > 0) {
        const card = this.cards.get(this.queue.shift()!);
        if (card && !card.rendered) await this.renderCard(card);
      }
    } finally {
      this.rendering = false;
    }
  }

  private async renderCard(card: ThumbCard): Promise<void> {
    const { pdfDoc, slideSizes, getSlideInk, layers, imageProvider } = this.options;
    const size = slideSizes[card.slide - 1];
    if (!size || this.disposed) return;

    const rendered = await renderPdfPageToCanvas({
      pdfDoc,
      slide: card.slide,
      canvas: card.pdfCanvas,
      slideSize: size,
      desiredScale: THUMB_TARGET_WIDTH / Math.max(1, size.width),
      maxPixels: MAX_THUMB_PIXELS,
      onTask: (task) => {
        this.activeTask = task;
      },
    });
    if (rendered) safeCall(() => rendered.page.cleanup());
    if (this.disposed) return;

    const ink = getSlideInk(card.slide);
    const hasContent = Boolean(ink && (ink.strokes.length > 0 || (ink.objects?.length ?? 0) > 0));
    if (hasContent && ink && card.pdfCanvas.width > 0 && card.pdfCanvas.height > 0) {
      await renderSlideInkToCanvas(
        card.inkCanvas,
        ink.strokes,
        size,
        card.pdfCanvas.width,
        card.pdfCanvas.height,
        { objects: ink.objects ?? [], layers: layers ?? [], imageProvider },
      );
      if (this.disposed) return;
      imageProvider?.trim?.(this.imagesInUse);
    }

    card.rendered = true;
    card.cardEl.classList.add("is-loaded");
  }
}
