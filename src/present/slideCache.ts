import type { SlideSize } from "../contracts";
import { clampCanvasScale } from "../view/layout";
import {
  MAX_PRESENT_SLIDE_PIXELS,
  computeFitRect,
  renderPdfPageToCanvas,
  type FittedSlideRect,
  type PdfDocumentProxy,
  type PdfPageProxy,
  type PdfRenderTask,
} from "./pdfRender";
import { computePrefetchSlides } from "./state";
import { createElIn } from "../util/createElIn";

interface CachedSlideEntry {
  canvas: HTMLCanvasElement;
  scale: number;
  page: PdfPageProxy | null;
}

interface PrepareRequest {
  currentSlide: number;
  containerWidth: number;
  containerHeight: number;
  dpr: number;
  isPaused?: () => boolean;
  onSlideReady?: (slide: number, canvas: HTMLCanvasElement) => void;
}

export interface SlotRenderRequest extends Omit<PrepareRequest, "onSlideReady"> {
  slot: HTMLElement | null;
  isCurrentSlide: (slide: number) => boolean;
}

export function mountPdfCanvas(slot: HTMLElement | null, canvas: HTMLCanvasElement): void {
  if (slot && slot.firstElementChild !== canvas) slot.replaceChildren(canvas);
}

export function fitSlideFrame(
  frame: HTMLElement,
  slideSize: SlideSize,
  width: number,
  height: number,
): FittedSlideRect {
  const fit = computeFitRect(slideSize, width, height);
  frame.style.width = `${fit.cssWidth}px`;
  frame.style.height = `${fit.cssHeight}px`;
  return fit;
}

function cleanupPage(page: PdfPageProxy | null): void {
  if (!page) return;
  try {
    page.cleanup();
  } catch {
    void 0;
  }
}

export class SlideCanvasCache {
  private readonly pdfDoc: PdfDocumentProxy;
  private readonly slideSizes: readonly SlideSize[];
  private readonly doc: Document;
  private readonly maxPixels: number;
  private readonly entries = new Map<number, CachedSlideEntry>();
  private activeTask: PdfRenderTask | null = null;
  private activeRenderSlide: number | null = null;
  private prefetchTimer: number | null = null;
  private generation = 0;
  private disposed = false;

  constructor(params: {
    pdfDoc: PdfDocumentProxy;
    slideSizes: readonly SlideSize[];
    doc?: Document;
    maxPixels?: number;
  }) {
    this.pdfDoc = params.pdfDoc;
    this.slideSizes = params.slideSizes;
    this.doc = params.doc ?? activeDocument;
    this.maxPixels = params.maxPixels ?? MAX_PRESENT_SLIDE_PIXELS;
  }

  getCachedCanvas(
    slide: number,
    containerWidth: number,
    containerHeight: number,
    dpr: number,
  ): { canvas: HTMLCanvasElement; exact: boolean } | null {
    const entry = this.entries.get(slide);
    if (!entry || entry.canvas.width === 0 || entry.canvas.height === 0) return null;
    const desiredScale = this.desiredScaleFor(slide, containerWidth, containerHeight, dpr);
    return desiredScale === null
      ? null
      : { canvas: entry.canvas, exact: Math.abs(entry.scale - desiredScale) < 0.02 };
  }

  getCacheSize(): number {
    return this.entries.size;
  }

  getCachedSlideNumbers(): number[] {
    return Array.from(this.entries.keys()).sort((a, b) => a - b);
  }

  renderToSlot(params: SlotRenderRequest): {
    hadCached: boolean;
    ready: Promise<HTMLCanvasElement | null>;
  } {
    const { currentSlide, containerWidth, containerHeight, dpr, slot, isCurrentSlide } = params;
    const cached = this.getCachedCanvas(currentSlide, containerWidth, containerHeight, dpr);
    if (cached) mountPdfCanvas(slot, cached.canvas);
    const ready = this.prepareAround({
      currentSlide,
      containerWidth,
      containerHeight,
      dpr,
      isPaused: params.isPaused,
      onSlideReady: (readySlide, canvas) => {
        if (isCurrentSlide(readySlide)) mountPdfCanvas(slot, canvas);
      },
    });
    return { hadCached: Boolean(cached), ready };
  }

  async prepareAround(params: PrepareRequest): Promise<HTMLCanvasElement | null> {
    if (this.disposed) return null;
    const wanted = computePrefetchSlides(params.currentSlide, this.slideSizes.length);
    const keepSet = new Set(wanted);

    for (const slide of Array.from(this.entries.keys())) {
      if (!keepSet.has(slide)) this.evictSlide(slide);
    }
    this.cancelScheduledPrefetch();
    const gen = ++this.generation;
    if (this.activeRenderSlide !== params.currentSlide) this.cancelActiveTask();

    const currentCanvas = await this.ensureRendered(params.currentSlide, params, gen);
    if (this.disposed || gen !== this.generation) return currentCanvas;
    if (currentCanvas) params.onSlideReady?.(params.currentSlide, currentCanvas);

    const neighbours = wanted.slice(1);
    if (neighbours.length > 0) this.scheduleNeighbours(neighbours, 0, params, gen);
    return currentCanvas;
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    this.cancelScheduledPrefetch();
    this.cancelActiveTask();
    for (const slide of Array.from(this.entries.keys())) this.evictSlide(slide);
  }

  private desiredScaleFor(
    slide: number,
    containerWidth: number,
    containerHeight: number,
    dpr: number,
  ): number | null {
    const size = this.slideSizes[slide - 1];
    if (!size) return null;
    const fit = computeFitRect(size, containerWidth, containerHeight);
    return clampCanvasScale(size.width, size.height, fit.cssScale * Math.max(1, dpr), this.maxPixels);
  }

  private cancelActiveTask(): void {
    if (!this.activeTask) return;
    try {
      this.activeTask.cancel();
    } catch {
      void 0;
    }
    this.activeTask = null;
    this.activeRenderSlide = null;
  }

  private scheduleNeighbours(
    neighbours: number[],
    index: number,
    params: PrepareRequest,
    gen: number,
  ): void {
    if (this.disposed || gen !== this.generation || index >= neighbours.length) return;
    this.prefetchTimer = window.setTimeout(() => {
      this.prefetchTimer = null;
      if (this.disposed || gen !== this.generation) return;
      if (params.isPaused?.()) {
        this.scheduleNeighbours(neighbours, index, params, gen);
        return;
      }
      const slide = neighbours[index];
      if (slide === undefined) return;
      void this.ensureRendered(slide, params, gen).then((canvas) => {
        if (this.disposed || gen !== this.generation) return;
        if (canvas) params.onSlideReady?.(slide, canvas);
        this.scheduleNeighbours(neighbours, index + 1, params, gen);
      });
    }, 16);
  }

  private async ensureRendered(
    slide: number,
    params: PrepareRequest,
    gen: number,
  ): Promise<HTMLCanvasElement | null> {
    if (this.disposed || gen !== this.generation) return null;
    const size = this.slideSizes[slide - 1];
    const desiredScale = this.desiredScaleFor(
      slide,
      params.containerWidth,
      params.containerHeight,
      params.dpr,
    );
    if (!size || desiredScale === null) return null;

    const existing = this.entries.get(slide);
    if (
      existing &&
      Math.abs(existing.scale - desiredScale) < 0.02 &&
      existing.canvas.width > 0 &&
      existing.canvas.height > 0
    ) {
      return existing.canvas;
    }

    const canvas = createElIn(this.doc, "canvas");
    canvas.className = "slide-ink-present-pdf-canvas";

    this.activeRenderSlide = slide;
    const rendered = await renderPdfPageToCanvas({
      pdfDoc: this.pdfDoc,
      slide,
      canvas,
      slideSize: size,
      desiredScale,
      maxPixels: this.maxPixels,
      onTask: (task) => {
        if (gen !== this.generation) return;
        this.activeTask = task;
        if (!task) this.activeRenderSlide = null;
      },
    });

    if (!rendered || this.disposed || gen !== this.generation) {
      canvas.width = 0;
      canvas.height = 0;
      cleanupPage(rendered?.page ?? null);
      return null;
    }

    const previous = this.entries.get(slide);
    if (previous) {
      previous.canvas.width = 0;
      previous.canvas.height = 0;
      if (previous.page !== rendered.page) cleanupPage(previous.page);
    }

    this.entries.set(slide, { canvas, scale: rendered.scale, page: rendered.page });
    return canvas;
  }

  private cancelScheduledPrefetch(): void {
    if (this.prefetchTimer !== null) {
      window.clearTimeout(this.prefetchTimer);
      this.prefetchTimer = null;
    }
  }

  private evictSlide(slide: number): void {
    const entry = this.entries.get(slide);
    if (!entry) return;
    this.entries.delete(slide);
    entry.canvas.width = 0;
    entry.canvas.height = 0;
    cleanupPage(entry.page);
    entry.page = null;
  }
}
