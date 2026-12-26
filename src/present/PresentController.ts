import { Notice, Scope, TFile, normalizePath, type App } from "obsidian";
import type {
  DeckLayer,
  ImageAssetProvider,
  InkChange,
  SlideInk,
  SlideObject,
  SlideSize,
  ToolStyle,
} from "../contracts";
import { pickDrawableLayerId } from "../deck/layers";
import {
  applyLocalChange,
  createEmptySlideInk,
  mergeSlideInk,
  objectListsHaveSameIds,
  slideInkEquals,
  strokeListsHaveSameIds,
} from "../deck/merge";
import { isInsertedPageKey, type DeckPagesFile } from "../deck/pages";
import {
  computeSaveDelay,
  type InkSaveCoordinator,
  type SlideSavedEvent,
} from "../deck/saveCoordinator";
import type { InkStorage } from "../deck/storage";
import type { SlideInkSettings } from "../deck/types";
import { imageFilesOf } from "../ink/imageLoader";
import type { ActivityLog } from "../report/activityLog";
import { el } from "../ui/dom";
import { UndoStack } from "../view/UndoStack";
import { AudienceWindowView } from "./audienceWindow";
import { PresentControlBar } from "./controlBar";
import {
  detectDisplayEnvironment,
  tryEnterFullscreen,
  tryExitFullscreen,
  watchDisplayChanges,
  type DisplayBounds,
} from "./displays";
import { attachPresentGestures } from "./gestures";
import { attachPresentKeyListener, handlePresentKeyEvent, type PresentKeyAction } from "./keys";
import { LaserOverlay } from "./laser";
import { PresentInkStage } from "./liveInk";
import {
  DynamicSpeakerNotes,
  clampNotesFontSize,
  resolveSpeakerNotesView,
  stepNotesFontSize,
  type SpeakerNotes,
} from "./notes";
import { SlideOverview } from "./overview";
import type { PdfDocumentProxy } from "./pdfRender";
import { loadVaultPptxSpeakerNotes } from "./pptxNotesLoader";
import { PresenterConsoleView } from "./presenterWindow";
import { SlideCanvasCache, fitSlideFrame } from "./slideCache";
import * as stateOps from "./state";
import type { LaserPoint, PresentMode, PresentState } from "./state";
import { WakeLockManager } from "./wakeLock";

export interface PresentationDeckContext {
  pdfDoc: PdfDocumentProxy;
  deckFile: TFile;
  deckPath: string;
  deckId: string;
  sourceFilePath?: string;
  hostDoc?: Document;
  slideSizes: SlideSize[];
  pageOrder?: readonly number[];
  basePageCount?: number;
  slideInks: Map<number, SlideInk>;
  layers?: readonly DeckLayer[];
  activeLayerId?: string;
  imageProvider?: ImageAssetProvider;
  disposeImageProvider?: () => void;
  startSlide: number;
  hadLocalInkChange: boolean;
  hadLocalPagesChange?: boolean;
  deckPages?: DeckPagesFile;
}

export interface PresentControllerHost {
  readonly app: App;
  readonly storage: InkStorage;
  readonly saveCoordinator: InkSaveCoordinator;
  readonly activityLog?: ActivityLog;
  getSettings(): SlideInkSettings;
  updateSettings(updater: (settings: SlideInkSettings) => void): Promise<void>;
}

export interface PresentationResult {
  lastSlide: number;
  lastPageKey: number;
  slideInks: ReadonlyMap<number, SlideInk>;
  inkChanged: boolean;
  deckPath: string;
  sourcePath?: string;
}

export interface PresentSessionOptions {
  host: PresentControllerHost;
  deck: PresentationDeckContext;
  onExit: (result: PresentationResult) => void;
  preferredMode?: "auto" | PresentMode;
  notes?: SpeakerNotes;
  disableNativeFullscreen?: boolean;
}

interface StageDom {
  root: HTMLDivElement;
  stage: HTMLDivElement;
  frame: HTMLDivElement;
  pdfSlot: HTMLDivElement;
  jumpBadge: HTMLDivElement;
  blackMask: HTMLDivElement | null;
}

type TimerKey = "chrome" | "jump" | "save";

const CHROME_AUTO_HIDE_MS = 3000;
const NUMBER_JUMP_TIMEOUT_MS = 2500;
const EMPTY_LAYERS: readonly DeckLayer[] = [];
const EMPTY_OBJECTS: readonly SlideObject[] = [];
const MOVE_AUDIENCE_HINT =
  "Drag the audience window to the second display and press Cmd+Ctrl+F for full screen.";

const KEY_STATE_ACTIONS: Record<string, (state: PresentState) => PresentState> = {
  next: (s) => stateOps.stepSlide(s, 1),
  prev: (s) => stateOps.stepSlide(s, -1),
  home: stateOps.goHome,
  end: stateOps.goEnd,
  "commit-jump": stateOps.commitNumberJump,
  "clear-jump": stateOps.clearNumberBuffer,
  "toggle-black": stateOps.toggleBlackScreen,
  "toggle-laser": stateOps.toggleLaser,
  "close-overview": (s) => stateOps.setOverviewOpen(s, false),
};

const JUMP_CLEARING_KEYS = new Set(["next", "prev", "home", "end", "commit-jump", "clear-jump"]);

function runCleanups(list: Array<() => void>): void {
  while (list.length > 0) list.pop()?.();
}

function addEventCleanup(
  list: Array<() => void>,
  target: EventTarget,
  type: string,
  listener: EventListener,
): void {
  target.addEventListener(type, listener);
  list.push(() => target.removeEventListener(type, listener));
}

export class PresentController {
  private readonly host: PresentControllerHost;
  private readonly hostDoc: Document | null;
  private readonly hostWin: Window;
  private readonly deck: PresentationDeckContext;
  private readonly notes: SpeakerNotes;
  private dynamicNotes: DynamicSpeakerNotes | null;
  private readonly wakeLock: WakeLockManager;
  private readonly undoStack = new UndoStack();
  private readonly viewedSlides = new Set<number>();
  private readonly startedAt = Date.now();
  private readonly pageOrder: readonly number[];
  private readonly originalPageCount: number;
  private readonly sessionCleanups: Array<() => void> = [];
  private readonly modeCleanups: Array<() => void> = [];
  private readonly timers: Partial<Record<TimerKey, number>> = {};

  private state: PresentState;
  private closed = false;
  private isDesktop = false;
  private secondaryDisplay: DisplayBounds | null = null;
  private openedOnSecondaryDisplay = false;
  private deckFileDeleted = false;
  private deckViewDetached = false;
  private currentDeckPath: string;
  private currentSourcePath: string | undefined;
  private isInkActive = false;
  private inkChanged = false;
  private blockedDrawNotified = false;
  private displayRequest = 0;
  private exitTask: Promise<void> | null = null;
  private hoveringChrome = false;
  private enteredFullscreen = false;
  private latestLaserTrail: LaserPoint[] = [];
  private readonly liveMirrorStep: () => void;
  private liveMirrorRafId: number | null = null;
  private unsavedSince: number | null = null;

  private view: StageDom | null = null;
  private inkStage: PresentInkStage | null = null;
  private laserOverlay: LaserOverlay | null = null;
  private controlBar: PresentControlBar | null = null;
  private presenterConsole: PresenterConsoleView | null = null;
  private audienceWindow: AudienceWindowView | null = null;
  private overview: SlideOverview | null = null;
  private slideCache: SlideCanvasCache | null = null;

  constructor(private readonly options: PresentSessionOptions) {
    this.host = options.host;
    this.hostDoc =
      options.deck.hostDoc ??
      options.host.app.workspace?.containerEl?.ownerDocument ??
      (typeof activeDocument !== "undefined" ? activeDocument : null);
    this.hostWin = this.hostDoc?.defaultView ?? window;
    this.wakeLock = new WakeLockManager(this.hostDoc ?? undefined);
    this.deck = options.deck;
    this.dynamicNotes = options.notes ? null : new DynamicSpeakerNotes();
    this.notes = options.notes ?? this.dynamicNotes!;
    this.currentDeckPath = options.deck.deckPath || options.deck.deckFile.path;
    this.currentSourcePath = options.deck.sourceFilePath;
    this.pageOrder =
      options.deck.pageOrder?.length === options.deck.slideSizes.length
        ? options.deck.pageOrder.slice()
        : Array.from({ length: options.deck.slideSizes.length }, (_, i) => i + 1);
    this.originalPageCount =
      options.deck.basePageCount && options.deck.basePageCount > 0
        ? options.deck.basePageCount
        : this.pageOrder.filter((key) => !isInsertedPageKey(key)).length;

    const displayEnv = detectDisplayEnvironment();
    this.isDesktop = displayEnv.isDesktop;
    this.secondaryDisplay = displayEnv.secondaryDisplay;

    const pref = options.preferredMode ?? "auto";
    const initialMode: PresentMode =
      this.isDesktop && (pref === "dual" || (pref === "auto" && this.secondaryDisplay !== null))
        ? "dual"
        : "single";

    this.state = stateOps.createPresentState({
      startSlide: options.deck.startSlide,
      totalSlides: options.deck.slideSizes.length,
      selectedPenIndex: options.host.getSettings().selectedPenIndex,
      mode: initialMode,
    });
    this.viewedSlides.add(this.state.currentSlide);
    this.liveMirrorStep = () => {
      this.liveMirrorRafId = null;
      if (this.closed || !this.audienceWindow || !this.isInkActive) return;
      const src = this.inkStage?.getCanvas();
      if (src) this.audienceWindow.blitLiveCanvas(src);
      if (this.isInkActive && this.audienceWindow) {
        this.liveMirrorRafId = window.requestAnimationFrame(this.liveMirrorStep);
      }
    };
  }

  getState(): PresentState {
    return this.state;
  }

  getAudienceWindow(): Window | null {
    return this.audienceWindow?.getWindow() ?? null;
  }

  detachFromDeckView(): void {
    if (!this.closed) this.deckViewDetached = true;
  }

  isDetachedFromDeckView(): boolean {
    return this.deckViewDetached;
  }

  start(): void {
    if (this.closed || this.view || !this.hostDoc) return;
    const doc = this.hostDoc;
    const activeEl = doc.activeElement;
    if (activeEl && "blur" in activeEl && typeof activeEl.blur === "function") {
      (activeEl as { blur(): void }).blur();
    }
    doc.body.classList.add("slide-ink-presenting");

    this.slideCache = new SlideCanvasCache({
      pdfDoc: this.deck.pdfDoc,
      slideSizes: this.deck.slideSizes,
      doc,
    });

    this.sessionCleanups.push(
      this.host.saveCoordinator.subscribe((event) => this.handleSlideSaved(event)),
    );
    const unsubNotes = this.notes.subscribe?.(() => {
      if (!this.closed) this.syncUI();
    });
    if (unsubNotes) this.sessionCleanups.push(unsubNotes);

    const renameRef = this.host.app.vault.on("rename", (file, oldPath) => {
      if (!(file instanceof TFile)) return;
      const normOld = normalizePath(oldPath);
      if (normOld === normalizePath(this.currentDeckPath)) this.currentDeckPath = file.path;
      else if (this.currentSourcePath && normOld === normalizePath(this.currentSourcePath)) {
        this.currentSourcePath = file.path;
      }
    });
    const deleteRef = this.host.app.vault.on("delete", (file) => {
      const norm = normalizePath(file.path);
      if (
        norm === normalizePath(this.currentDeckPath) ||
        (this.currentSourcePath && norm === normalizePath(this.currentSourcePath))
      ) {
        this.deckFileDeleted = true;
        new Notice(
          "Deck file was deleted. Continuing with loaded slides; ink will still be saved.",
          5000,
        );
      }
    });

    const getState = () => this.state;
    const onAction = (action: PresentKeyAction) => this.handleKeyAction(action);
    const presentScope = new Scope();
    presentScope.register(null, null, (ev: KeyboardEvent) =>
      handlePresentKeyEvent(ev, getState, onAction) ? undefined : false,
    );
    this.host.app.keymap.pushScope(presentScope);

    this.sessionCleanups.push(
      () => this.host.app.vault.offref(renameRef),
      () => this.host.app.vault.offref(deleteRef),
      () => this.host.app.keymap.popScope(presentScope),
      attachPresentKeyListener(this.hostWin, getState, onAction),
    );

    addEventCleanup(this.sessionCleanups, doc, "visibilitychange", () => {
      if (doc.visibilityState === "hidden") void this.flushPendingSaves();
    });
    addEventCleanup(this.sessionCleanups, this.hostWin, "pagehide", () => void this.flushPendingSaves());
    addEventCleanup(this.sessionCleanups, this.hostWin, "beforeunload", () => void this.exit());

    if (this.isDesktop) {
      this.sessionCleanups.push(
        watchDisplayChanges((env) => {
          const hadSecondary = this.openedOnSecondaryDisplay;
          this.secondaryDisplay = env.secondaryDisplay;
          if (hadSecondary && !env.secondaryDisplay && this.state.mode === "dual" && !this.closed) {
            this.openedOnSecondaryDisplay = false;
            new Notice("Second display disconnected. Switched to single-screen view.", 5000);
            void this.switchMode("single");
          }
        }),
      );
    }

    this.wakeLock.start();
    if (this.state.mode === "dual") void this.mountDualMode();
    else this.mountSingleMode();
  }

  nextSlide(): void {
    this.applyState(stateOps.stepSlide(this.state, 1));
  }

  prevSlide(): void {
    this.applyState(stateOps.stepSlide(this.state, -1));
  }

  async switchMode(mode: PresentMode): Promise<void> {
    if (this.closed || this.state.mode === mode || (mode === "dual" && !this.isDesktop)) return;
    await this.teardownModeViews();
    this.state = { ...this.state, mode, displayHint: null, chromeVisible: true };
    if (mode === "dual") await this.mountDualMode();
    else this.mountSingleMode();
  }

  exit(): Promise<void> {
    this.exitTask ??= this.runExit();
    return this.exitTask;
  }

  isExiting(): boolean {
    return this.exitTask !== null;
  }

  private pageKeyForPosition(position: number): number {
    return this.pageOrder[position - 1] ?? position;
  }

  private positionForPageKey(pageKey: number): number {
    const idx = this.pageOrder.indexOf(pageKey);
    return idx >= 0 ? idx + 1 : 1;
  }

  private clearTimer(...keys: TimerKey[]): void {
    for (const key of keys) {
      if (this.timers[key] !== undefined) {
        window.clearTimeout(this.timers[key]);
        delete this.timers[key];
      }
    }
  }

  private setTimer(key: TimerKey, ms: number, fn: () => void): void {
    this.clearTimer(key);
    this.timers[key] = window.setTimeout(() => {
      delete this.timers[key];
      fn();
    }, ms);
  }

  private async runExit(): Promise<void> {
    this.closed = true;
    const lastSlide = this.state.currentSlide;
    const lastPageKey = this.pageKeyForPosition(lastSlide);

    this.clearTimer("chrome", "jump", "save");
    this.unsavedSince = null;
    runCleanups(this.sessionCleanups);

    await this.teardownModeViews();
    await this.wakeLock.stop();
    this.slideCache?.dispose();
    this.slideCache = null;

    this.hostDoc?.body?.classList.remove("slide-ink-presenting");
    this.host.activityLog?.record({
      type: "present_session",
      mode: this.state.mode,
      slides: this.state.totalSlides,
      viewed: this.viewedSlides.size,
      durationSec: Math.max(0, Math.round((Date.now() - this.startedAt) / 1000)),
    });

    await this.host.saveCoordinator.flushDeck(this.deck.deckId);
    if (this.deckViewDetached) {
      try {
        await this.deck.pdfDoc.destroy();
      } catch {
        void 0;
      }
    }
    this.deck.disposeImageProvider?.();
    this.options.onExit({
      lastSlide,
      lastPageKey,
      slideInks: this.deck.slideInks,
      inkChanged: this.inkChanged,
      deckPath: this.currentDeckPath,
      sourcePath: this.currentSourcePath,
    });
  }

  private sharedToolCallbacks() {
    return {
      onPrev: () => this.prevSlide(),
      onNext: () => this.nextSlide(),
      onToggleOverview: () => this.applyState(stateOps.toggleOverview(this.state)),
      onSelectPen: (penIndex?: number) => this.selectTool("pen", penIndex),
      onUpdatePen: (penIndex: number, style: ToolStyle) => this.updateToolStyle("pen", style, penIndex),
      onSelectPencil: () => this.selectTool("pencil"),
      onUpdatePencil: (style: ToolStyle) => this.updateToolStyle("pencil", style),
      onSelectHighlighter: () => this.selectTool("highlighter"),
      onUpdateHighlighter: (style: ToolStyle) => this.updateToolStyle("highlighter", style),
      onTurnOffTool: () => this.applyState(stateOps.setPresentTool(this.state, "none")),
      onToggleEraser: () => this.applyState(stateOps.setPresentTool(this.state, "eraser")),
      onUndo: () => this.applyHistory("undo"),
      onRedo: () => this.applyHistory("redo"),
      onToggleLaser: () => this.applyState(stateOps.toggleLaser(this.state)),
      onToggleBlack: () => this.applyState(stateOps.toggleBlackScreen(this.state)),
      onExit: () => void this.exit(),
    };
  }

  private attachStage(parts: {
    root: HTMLDivElement;
    stage: HTMLDivElement;
    frame: HTMLDivElement;
    pdfSlot: HTMLDivElement;
    inkHost: HTMLDivElement;
    blackMask?: HTMLDivElement;
  }): void {
    const jumpBadge = el("div", {
      class: "slide-ink-present-jump-badge",
      data: { role: "jump-indicator" },
      hidden: true,
    });
    parts.root.appendChild(jumpBadge);
    parts.root.focus();

    this.view = {
      root: parts.root,
      stage: parts.stage,
      frame: parts.frame,
      pdfSlot: parts.pdfSlot,
      jumpBadge,
      blackMask: parts.blackMask ?? null,
    };

    this.inkStage = new PresentInkStage({
      host: parts.inkHost,
      getPresentTool: () => this.state.tool,
      getSelectedPenIndex: () => this.state.selectedPenIndex,
      isBlackScreen: () => this.state.blackScreen && this.state.mode === "single",
      getSettings: () => this.host.getSettings(),
      getLayers: () => this.deck.layers ?? EMPTY_LAYERS,
      getActiveLayerId: () =>
        this.deck.activeLayerId
          ? pickDrawableLayerId(this.deck.layers, this.deck.activeLayerId)
          : undefined,
      onBlockedDraw: () => this.notifyBlockedDraw(),
      getImageProvider: () => this.deck.imageProvider,
      onChange: (slide, change) => this.handleInkChange(slide, change),
      onActiveChange: (active) => this.handleInkActiveChange(active),
    });

    this.laserOverlay = new LaserOverlay({
      host: parts.frame,
      onTrailChange: (points) => {
        this.latestLaserTrail = points;
        this.pushAudienceState();
      },
    });

    const resizeObserver = new ResizeObserver(() => {
      if (!this.closed) this.syncSlideDisplay();
    });
    resizeObserver.observe(parts.stage);
    this.modeCleanups.push(() => resizeObserver.disconnect());
  }

  private mountSingleMode(): void {
    const doc = this.hostDoc;
    if (!doc) return;
    const pdfSlot = el("div", { doc, class: "slide-ink-present-pdf-slot" });
    const inkHost = el("div", { doc, class: "slide-ink-present-ink-host" });
    const frame = el("div", { doc, class: "slide-ink-present-slide-frame" }, pdfSlot, inkHost);
    const stage = el("div", { doc, class: "slide-ink-present-stage" }, frame);
    const blackMask = el("div", { doc, class: "slide-ink-present-black-screen", hidden: true });
    const root = el(
      "div",
      {
        doc,
        class: "slide-ink-present-overlay",
        data: { presentMode: "single", slide: String(this.state.currentSlide) },
      },
      stage,
      blackMask,
    );
    root.tabIndex = -1;

    doc.body.appendChild(root);
    this.attachStage({ root, stage, frame, pdfSlot, inkHost, blackMask });

    this.controlBar = new PresentControlBar(root, {
      ...this.sharedToolCallbacks(),
      onOpenPresenterWindow: () => void this.switchMode("dual"),
      onHoverChange: (hovering) => {
        this.hoveringChrome = hovering;
        if (hovering) this.clearTimer("chrome");
        else this.scheduleChromeHide();
      },
    });

    this.modeCleanups.push(
      attachPresentGestures(root, {
        isBlocked: () => this.isInkActive || this.state.overviewOpen || this.state.tool === "laser",
        canMouseNavigate: () => this.state.tool === "none" && !this.isInkActive,
        onNext: () => this.nextSlide(),
        onPrev: () => this.prevSlide(),
        onToggleChrome: () => {
          if (this.state.chromeVisible) {
            this.clearTimer("chrome");
            this.applyState(stateOps.setChromeVisible(this.state, false));
          } else {
            this.revealChrome();
          }
        },
        onActivity: () => this.revealChrome(),
      }),
    );

    addEventCleanup(this.modeCleanups, doc, "fullscreenchange", () => {
      if (this.enteredFullscreen && doc.fullscreenElement === null && !this.closed) {
        this.enteredFullscreen = false;
        void this.exit();
      }
    });

    if (!this.options.disableNativeFullscreen && this.isDesktop) {
      const activeGesture =
        typeof navigator !== "undefined" &&
        Boolean(
          (navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation
            ?.isActive,
        );
      if (activeGesture) {
        void tryEnterFullscreen(root).then((ok) => {
          if (ok && !this.closed) this.enteredFullscreen = true;
        });
      }
    }

    this.syncUI();
    this.syncSlideDisplay();
    this.scheduleChromeHide();
  }

  private async mountDualMode(): Promise<void> {
    const doc = this.hostDoc;
    if (!doc) return;
    if (this.dynamicNotes) {
      const target = this.dynamicNotes;
      this.dynamicNotes = null;
      void this.loadPptxNotesInBackground(target);
    }

    const consoleView = new PresenterConsoleView(doc.body, this.deck.pdfDoc, {
      ...this.sharedToolCallbacks(),
      onSwitchToSingle: () => void this.switchMode("single"),
      onDecreaseNotesFontSize: () => this.adjustNotesFontSize(-1),
      onIncreaseNotesFontSize: () => this.adjustNotesFontSize(1),
    });
    this.presenterConsole = consoleView;

    this.attachStage({
      root: consoleView.rootEl,
      stage: consoleView.stageEl,
      frame: consoleView.slideFrameEl,
      pdfSlot: consoleView.pdfSlotEl,
      inkHost: consoleView.inkHostEl,
    });

    const audience = new AudienceWindowView({
      app: this.host.app,
      pdfDoc: this.deck.pdfDoc,
      slideSizes: this.deck.slideSizes,
      targetDisplay: this.secondaryDisplay,
      disableNativeFullscreen: this.options.disableNativeFullscreen,
      imageProvider: this.deck.imageProvider,
      getKeyState: () => this.state,
      onKeyAction: (action) => this.handleKeyAction(action),
      onClosed: () => {
        if (!this.closed && this.audienceWindow === audience) {
          this.audienceWindow = null;
          void this.exit();
        }
      },
    });
    this.audienceWindow = audience;

    const { opened, positionedFullscreen } = await audience.open();
    if (this.closed) {
      await audience.close();
      return;
    }

    if (!opened) {
      this.audienceWindow = null;
      this.state = {
        ...this.state,
        displayHint: "Could not open an audience window. Using presenter view only.",
      };
    } else {
      this.openedOnSecondaryDisplay = this.secondaryDisplay !== null;
      if (!positionedFullscreen) this.state = { ...this.state, displayHint: MOVE_AUDIENCE_HINT };
      this.hostWin.focus();
      consoleView.rootEl.focus();
    }

    this.syncUI();
    this.syncSlideDisplay();
    this.pushAudienceState();
  }

  private async teardownModeViews(): Promise<void> {
    this.clearTimer("chrome");
    this.stopLiveInkMirror();
    this.latestLaserTrail = [];
    runCleanups(this.modeCleanups);

    if (this.enteredFullscreen) {
      this.enteredFullscreen = false;
      if (this.hostDoc) await tryExitFullscreen(this.hostDoc);
    }
    this.overview?.destroy();
    this.laserOverlay?.destroy();
    this.inkStage?.destroy();
    this.controlBar?.destroy();
    this.presenterConsole?.destroy();
    this.overview = null;
    this.laserOverlay = null;
    this.inkStage = null;
    this.controlBar = null;
    this.presenterConsole = null;

    if (this.audienceWindow) {
      const aud = this.audienceWindow;
      this.audienceWindow = null;
      await aud.close();
    }
    if (this.view?.root.isConnected) this.view.root.remove();
    this.view = null;
  }

  private selectTool(tool: "pen" | "pencil" | "highlighter", penIndex?: number): void {
    const nextState =
      tool === "pen" && penIndex !== undefined
        ? stateOps.selectPresentPen(this.state, penIndex)
        : stateOps.setPresentTool(this.state, tool);
    this.applyState(nextState);
    void this.host.updateSettings((s) => {
      s.activeTool = tool;
      if (tool === "pen" && penIndex !== undefined) s.selectedPenIndex = penIndex;
    });
  }

  private updateToolStyle(
    tool: "pen" | "pencil" | "highlighter",
    style: ToolStyle,
    penIndex?: number,
  ): void {
    if (tool === "pen" && (penIndex === undefined || penIndex < 0 || penIndex > 2)) return;
    const opacity = style.opacity ?? (tool === "highlighter" ? 0.34 : 1);
    void this.host.updateSettings((s) => {
      if (tool === "pen") {
        const preset = s.penPresets[penIndex!];
        if (preset) Object.assign(preset, { color: style.color, width: style.width, opacity });
      } else {
        s[tool] = { color: style.color, width: style.width, opacity };
      }
    });
    this.syncUI();
  }

  private applyState(next: PresentState): void {
    const slideChanged = next.currentSlide !== this.state.currentSlide;
    this.state = next;
    this.viewedSlides.add(this.state.currentSlide);
    if (slideChanged) {
      this.stopLiveInkMirror();
      this.latestLaserTrail = [];
      this.laserOverlay?.clear();
    }
    this.syncUI();
    if (slideChanged) this.syncSlideDisplay();
    this.pushAudienceState();
  }

  private syncUI(): void {
    if (this.view) {
      Object.assign(this.view.root.dataset, {
        slide: String(this.state.currentSlide),
        presentMode: this.state.mode,
        blackScreen: String(this.state.blackScreen),
        presentTool: this.state.tool,
      });
      if (this.view.blackMask) this.view.blackMask.hidden = !this.state.blackScreen;
      const hasBuf = this.state.numberBuffer.length > 0;
      this.view.jumpBadge.hidden = !hasBuf;
      this.view.jumpBadge.textContent = hasBuf
        ? `Slide ${this.state.numberBuffer} / ${this.state.totalSlides}`
        : "";
    }

    const settings = this.host.getSettings();
    const sharedBar = {
      present: this.state,
      penPresets: settings.penPresets,
      pencil: settings.pencil,
      highlighter: settings.highlighter,
      canUndo: this.undoStack.canUndo(),
      canRedo: this.undoStack.canRedo(),
    };
    this.controlBar?.update({
      ...sharedBar,
      canSwitchToPresenter: this.isDesktop && this.state.mode === "single",
    });

    if (this.presenterConsole) {
      const nextPos = this.state.currentSlide + 1;
      const nextSize = this.deck.slideSizes[nextPos - 1] ?? null;
      const nextInk = nextSize ? this.deck.slideInks.get(this.pageKeyForPosition(nextPos)) : undefined;
      const curKey = this.pageKeyForPosition(this.state.currentSlide);
      const resolvedNotes = resolveSpeakerNotesView(this.notes, isInsertedPageKey(curKey) ? -1 : curKey);
      this.presenterConsole.update({
        ...sharedBar,
        notesText: resolvedNotes.text,
        notesEmptyMessage: resolvedNotes.emptyMessage,
        notesFontSize: clampNotesFontSize(settings.presenterNotesFontSize),
        nextSlideStrokes: nextInk?.strokes ?? [],
        nextSlideObjects: nextInk?.objects ?? EMPTY_OBJECTS,
        nextSlideSize: nextSize,
        layers: this.deck.layers ?? EMPTY_LAYERS,
        imageProvider: this.deck.imageProvider,
      });
    }

    this.inkStage?.syncTool();
    this.laserOverlay?.setActive(
      this.state.tool === "laser" &&
        !this.state.overviewOpen &&
        (this.state.mode === "dual" || !this.state.blackScreen),
    );
    this.syncOverview();
  }

  private syncOverview(): void {
    if (!this.view) return;
    if (this.state.overviewOpen && !this.overview) {
      this.clearTimer("chrome");
      this.overview = new SlideOverview({
        parent: this.view.root,
        pdfDoc: this.deck.pdfDoc,
        slideSizes: this.deck.slideSizes,
        currentSlide: this.state.currentSlide,
        getSlideInk: (pos) => this.deck.slideInks.get(this.pageKeyForPosition(pos)),
        layers: this.deck.layers ?? EMPTY_LAYERS,
        imageProvider: this.deck.imageProvider,
        onSelectSlide: (slide) => {
          this.applyState(stateOps.setOverviewOpen(stateOps.goToSlide(this.state, slide), false));
          this.scheduleChromeHide();
        },
        onClose: () => {
          this.applyState(stateOps.setOverviewOpen(this.state, false));
          this.scheduleChromeHide();
        },
      });
    } else if (!this.state.overviewOpen && this.overview) {
      this.overview.destroy();
      this.overview = null;
    }
  }

  private pushAudienceState(): void {
    if (!this.audienceWindow || this.closed) return;
    const position = this.state.currentSlide;
    const ink = this.deck.slideInks.get(this.pageKeyForPosition(position));
    this.audienceWindow.applyState({
      slide: position,
      totalSlides: this.state.totalSlides,
      blackScreen: this.state.blackScreen,
      strokes: ink?.strokes ?? [],
      objects: ink?.objects ?? EMPTY_OBJECTS,
      layers: this.deck.layers ?? EMPTY_LAYERS,
      slideSize: this.deck.slideSizes[position - 1] ?? { width: 720, height: 450 },
      laserTrail: this.latestLaserTrail,
    });
  }

  private syncSlideDisplay(): void {
    if (this.closed || !this.view || !this.slideCache) return;
    const position = this.state.currentSlide;
    const pageKey = this.pageKeyForPosition(position);
    const size = this.deck.slideSizes[position - 1];
    if (!size) return;

    const cs = this.hostWin.getComputedStyle(this.view.stage);
    const padX = (Number.parseFloat(cs.paddingLeft) || 0) + (Number.parseFloat(cs.paddingRight) || 0);
    const padY = (Number.parseFloat(cs.paddingTop) || 0) + (Number.parseFloat(cs.paddingBottom) || 0);
    const baseW = this.view.stage.clientWidth > 1 ? this.view.stage.clientWidth : this.hostWin.innerWidth;
    const baseH = this.view.stage.clientHeight > 1 ? this.view.stage.clientHeight : this.hostWin.innerHeight;
    const width = Math.max(1, baseW - padX);
    const height = Math.max(1, baseH - padY);
    const fit = fitSlideFrame(this.view.frame, size, width, height);
    this.laserOverlay?.syncCanvasSize();

    const dpr = Math.max(1, this.hostWin.devicePixelRatio || 1);
    const request = ++this.displayRequest;
    const slideInk = this.getOrCreateSlideInkByKey(pageKey, position);
    this.inkStage?.mountSlide(pageKey, size, slideInk.strokes, fit.cssScale, dpr, slideInk.objects ?? []);
    this.deck.imageProvider?.trim?.(
      new Set(
        [position, position + 1].flatMap((pos) =>
          imageFilesOf(this.deck.slideInks.get(this.pageKeyForPosition(pos))?.objects),
        ),
      ),
    );

    const { hadCached, ready } = this.slideCache.renderToSlot({
      currentSlide: position,
      containerWidth: width,
      containerHeight: height,
      dpr,
      slot: this.view.pdfSlot,
      isPaused: () => this.isInkActive,
      isCurrentSlide: (s) => !this.closed && s === this.state.currentSlide,
    });
    void ready.then((renderedCanvas) => {
      if (
        !this.closed &&
        request === this.displayRequest &&
        renderedCanvas === null &&
        !hadCached &&
        (this.deckFileDeleted || this.deckViewDetached)
      ) {
        new Notice("Presentation ended because the deck is no longer available.", 5000);
        void this.exit();
      }
    });
  }

  private notifyBlockedDraw(): void {
    if (this.blockedDrawNotified) return;
    this.blockedDrawNotified = true;
    new Notice("Every layer is hidden or locked, so the pen cannot write.", 4000);
  }

  private canAutoHideChrome(): boolean {
    return (
      !this.closed &&
      this.state.mode === "single" &&
      !this.hoveringChrome &&
      !this.state.overviewOpen &&
      !this.controlBar?.hasOpenPopover()
    );
  }

  private revealChrome(): void {
    if (this.state.mode !== "single") return;
    if (!this.state.chromeVisible) this.applyState(stateOps.setChromeVisible(this.state, true));
    this.scheduleChromeHide();
  }

  private scheduleChromeHide(): void {
    this.clearTimer("chrome");
    if (!this.canAutoHideChrome()) return;
    this.setTimer("chrome", CHROME_AUTO_HIDE_MS, () => {
      if (this.canAutoHideChrome()) this.applyState(stateOps.setChromeVisible(this.state, false));
    });
  }

  private scheduleNumberJumpClear(): void {
    this.setTimer("jump", NUMBER_JUMP_TIMEOUT_MS, () => {
      if (!this.closed && this.state.numberBuffer.length > 0) {
        this.applyState(stateOps.clearNumberBuffer(this.state));
      }
    });
  }

  private handleKeyAction(action: PresentKeyAction): void {
    const transform = KEY_STATE_ACTIONS[action.type];
    if (transform) {
      if (JUMP_CLEARING_KEYS.has(action.type)) this.clearTimer("jump");
      this.applyState(transform(this.state));
      return;
    }
    if (action.type === "digit") {
      this.applyState(stateOps.pushNumberDigit(this.state, action.digit));
      this.scheduleNumberJumpClear();
    } else if (action.type === "backspace") {
      this.applyState(stateOps.backspaceNumberDigit(this.state));
      if (this.state.numberBuffer.length > 0) this.scheduleNumberJumpClear();
      else this.clearTimer("jump");
    } else if (action.type === "undo" || action.type === "redo") {
      this.applyHistory(action.type);
    } else if (action.type === "exit") {
      void this.exit();
    }
  }

  private getOrCreateSlideInkByKey(pageKey: number, position?: number): SlideInk {
    const existing = this.deck.slideInks.get(pageKey);
    if (existing) return existing;
    const size = this.deck.slideSizes[(position ?? this.positionForPageKey(pageKey)) - 1] ?? {
      width: 1,
      height: 1,
    };
    const empty = createEmptySlideInk(pageKey, size);
    this.deck.slideInks.set(pageKey, empty);
    return empty;
  }

  private commitSlideInk(pageKey: number, nextInk: SlideInk): void {
    this.deck.slideInks.set(pageKey, nextInk);
    this.inkChanged = true;
    this.host.saveCoordinator.markDirty(
      this.deck.deckId,
      this.currentDeckPath,
      nextInk,
      this.currentSourcePath,
    );
    this.syncUI();
    this.pushAudienceState();
    this.scheduleSave();
  }

  private handleInkChange(pageKey: number, change: InkChange): void {
    if (change.added.length === 0 && change.removed.length === 0) return;
    const nextInk = applyLocalChange(this.getOrCreateSlideInkByKey(pageKey), change.added, change.removed);
    this.undoStack.push({ slide: pageKey, added: change.added, removed: change.removed });
    this.commitSlideInk(pageKey, nextInk);
  }

  private handleInkActiveChange(active: boolean): void {
    this.isInkActive = active;
    if (active) {
      this.clearTimer("save");
      if (this.audienceWindow) this.scheduleLiveInkMirror();
      return;
    }
    this.stopLiveInkMirror();
    if (this.host.saveCoordinator.hasPending(this.deck.deckId)) this.scheduleSave();
  }

  private scheduleLiveInkMirror(): void {
    if (this.liveMirrorRafId === null && !this.closed && this.audienceWindow) {
      this.liveMirrorRafId = window.requestAnimationFrame(this.liveMirrorStep);
    }
  }

  private stopLiveInkMirror(): void {
    if (this.liveMirrorRafId !== null) {
      window.cancelAnimationFrame(this.liveMirrorRafId);
      this.liveMirrorRafId = null;
    }
    this.audienceWindow?.clearLiveMirror();
  }

  private handleSlideSaved(event: SlideSavedEvent): void {
    if (event.deckId !== this.deck.deckId) return;
    const current = this.deck.slideInks.get(event.slide);
    const next = current ? mergeSlideInk(current, event.savedInk) : event.savedInk;
    if (!current || !slideInkEquals(current, next)) this.deck.slideInks.set(event.slide, next);
    const strokesChanged = !current || !strokeListsHaveSameIds(current.strokes, next.strokes);
    const objectsChanged = !current || !objectListsHaveSameIds(current.objects, next.objects);
    if (strokesChanged) this.inkStage?.setStrokes(event.slide, next.strokes);
    if (objectsChanged) this.inkStage?.setObjects(event.slide, next.objects ?? []);
    if (strokesChanged || objectsChanged) this.pushAudienceState();
  }

  private applyHistory(dir: "undo" | "redo"): void {
    const transition = this.undoStack[dir]((slide) => this.deck.slideInks.get(slide));
    if (!transition || transition.kind !== "slide") return;
    this.inkStage?.setStrokes(transition.slide, transition.nextInk.strokes);
    this.commitSlideInk(transition.slide, transition.nextInk);
  }

  private scheduleSave(): void {
    this.clearTimer("save");
    if (this.isInkActive) return;
    const now = Date.now();
    this.unsavedSince ??= now;
    this.setTimer("save", computeSaveDelay(this.unsavedSince, now), () => {
      if (!this.isInkActive) void this.flushPendingSaves();
    });
  }

  private adjustNotesFontSize(deltaSteps: number): void {
    const current = clampNotesFontSize(this.host.getSettings().presenterNotesFontSize);
    const next = stepNotesFontSize(current, deltaSteps);
    if (next === current) return;
    void this.host.updateSettings((s) => {
      s.presenterNotesFontSize = next;
    });
    this.syncUI();
  }

  private async loadPptxNotesInBackground(target: DynamicSpeakerNotes): Promise<void> {
    const loaded = await loadVaultPptxSpeakerNotes({
      app: this.host.app,
      storage: this.host.storage,
      deckId: this.deck.deckId,
      deckFile: this.deck.deckFile,
      sourceFilePath: this.currentSourcePath,
      slideCount: this.originalPageCount,
    });
    if (!this.closed && loaded && loaded.size > 0) target.setNotes(loaded);
  }

  private async flushPendingSaves(): Promise<void> {
    this.unsavedSince = null;
    this.clearTimer("save");
    await this.host.saveCoordinator.flushDeck(this.deck.deckId);
  }
}
