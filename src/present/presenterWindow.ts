import { setIcon } from "obsidian";
import type { DeckLayer, ImageAssetProvider, SlideObject, SlideSize, Stroke } from "../contracts";
import { el } from "../ui/dom";
import { clamp } from "../util/numbers";
import { clearCanvases, onClickStop, safeCall } from "../view/toolStyleControls";
import { MAX_NOTES_FONT_SIZE, MIN_NOTES_FONT_SIZE, clampNotesFontSize } from "./notes";
import {
  computeFitRect,
  renderPdfPageToCanvas,
  renderSlideInkToCanvas,
  type PdfDocumentProxy,
  type PdfRenderTask,
} from "./pdfRender";
import { PresentTimer, formatClock, formatTimer } from "./timer";
import {
  createPresentControls,
  type PresentControlCallbacks,
  type PresentControlState,
  type PresentToolControls,
} from "./toolPopover";

export interface PresenterViewRenderState extends PresentControlState {
  notesText: string | null;
  notesEmptyMessage: string;
  notesFontSize: number;
  nextSlideStrokes: readonly Stroke[];
  nextSlideObjects: readonly SlideObject[];
  nextSlideSize: SlideSize | null;
  layers: readonly DeckLayer[];
  imageProvider?: ImageAssetProvider;
}

export interface PresenterViewCallbacks extends PresentControlCallbacks {
  onSwitchToSingle(): void;
  onDecreaseNotesFontSize(): void;
  onIncreaseNotesFontSize(): void;
  onExit(): void;
}

const MAX_NEXT_PREVIEW_PIXELS = 800_000;

export class PresenterConsoleView {
  readonly rootEl: HTMLDivElement;
  readonly stageEl: HTMLDivElement;
  readonly slideFrameEl: HTMLDivElement;
  readonly pdfSlotEl: HTMLDivElement;
  readonly inkHostEl: HTMLDivElement;

  private readonly pdfDoc: PdfDocumentProxy;
  private readonly timer = new PresentTimer();
  private readonly controls: PresentToolControls;
  private readonly timerValueEl: HTMLSpanElement;
  private readonly clockValueEl: HTMLSpanElement;
  private readonly blackStatusBadgeEl: HTMLSpanElement;
  private readonly hintBannerEl: HTMLDivElement;
  private readonly nextStageEl: HTMLDivElement;
  private readonly nextFrameEl: HTMLDivElement;
  private readonly nextPdfCanvas: HTMLCanvasElement;
  private readonly nextInkCanvas: HTMLCanvasElement;
  private readonly nextEmptyEl: HTMLDivElement;
  private readonly notesBodyEl: HTMLDivElement;
  private readonly notesDecreaseBtn: HTMLButtonElement;
  private readonly notesIncreaseBtn: HTMLButtonElement;

  private lastState: PresenterViewRenderState | null = null;
  private lastNotesSlide = 0;
  private renderedNextSlide = 0;
  private nextRenderTask: PdfRenderTask | null = null;
  private clockInterval: number | null = null;
  private nextResizeObserver: ResizeObserver | null = null;
  private disposed = false;

  constructor(parent: HTMLElement, pdfDoc: PdfDocumentProxy, callbacks: PresenterViewCallbacks) {
    this.pdfDoc = pdfDoc;
    this.timer.start(Date.now());

    let toolClusterEl: HTMLDivElement | null = null;
    this.controls = createPresentControls({
      buttonClass: "slide-ink-presenter-btn",
      slidePillClass: "slide-ink-presenter-slide-pill",
      popoverVariant: "header",
      callbacks,
      getPopoverParent: () => toolClusterEl,
    });
    const { buttons, makeButton } = this.controls;

    this.timerValueEl = el("span", {
      class: "slide-ink-presenter-timer",
      text: "00:00",
      data: { role: "presenter-timer" },
    });
    const timerToggleIcon = el("span", { class: "slide-ink-present-btn-icon", icon: "pause" });
    const timerToggleBtn = el("button", {
      class: "slide-ink-presenter-btn",
      title: "Pause timer",
      label: "Pause timer",
      data: { presentAction: "timer-toggle" },
      on: {
        click: () => {
          const running = this.timer.toggle(Date.now());
          const label = running ? "Pause timer" : "Resume timer";
          setIcon(timerToggleIcon, running ? "pause" : "play");
          timerToggleBtn.setAttribute("aria-label", label);
          timerToggleBtn.title = label;
          this.updateTimeReadout();
        },
      },
    }, timerToggleIcon);
    const resetTimerBtn = makeButton("timer-reset", "Reset timer", "rotate-ccw", () => {
      this.timer.reset(Date.now());
      this.updateTimeReadout();
    });
    this.clockValueEl = el("span", {
      class: "slide-ink-presenter-clock",
      text: formatClock(),
      data: { role: "presenter-clock" },
    });

    const singleBtn = makeButton("single-screen", "Single-screen view", "maximize-2", () => {
      this.controls.closePopover();
      callbacks.onSwitchToSingle();
    });
    const exitBtn = el("button", {
      class: "slide-ink-presenter-btn slide-ink-presenter-exit-btn",
      label: "End presentation",
      text: "End",
      data: { presentAction: "exit" },
      on: {
        click: () => {
          this.controls.closePopover();
          callbacks.onExit();
        },
      },
    });

    toolClusterEl = el(
      "div",
      { class: "slide-ink-presenter-cluster slide-ink-presenter-tools-cluster" },
      buttons.pen,
      buttons.pencil,
      buttons.highlighter,
      buttons.eraser,
      buttons.undo,
      buttons.redo,
      buttons.laser,
      buttons.black,
      singleBtn,
      exitBtn,
    );

    const timeDivider = el("span", {
      class: "slide-ink-presenter-divider",
      attrs: { "aria-hidden": "true" },
    });
    const timeCluster = el(
      "div",
      { class: "slide-ink-presenter-cluster slide-ink-presenter-time-cluster" },
      this.timerValueEl,
      timerToggleBtn,
      resetTimerBtn,
      timeDivider,
      this.clockValueEl,
    );
    const navCluster = el(
      "div",
      { class: "slide-ink-presenter-cluster" },
      buttons.prev,
      buttons.slide,
      buttons.next,
      buttons.overview,
    );
    const header = el(
      "header",
      { class: "slide-ink-presenter-header" },
      timeCluster,
      navCluster,
      toolClusterEl,
    );

    const paneHeader = (text: string, extra?: HTMLElement) =>
      el(
        "div",
        { class: "slide-ink-presenter-pane-header" },
        el("span", { class: "slide-ink-presenter-pane-label", text }),
        extra,
      );

    this.hintBannerEl = el("div", {
      class: "slide-ink-presenter-hint",
      hidden: true,
      data: { role: "display-hint" },
    });
    this.blackStatusBadgeEl = el("span", {
      class: "slide-ink-presenter-black-badge",
      text: "Audience screen black",
      hidden: true,
    });
    this.pdfSlotEl = el("div", { class: "slide-ink-present-pdf-slot" });
    this.inkHostEl = el("div", { class: "slide-ink-present-ink-host" });
    this.slideFrameEl = el("div", { class: "slide-ink-present-slide-frame" }, this.pdfSlotEl, this.inkHostEl);
    this.stageEl = el("div", { class: "slide-ink-presenter-stage" }, this.slideFrameEl);

    this.nextPdfCanvas = el("canvas", { class: "slide-ink-present-pdf-canvas" });
    this.nextInkCanvas = el("canvas", { class: "slide-ink-present-dry-ink-canvas" });
    this.nextFrameEl = el(
      "div",
      { class: "slide-ink-presenter-next-frame" },
      this.nextPdfCanvas,
      this.nextInkCanvas,
    );
    this.nextEmptyEl = el("div", {
      class: "slide-ink-presenter-next-empty",
      text: "End of presentation",
      hidden: true,
    });
    this.nextStageEl = el(
      "div",
      { class: "slide-ink-presenter-next-stage" },
      this.nextFrameEl,
      this.nextEmptyEl,
    );

    const [notesDec, notesInc] = (
      [
        ["notes-font-decrease", "Decrease notes text size", "A-", () => callbacks.onDecreaseNotesFontSize()],
        ["notes-font-increase", "Increase notes text size", "A+", () => callbacks.onIncreaseNotesFontSize()],
      ] as const
    ).map(([action, label, text, run]) =>
      el("button", {
        class: "slide-ink-presenter-notes-size-btn",
        title: label,
        label,
        text,
        data: { presentAction: action },
        on: { click: onClickStop(run) },
      }),
    );
    this.notesDecreaseBtn = notesDec!;
    this.notesIncreaseBtn = notesInc!;
    this.notesBodyEl = el("div", {
      class: "slide-ink-presenter-notes-body",
      data: { role: "speaker-notes" },
    });

    const notesActions = el(
      "div",
      { class: "slide-ink-presenter-notes-actions" },
      this.notesDecreaseBtn,
      this.notesIncreaseBtn,
    );
    const currentPane = el(
      "section",
      { class: "slide-ink-presenter-current-pane" },
      paneHeader("Current slide", this.blackStatusBadgeEl),
      this.stageEl,
    );
    const nextCard = el(
      "section",
      { class: "slide-ink-presenter-card slide-ink-presenter-next-card" },
      paneHeader("Next slide"),
      this.nextStageEl,
    );
    const notesCard = el(
      "section",
      { class: "slide-ink-presenter-card slide-ink-presenter-notes-card" },
      paneHeader("Speaker notes", notesActions),
      this.notesBodyEl,
    );
    const sidePane = el("aside", { class: "slide-ink-presenter-side-pane" }, nextCard, notesCard);
    const main = el("div", { class: "slide-ink-presenter-main" }, currentPane, sidePane);

    this.rootEl = el(
      "div",
      { class: "slide-ink-presenter-root", data: { presentRole: "presenter" } },
      header,
      this.hintBannerEl,
      main,
    );
    this.rootEl.tabIndex = -1;
    parent.appendChild(this.rootEl);

    this.clockInterval = window.setInterval(() => this.updateTimeReadout(), 500);
    this.nextResizeObserver = new ResizeObserver(() => {
      if (!this.disposed && this.lastState) {
        this.renderedNextSlide = 0;
        void this.renderNextSlidePreview(this.lastState);
      }
    });
    this.nextResizeObserver.observe(this.nextStageEl);
  }

  getTimer(): PresentTimer {
    return this.timer;
  }

  update(state: PresenterViewRenderState): void {
    this.lastState = state;
    const { present } = state;

    Object.assign(this.rootEl.dataset, {
      slide: String(present.currentSlide),
      blackScreen: String(present.blackScreen),
      presentTool: present.tool,
    });
    this.controls.update(state);

    this.blackStatusBadgeEl.hidden = !present.blackScreen;
    this.hintBannerEl.hidden = !present.displayHint;
    this.hintBannerEl.textContent = present.displayHint ?? "";

    const notesFontSize = clampNotesFontSize(state.notesFontSize);
    this.notesBodyEl.style.fontSize = `${notesFontSize}px`;
    this.notesBodyEl.dataset.notesFontSize = String(notesFontSize);
    this.notesDecreaseBtn.disabled = notesFontSize <= MIN_NOTES_FONT_SIZE;
    this.notesIncreaseBtn.disabled = notesFontSize >= MAX_NOTES_FONT_SIZE;

    const hasNotes = Boolean(state.notesText && state.notesText.trim().length > 0);
    const notesText = hasNotes ? state.notesText : state.notesEmptyMessage;
    this.notesBodyEl.classList.toggle("is-empty", !hasNotes);
    if (this.notesBodyEl.textContent !== notesText) this.notesBodyEl.textContent = notesText;
    if (this.lastNotesSlide !== present.currentSlide) {
      this.lastNotesSlide = present.currentSlide;
      this.notesBodyEl.scrollTop = 0;
    }

    this.updateTimeReadout();
    void this.renderNextSlidePreview(state);
  }

  destroy(): void {
    this.disposed = true;
    this.controls.closePopover();
    if (this.clockInterval !== null) {
      window.clearInterval(this.clockInterval);
      this.clockInterval = null;
    }
    this.nextResizeObserver?.disconnect();
    this.nextResizeObserver = null;
    safeCall(() => this.nextRenderTask?.cancel());
    this.nextRenderTask = null;
    clearCanvases(this.nextPdfCanvas, this.nextInkCanvas);
    this.rootEl.remove();
  }

  private updateTimeReadout(): void {
    const now = Date.now();
    this.timerValueEl.textContent = formatTimer(this.timer.getElapsedMs(now));
    this.clockValueEl.textContent = formatClock(new Date(now));
  }

  private async renderNextSlidePreview(state: PresenterViewRenderState): Promise<void> {
    if (this.disposed) return;
    const nextSlide = state.present.currentSlide + 1;
    const nextSize = state.nextSlideSize;
    if (nextSlide > state.present.totalSlides || !nextSize) {
      this.nextFrameEl.hidden = true;
      this.nextEmptyEl.hidden = false;
      this.renderedNextSlide = 0;
      return;
    }

    this.nextFrameEl.hidden = false;
    this.nextEmptyEl.hidden = true;

    const style = window.getComputedStyle(this.nextStageEl);
    const px = (value: string): number => Number.parseFloat(value) || 0;
    const baseW = this.nextStageEl.clientWidth > 16 ? this.nextStageEl.clientWidth : 320;
    const baseH = this.nextStageEl.clientHeight > 16 ? this.nextStageEl.clientHeight : 200;
    const fit = computeFitRect(
      nextSize,
      Math.max(16, baseW - px(style.paddingLeft) - px(style.paddingRight)),
      Math.max(16, baseH - px(style.paddingTop) - px(style.paddingBottom)),
    );
    this.nextFrameEl.style.width = `${fit.cssWidth}px`;
    this.nextFrameEl.style.height = `${fit.cssHeight}px`;

    const dpr = clamp(window.devicePixelRatio || 1, 1, 2);
    if (this.renderedNextSlide !== nextSlide) {
      safeCall(() => this.nextRenderTask?.cancel());
      this.nextRenderTask = null;
      const rendered = await renderPdfPageToCanvas({
        pdfDoc: this.pdfDoc,
        slide: nextSlide,
        canvas: this.nextPdfCanvas,
        slideSize: nextSize,
        desiredScale: fit.cssScale * dpr,
        maxPixels: MAX_NEXT_PREVIEW_PIXELS,
        onTask: (task) => {
          this.nextRenderTask = task;
        },
      });
      if (rendered) {
        safeCall(() => rendered.page.cleanup());
        if (!this.disposed && this.lastState?.present.currentSlide === nextSlide - 1) {
          this.renderedNextSlide = nextSlide;
        }
      }
    }

    if (this.disposed) return;
    const inkW = Math.max(1, Math.round(fit.cssWidth * dpr));
    const inkH = Math.max(1, Math.round(fit.cssHeight * dpr));
    await renderSlideInkToCanvas(this.nextInkCanvas, state.nextSlideStrokes, nextSize, inkW, inkH, {
      objects: state.nextSlideObjects,
      layers: state.layers,
      imageProvider: state.imageProvider,
    });
  }
}
