import {
  Component,
  FileView,
  Menu,
  Notice,
  Scope,
  TFile,
  loadPdfJs,
  normalizePath,
  type Modifier,
  type TAbstractFile,
  type ViewStateResult,
  type WorkspaceLeaf,
} from "obsidian";
import type {
  ActiveTool,
  InkChange,
  InkSurface,
  SlideInk,
  SlideRect,
  SlideSize,
  ToolStyle,
} from "../contracts";
import {
  ConvertSourceError,
  formatConvertWarningsNotice,
  formatKeptCopyNotice,
  openConvertedDeck,
} from "../deck/convertSource";
import { readDeckRecord } from "../deck/deckRecord";
import {
  exportDeckPdfToVault,
  exportDeckPptxToVault,
  isExportInProgress,
  type ExportDeckPptxVaultResult,
} from "../deck/exportVaultDeck";
import {
  computePdfSha256Hex,
  convertedPdfPathForSource,
  isConvertibleExtension,
  parseLayersFilename,
  parsePagesFilename,
  parseSlideFilename,
} from "../deck/id";
import {
  NEW_DECK_PAGE_HEIGHT,
  NEW_DECK_PAGE_WIDTH,
  rewriteDeckRecordId,
  toArrayBuffer,
} from "../deck/newDeck";
import {
  createEmptyDeckPages,
  insertPage,
  isInsertedPageKey,
  mergeDeckPages,
  orderPageKeys,
  serializeDeckPages,
  setPageRemoved,
  slideHasContent,
  visibleInsertedPages,
  type DeckPagesFile,
} from "../deck/pages";
import {
  extractOriginalPdfBytes,
  inspectPdfWritability,
  preparePdfBytesForReading,
} from "../deck/pdfInk";
import { buildDeckPdf, hasEmbeddedSlides, readEmbeddedDeckPages } from "../deck/pdfPages";
import {
  isTemporarySyncOutcome,
  type PdfInkCoordinator,
  type PdfInkSyncTrigger,
  type SyncDeckInkOutcome,
} from "../deck/pdfInkCoordinator";
import {
  applyLocalChange,
  createEmptySlideInk,
  mergeSlideInk,
  objectListsHaveSameIds,
  slideInkEquals,
  strokeListsHaveSameIds,
} from "../deck/merge";
import {
  computeSaveDelay,
  type InkSaveCoordinator,
  type SlideSavedEvent,
} from "../deck/saveCoordinator";
import type { InkStorage } from "../deck/storage";
import {
  DECK_VIEW_TYPE,
  type DeckViewBookmark,
  type PageStyle,
  type SlideInkSettings,
} from "../deck/types";
import {
  sizeBucketForBytes,
  sourceKindFromExtension,
  type ActivityLog,
} from "../report/activityLog";
import type { PresentationDeckContext } from "../present/PresentController";
import { el } from "../ui/dom";
import { errorMessage } from "../util/errors";
import { clamp, isFiniteNumber, round2 } from "../util/numbers";
import { CarryInkModal } from "./Modals";
import { DuplicateDeckModal, type DuplicateDeckChoice } from "./NewDeckModal";
import { DeckObjectsLayersController } from "./DeckObjectsLayersController";
import {
  blockedInsertMessage,
  blockedOpenSlidesMessage,
  detectBakedInSlides,
  isDeckFileWritableOnDesktop,
  resolveBookmarkPosition,
  type PdfInsertBlockReason,
  type PdfJsInspectDoc,
  type PdfJsInspectPage,
} from "./pagesHelpers";
import { PinchPanGesture, type ClientPoint } from "./pinchPan";
import { SelectionController } from "./SelectionController";
import { DeckToolbar } from "./Toolbar";
import { ClosedDeckHistories, UndoStack } from "./UndoStack";
import {
  cancelActiveFingerPickups,
  getSharedInkCanvasPixels,
  inkModule,
  isFingerPickupActive,
  isPencilBusy,
  releaseStalePencil,
} from "./inkModule";
import {
  MAX_NEIGHBOUR_PDF_PIXELS,
  MAX_SHARP_PDF_PIXELS,
  MAX_ZOOMED_BASE_PDF_PIXELS,
  TOTAL_CANVAS_PIXEL_BUDGET,
  clampCanvasScale,
  computeScrollAnchor,
  computeSlideVisibleRect,
  computeVisibleSlideWindow,
  isMostlyInView,
  resolveScrollTopFromAnchor,
  type SlideOffset,
  setWindowGaps,
} from "./layout";

interface PdfRenderTask {
  promise: Promise<void>;
  cancel(): void;
}

interface PdfPageProxy extends PdfJsInspectPage {
  render(params: {
    canvasContext: CanvasRenderingContext2D;
    viewport: { width: number; height: number };
    transform?: number[];
  }): PdfRenderTask;
}

interface PdfDocumentProxy extends PdfJsInspectDoc {
  getPage(pageNumber: number): Promise<PdfPageProxy>;
  destroy(): Promise<void>;
}

interface PdfJsLib {
  OPS?: Record<string, number>;
  getDocument(params: { data: Uint8Array }): { promise: Promise<PdfDocumentProxy> };
}

interface SlideSlot {
  position: number;
  pageKey: number;
  size: SlideSize;
  wrapperEl: HTMLDivElement;
  cardEl: HTMLDivElement;
  cssHeight: number;
  cssScale: number;
  top: number;
}

interface MountedSlide {
  pageKey: number;
  pdfCanvas: HTMLCanvasElement;
  pdfTileCanvas: HTMLCanvasElement | null;
  inkHost: HTMLDivElement;
  surface: InkSurface;
  surfaceActive: boolean;
  isVisible: boolean;
  page: PdfPageProxy | null;
  renderTask: PdfRenderTask | null;
  tileRenderTask: PdfRenderTask | null;
  renderedScale: number;
  renderedTileKey: string;
  lastViewport: SlideRect | null | undefined;
}

type TimerKey =
  | "save"
  | "pdfInkIdle"
  | "scrollSettle"
  | "zoomCommit"
  | "bookmark"
  | "unlistedCheck"
  | "convertProgress";
type FileStatStamp = { mtime: number; size: number };
type ScrollAnchorState = { slide: number; pageKey: number; offsetRatio: number };
type RebuildNavigation =
  | { mode: "focus-key"; pageKey: number }
  | { mode: "preserve-anchor"; anchor: ScrollAnchorState };

export interface DeckViewBookmarkWithKey extends DeckViewBookmark {
  pageKey?: number;
}

export interface DeckViewHost {
  readonly storage: InkStorage;
  readonly saveCoordinator: InkSaveCoordinator;
  readonly pdfInkCoordinator?: PdfInkCoordinator;
  readonly activityLog?: ActivityLog;
  getSettings(): SlideInkSettings;
  updateSettings(updater: (settings: SlideInkSettings) => void): Promise<void>;
  getBookmark(key: string): DeckViewBookmarkWithKey | undefined;
  saveBookmark(key: string, bookmark: DeckViewBookmarkWithKey): void;
  openReportModal?(): void;
  presentDeckView?(view: DeckView): void;
}

export const UNLISTED_INK_CHECK_DELAY_MS = 20_000;

const ZOOM_COMMIT_DEBOUNCE_MS = 120;
const SCROLL_SETTLE_MS = 100;
const PDF_INK_IDLE_MS = 30_000;
const CONVERT_PROGRESS_DELAY_MS = 150;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4.0;
const SLIDE_GAP_PX = 16;
const SLIDE_HORIZONTAL_PADDING = 24;
const BUDGET_HEADROOM_PIXELS = 4_000_000;

const openDeckViews = new Set<DeckView>();
const closedDeckHistories = new ClosedDeckHistories();
const notifiedUnlistedDecks = new Set<string>();
const notifiedBlockedOpenDecks = new Set<string>();
const shownConversionWarnings = new Set<number>();

export function resetSessionDeckNoticesForTests(): void {
  notifiedUnlistedDecks.clear();
  notifiedBlockedOpenDecks.clear();
  shownConversionWarnings.clear();
}

export function clearDeckViewSessionState(): void {
  closedDeckHistories.clear();
  notifiedUnlistedDecks.clear();
  notifiedBlockedOpenDecks.clear();
  shownConversionWarnings.clear();
}

function sameNumberArray(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function hasAnyPageEntries(file: DeckPagesFile): boolean {
  return file.pages.length > 0 || (file.unreadable?.length ?? 0) > 0;
}

function clampZoom(value: number): number {
  return isFiniteNumber(value) ? clamp(value, MIN_ZOOM, MAX_ZOOM) : 1;
}

const asElement = (target: EventTarget | null): HTMLElement | null =>
  target && "closest" in target ? (target as HTMLElement) : null;

function isEditableTarget(eventTarget: EventTarget | null): boolean {
  const target = asElement(eventTarget);
  if (!target) return false;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}

function slideRectsNearlyEqual(a: SlideRect | null | undefined, b: SlideRect | null): boolean {
  if (a === undefined) return false;
  if (a === null || b === null) return a === b;
  return (
    Math.abs(a.x - b.x) < 1 &&
    Math.abs(a.y - b.y) < 1 &&
    Math.abs(a.width - b.width) < 1 &&
    Math.abs(a.height - b.height) < 1
  );
}

function cancelRenderTask(task: PdfRenderTask | null): null {
  if (task) {
    try {
      task.cancel();
    } catch {
      void 0;
    }
  }
  return null;
}

function matchesStat(recorded: FileStatStamp | null, stat: FileStatStamp | null | undefined): boolean {
  return Boolean(recorded && stat && recorded.mtime === stat.mtime && recorded.size === stat.size);
}

function sequentialOrder(count: number): number[] {
  return Array.from({ length: count }, (_, i) => i + 1);
}

function sourceExtension(sourcePath: string | null | undefined, pdfFile: TFile): string {
  return sourcePath ? sourcePath.slice(sourcePath.lastIndexOf(".") + 1) : pdfFile.extension;
}

function addMenuItems(
  menu: Menu,
  items: ReadonlyArray<{ title: string; icon: string; onClick: () => void }>,
): void {
  for (const entry of items) {
    menu.addItem((item) => item.setTitle(entry.title).setIcon(entry.icon).onClick(entry.onClick));
  }
}

export class DeckView extends FileView {
  readonly host: DeckViewHost;
  private readonly unsubscribeSaved: () => void;
  private toolbar: DeckToolbar | null = null;
  selectionController: SelectionController | null = null;
  objectsController: DeckObjectsLayersController | null = null;
  scrollerEl: HTMLDivElement | null = null;
  private stageEl: HTMLDivElement | null = null;
  private slidesEl: HTMLDivElement | null = null;
  private statusEl: HTMLDivElement | null = null;
  private exportActionEl: HTMLElement | null = null;

  private pdfDoc: PdfDocumentProxy | null = null;
  private deckFile: TFile | null = null;
  private deckFilePath: string | null = null;
  sourceFilePath: string | null = null;
  private waitingForPdfPath: string | null = null;
  private deckId: string | null = null;

  private embeddedPageStyle: PageStyle | null = null;
  private loadedPdfHash: string | null = null;
  private deckPages: DeckPagesFile = createEmptyDeckPages();
  private basePageCount = 0;
  private pdfBlockedReason: PdfInsertBlockReason | null = null;
  private ownPdfWriteStat: FileStatStamp | null = null;
  private ownPagesWriteStat: FileStatStamp | null = null;
  private writingOwnPdf = false;
  private addPageRowEl: HTMLDivElement | null = null;
  private addPageBtnEl: HTMLButtonElement | null = null;
  private addPageChain: Promise<void> = Promise.resolve();
  private addPageInFlight = 0;
  private inkIdleWaiters: Array<() => void> = [];
  private unlistedNotice: Notice | null = null;

  private slots: SlideSlot[] = [];
  readonly slotByKey = new Map<number, SlideSlot>();
  readonly mounted = new Map<number, MountedSlide>();
  readonly slideInks = new Map<number, SlideInk>();
  undoStack = new UndoStack();
  private readonly timers = new Map<TimerKey, number>();

  private windowEvents: Component | null = null;
  private loadSession = 0;
  private zoom = 1;
  private baseContentWidth = 720;
  private currentSlide = 1;
  private focusedPageKey: number | null = null;
  private pendingBookmark: DeckViewBookmarkWithKey | null = null;

  private isInkActive = false;
  private presenting = false;
  private onPresentationDetached: (() => void) | null = null;
  private lastScrollTop = 0;
  private lastScrollLeft = 0;
  private deferredSyncNeeded = false;
  private deferredRescaleNeeded = false;
  private pendingDeckReload = false;
  private pendingPagesMerge = false;
  private reloadingDeck = false;
  private pdfInkDirty = false;
  private hadLocalInkChange = false;
  private hadLocalPagesChange = false;
  private localInkEditGen = 0;
  private unsavedSince: number | null = null;
  private scrollRafId: number | null = null;

  private pinchPan: PinchPanGesture | null = null;
  private previewZoom: number | null = null;

  private resizeObserver: ResizeObserver | null = null;
  private lastObservedWidth = 0;

  constructor(leaf: WorkspaceLeaf, host: DeckViewHost) {
    super(leaf);
    this.host = host;
    this.icon = "pen-tool";
    this.allowNoFile = false;

    this.scope = new Scope(this.app.scope);
    this.registerScopedHotkeys(this.scope);

    this.unsubscribeSaved = this.host.saveCoordinator.subscribe((event) =>
      this.handleSlideSaved(event),
    );
  }

  markSlideDirty(ink: SlideInk): void {
    if (this.deckId && this.deckFile) {
      this.host.saveCoordinator.markDirty(
        this.deckId,
        this.deckFile.path,
        ink,
        this.sourceFilePath ?? undefined,
      );
    }
  }

  getSlideVisibleRect(pageKey: number): SlideRect | null {
    const slot = this.slotByKey.get(pageKey);
    return slot
      ? this.computeTargetViewportForSlot(slot, Math.max(1, this.viewWindow.devicePixelRatio || 1))
      : null;
  }

  private setTimer(key: TimerKey, ms: number, fn: () => void): void {
    this.clearTimer(key);
    this.timers.set(
      key,
      window.setTimeout(() => {
        this.timers.delete(key);
        fn();
      }, ms),
    );
  }

  private clearTimer(key: TimerKey): void {
    window.clearTimeout(this.timers.get(key));
    this.timers.delete(key);
  }

  private readonly hasSlideContent = (key: number): boolean =>
    slideHasContent(this.slideInks.get(key));

  private isDeckBusy(): boolean {
    return this.isInkActive || this.presenting || this.addPageInFlight > 0;
  }

  private effectiveBasePages(): number {
    return this.basePageCount > 0
      ? this.basePageCount
      : this.slots.filter((slot) => !isInsertedPageKey(slot.pageKey)).length;
  }

  private syncMountedInk(pageKey: number, ink: SlideInk, prevInk?: SlideInk): void {
    const mounted = this.mounted.get(pageKey);
    if (!mounted?.surfaceActive) return;
    if (!prevInk || !strokeListsHaveSameIds(prevInk.strokes, ink.strokes)) {
      mounted.surface.setStrokes(ink.strokes);
    }
    if (!prevInk || !objectListsHaveSameIds(prevInk.objects, ink.objects)) {
      mounted.surface.setObjects?.(ink.objects ?? []);
    }
  }

  getViewType(): string {
    return DECK_VIEW_TYPE;
  }

  getDisplayText(): string {
    return this.file ? this.file.basename : "Slide Ink";
  }

  canAcceptExtension(extension: string): boolean {
    const ext = extension.toLowerCase();
    return ext === "pdf" || isConvertibleExtension(ext);
  }

  getState(): Record<string, unknown> {
    return { ...super.getState(), ...this.currentBookmark() };
  }

  async setState(state: unknown, result: ViewStateResult): Promise<void> {
    if (typeof state === "object" && state !== null) {
      const s = state as Record<string, unknown>;
      const slide = isFiniteNumber(s.slide) ? s.slide : undefined;
      const pageKey =
        typeof s.pageKey === "number" && Number.isSafeInteger(s.pageKey) && s.pageKey >= 1
          ? s.pageKey
          : undefined;
      const scrollRatio = isFiniteNumber(s.scrollRatio) ? s.scrollRatio : 0;
      const zoom = isFiniteNumber(s.zoom) ? clampZoom(s.zoom) : 1;
      if (slide !== undefined || pageKey !== undefined || zoom !== 1) {
        this.pendingBookmark = { slide: slide ?? 1, pageKey, scrollRatio, zoom };
      }
    }
    await super.setState(state, result);
  }

  onPaneMenu(menu: Menu, source: string): void {
    super.onPaneMenu(menu, source);
    if (!this.hasLoadedDeck()) return;
    menu.addSeparator();
    addMenuItems(menu, [
      {
        title: `Add slide before ${this.currentSlide}`,
        icon: "arrow-up",
        onClick: () => void this.insertSlideBeforeCurrent(),
      },
      {
        title: `Add slide after ${this.currentSlide}`,
        icon: "arrow-down",
        onClick: () => void this.insertSlideAfterCurrent(),
      },
    ]);
  }

  async onOpen(): Promise<void> {
    openDeckViews.add(this);
    if (typeof this.addAction === "function") {
      const actions = [
        ["presentation", "Present deck", "present-deck", true, () => this.host.presentDeckView?.(this)],
        [
          "share",
          "Export deck with ink",
          "export-deck",
          true,
          (e: MouseEvent) => this.openExportMenu(e),
        ],
        [
          "message-square",
          "Report a problem or send feedback",
          "report-feedback",
          false,
          () => this.host.openReportModal?.(),
        ],
      ] as const;
      for (const [icon, title, action, header, onClick] of actions) {
        const node = this.addAction(icon, title, onClick);
        node.dataset.action = action;
        if (header) node.addClass("slide-ink-header-action");
        if (action === "export-deck") this.exportActionEl = node;
      }
    }
    this.contentEl.empty();
    this.contentEl.addClass("slide-ink-view");

    const pickStyle = (s: ToolStyle): ToolStyle => ({
      color: s.color,
      width: s.width,
      opacity: s.opacity,
    });
    this.toolbar = new DeckToolbar(this.contentEl, this.buildToolbarState(), {
      onSelectPen: (index) => this.selectPen(index),
      onUpdatePen: (index, style) => {
        if (index < 0 || index > 2) return;
        this.updateToolSettings((s) => {
          const p = s.penPresets[index];
          if (p) Object.assign(p, pickStyle(style));
        });
      },
      onSelectPencil: () => this.selectTool("pencil", true),
      onUpdatePencil: (style) =>
        this.updateToolSettings((s) => {
          s.pencil = pickStyle(style);
        }),
      onSelectHighlighter: () => this.selectTool("highlighter", true),
      onUpdateHighlighter: (style) =>
        this.updateToolSettings((s) => {
          s.highlighter = pickStyle(style);
        }),
      onSelectEraser: () => this.selectTool("eraser", true),
      onSelectSelect: () => this.selectTool("select"),
      onSelectText: () => this.selectTool("text"),
      onInsertSystemImage: () => this.objectsController?.openSystemImagePicker(),
      onInsertVaultImage: () => this.objectsController?.openVaultImagePicker(),
      onInsertSlideBefore: () => void this.insertSlideBeforeCurrent(),
      onInsertSlideAfter: () => void this.insertSlideAfterCurrent(),
      onToggleLayers: (anchorEl) =>
        this.objectsController?.toggleLayersPanel(anchorEl ?? this.toolbar?.getLayersAnchorEl()),
      onUndo: () => this.undo(),
      onRedo: () => this.redo(),
    });

    this.selectionController = new SelectionController(this);
    this.objectsController = new DeckObjectsLayersController(this);

    const slides = el("div", { class: "slide-ink-slides" });
    const status = el("div", { class: "slide-ink-status", hidden: true });
    const addPageBtn = el(
      "button",
      {
        class: "slide-ink-add-page-btn slide-ink-touch-btn",
        data: { action: "add-page", testid: "add-page-btn" },
        on: { click: () => void this.addPage() },
      },
      el("span", { class: "slide-ink-add-page-icon", icon: "plus" }),
      el("span", { text: "Add slide" }),
    );
    const addPageRow = el("div", { class: "slide-ink-add-page-row", hidden: true }, addPageBtn);
    const stage = el("div", { class: "slide-ink-stage" }, slides, addPageRow);
    const scroller = el("div", { class: "slide-ink-scroller" }, status, stage);

    this.scrollerEl = scroller;
    this.stageEl = stage;
    this.slidesEl = slides;
    this.statusEl = status;
    this.addPageRowEl = addPageRow;
    this.addPageBtnEl = addPageBtn;
    this.contentEl.appendChild(scroller);

    this.pinchPan = new PinchPanGesture({
      scroller,
      content: slides,
      getZoom: () => this.zoom,
      clampZoom,
      commitZoom: (zoom, from, to) => this.commitZoomAtClientPoint(zoom, from, to),
    });

    this.registerDomEvent(scroller, "scroll", () => this.onScroll(), { passive: true });
    this.registerDomEvent(scroller, "wheel", (e) => this.onWheel(e), { passive: false });
    this.registerDomEvent(scroller, "touchstart", (e) => this.onTouchStart(e), {
      passive: false,
      capture: true,
    });
    this.registerDomEvent(scroller, "touchmove", (e) => this.onTouchMove(e), {
      passive: false,
      capture: true,
    });
    const onTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2) this.pinchPan?.end(performance.now());
    };
    this.registerDomEvent(scroller, "touchend", onTouchEnd, { passive: true, capture: true });
    this.registerDomEvent(scroller, "touchcancel", onTouchEnd, { passive: true, capture: true });
    this.registerDomEvent(scroller, "dragover", (event) => {
      const dt = event.dataTransfer;
      if (dt && (dt.types.includes("Files") || dt.types.includes("text/plain"))) {
        event.preventDefault();
      }
    });
    this.registerDomEvent(scroller, "click", (event) => {
      const pageKey = this.pageKeyFromTarget(event.target);
      if (pageKey !== undefined) this.focusSlide(pageKey);
    });
    this.registerDomEvent(scroller, "drop", (event) => {
      const slide = this.pageKeyFromTarget(event.target) ?? this.slotNearClientY(event.clientY)?.pageKey;
      this.objectsController?.handleDrop(event, slide);
    });
    this.listenToWindow();
    this.register(
      this.contentEl.onWindowMigrated(() => {
        this.toolbar?.followWindow();
        this.objectsController?.followWindow();
        this.listenToWindow();
      }),
    );

    this.resizeObserver = new ResizeObserver(() => {
      setWindowGaps(this.contentEl);
      this.onContainerResize();
    });
    this.resizeObserver.observe(scroller);
    this.resizeObserver.observe(this.toolbar.rootEl);

    const onVaultChange = (file: TAbstractFile) => this.handleVaultFileChange(file);
    this.registerEvent(this.app.vault.on("create", onVaultChange));
    this.registerEvent(this.app.vault.on("modify", onVaultChange));
    this.registerEvent(this.app.vault.on("rename", onVaultChange));
  }

  private get viewWindow(): Window {
    return this.contentEl.ownerDocument.defaultView ?? window;
  }

  private listenToWindow(): void {
    if (this.windowEvents) this.removeChild(this.windowEvents);
    const events = this.addChild(new Component());
    this.windowEvents = events;
    const doc = this.contentEl.ownerDocument;
    const flushAndBackgroundSync = () => {
      void this.flushPendingSaves().then(() => this.triggerPdfInkSync("background"));
    };
    events.registerDomEvent(doc, "paste", (event) => {
      if (isEditableTarget(event.target) || this.app.workspace.getActiveViewOfType(DeckView) !== this) return;
      this.objectsController?.handlePaste(event);
    });
    events.registerDomEvent(doc, "visibilitychange", () => {
      if (doc.visibilityState === "hidden") flushAndBackgroundSync();
    });
    events.registerDomEvent(this.viewWindow, "pagehide", flushAndBackgroundSync);
    events.registerDomEvent(this.viewWindow, "resize", () => setWindowGaps(this.contentEl));
  }

  private onScroll(): void {
    if (!this.scrollerEl) return;
    if (this.isInkActive) {
      if (
        this.scrollerEl.scrollTop !== this.lastScrollTop ||
        this.scrollerEl.scrollLeft !== this.lastScrollLeft
      ) {
        this.scrollerEl.scrollTop = this.lastScrollTop;
        this.scrollerEl.scrollLeft = this.lastScrollLeft;
      }
      return;
    }
    this.lastScrollTop = this.scrollerEl.scrollTop;
    this.lastScrollLeft = this.scrollerEl.scrollLeft;
    if (this.scrollRafId !== null) return;
    this.scrollRafId = window.requestAnimationFrame(() => {
      this.scrollRafId = null;
      if (!this.scrollerEl || this.slots.length === 0) return;
      if (this.isInkActive) {
        this.deferredSyncNeeded = true;
        return;
      }
      this.syncVisibleSlides(false);
      this.objectsController?.syncEditorLayout();
      this.setTimer("scrollSettle", SCROLL_SETTLE_MS, () => {
        if (this.isInkActive) this.deferredRescaleNeeded = true;
        else this.refreshVisibleViewportsAndTiles();
      });
      this.scheduleBookmarkSave();
    });
  }

  async onLoadFile(file: TFile): Promise<void> {
    const session = ++this.loadSession;
    await this.teardownCurrentDeck();
    if (session !== this.loadSession) return;

    this.waitingForPdfPath = null;
    this.sourceFilePath = null;
    this.deckFile = null;

    const ext = file.extension.toLowerCase();
    if (ext === "pptx") {
      this.sourceFilePath = file.path;
      await this.loadPptxSource(file, session);
      return;
    }

    if (isConvertibleExtension(ext)) {
      this.sourceFilePath = file.path;
      const convertedPath = normalizePath(convertedPdfPathForSource(file.path));
      const existing = this.app.vault.getAbstractFileByPath(convertedPath);
      if (existing instanceof TFile) {
        await this.loadPdfDeck(existing, file.path, session);
      } else {
        this.waitingForPdfPath = convertedPath;
        this.showStatusMessage(
          "Save as PowerPoint or PDF",
          `Slide Ink opens .pptx files directly, not .${ext} files. Save "${file.name}" as .pptx or export a PDF, then open that.`,
        );
      }
      return;
    }

    if (ext === "pdf") {
      await this.loadPdfDeck(file, undefined, session);
      return;
    }

    this.showStatusMessage("Unsupported file", `Slide Ink cannot display "${file.name}".`);
  }

  async onUnloadFile(_file: TFile): Promise<void> {
    this.loadSession++;
    this.persistCurrentBookmark();
    await this.teardownCurrentDeck();
  }

  async onRename(file: TFile): Promise<void> {
    await super.onRename(file);
    if (!this.deckId || !this.deckFile) return;
    const oldDeckPath = this.deckFilePath ?? this.deckFile.path;
    const nextDeckPath =
      file.extension.toLowerCase() === "pdf"
        ? file.path
        : normalizePath(convertedPdfPathForSource(file.path));
    const nextSource = isConvertibleExtension(file.extension) ? file.path : undefined;
    this.deckFilePath = nextDeckPath;
    if (nextSource) this.sourceFilePath = nextSource;
    await this.host.storage.renameDeckPath(this.deckId, oldDeckPath, nextDeckPath, nextSource);
  }

  async onClose(): Promise<void> {
    openDeckViews.delete(this);
    this.loadSession++;
    this.persistCurrentBookmark();
    await this.teardownCurrentDeck();
    this.unsubscribeSaved();

    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.selectionController?.destroy();
    this.selectionController = null;
    this.objectsController?.destroy();
    this.objectsController = null;
    this.toolbar?.destroy();
    this.toolbar = null;
    this.contentEl.empty();
  }

  getDeckFile(): TFile | null {
    return this.deckFile;
  }

  getDeckId(): string | null {
    return this.deckId;
  }

  getCurrentSlide(): number {
    return this.currentSlide;
  }

  getCurrentPageKey(): number {
    return this.slots[this.currentSlide - 1]?.pageKey ?? 1;
  }

  getPageOrder(): number[] {
    return this.slots.map((slot) => slot.pageKey);
  }

  isPresenting(): boolean {
    return this.presenting;
  }

  beginPresentation(onDetached?: () => void): PresentationDeckContext | null {
    this.objectsController?.finishActiveTextEdit();
    const deck = this.getPresentationDeck(true);
    if (!deck) return null;
    this.selectionController?.clearSelection();
    this.presenting = true;
    this.onPresentationDetached = onDetached ?? null;
    return deck;
  }

  getPresentationDeck(includeImages = false): PresentationDeckContext | null {
    if (!this.pdfDoc || !this.deckFile || !this.deckId || this.slots.length === 0) {
      return null;
    }
    const deckFile = this.deckFile;
    const initialPath = this.deckFilePath ?? deckFile.path;
    const presentationImages =
      includeImages && this.objectsController
        ? this.objectsController.createImageProvider(this.deckId)
        : null;
    return {
      pdfDoc: this.pdfDoc,
      deckFile,
      deckPath: initialPath,
      deckId: this.deckId,
      sourceFilePath: this.sourceFilePath ?? undefined,
      hostDoc: this.contentEl.ownerDocument,
      slideSizes: this.slots.map((slot) => ({ ...slot.size })),
      pageOrder: this.slots.map((slot) => slot.pageKey),
      basePageCount: this.effectiveBasePages(),
      slideInks: new Map(this.slideInks),
      layers: this.objectsController?.getLayers() ?? [],
      activeLayerId: this.objectsController?.getActiveLayerId(),
      imageProvider: presentationImages ?? undefined,
      disposeImageProvider: presentationImages ? () => presentationImages.dispose() : undefined,
      startSlide: this.currentSlide,
      hadLocalInkChange: this.hadLocalInkChange,
      hadLocalPagesChange: this.hadLocalPagesChange,
      deckPages: this.deckPages,
    };
  }

  returnFromPresentation(
    lastSlide: number,
    updatedInks: ReadonlyMap<number, SlideInk>,
    inkChanged: boolean,
    lastPageKey?: number,
  ): void {
    this.presenting = false;
    this.onPresentationDetached = null;
    for (const [pageKey, ink] of updatedInks) {
      const current = this.slideInks.get(pageKey);
      const merged = current ? mergeSlideInk(current, ink) : ink;
      this.slideInks.set(pageKey, merged);
      this.syncMountedInk(pageKey, merged);
    }
    if (this.scrollerEl && this.slots.length > 0) {
      const clamped = clamp(Math.floor(lastSlide), 1, this.slots.length);
      const slot =
        (lastPageKey !== undefined ? this.slotByKey.get(lastPageKey) : undefined) ??
        this.slots[clamped - 1];
      if (slot) {
        this.scrollToSlotTop(slot);
        this.persistCurrentBookmark();
      }
    }
    if (inkChanged) this.markLocalChange("ink");
    else if (this.pdfInkDirty) this.schedulePdfInkIdleSync();
    this.applyToolToMounted();
    this.syncToolbar();
    this.flushDeferredExternalChanges();
  }

  async flushPendingSaves(): Promise<void> {
    this.unsavedSince = null;
    this.clearTimer("save");
    if (this.deckId) await this.host.saveCoordinator.flushDeck(this.deckId);
  }

  private openExportMenu(event: MouseEvent): void {
    if (isExportInProgress()) {
      new Notice("An export is already in progress.");
      return;
    }
    const menu = new Menu();
    addMenuItems(menu, [
      {
        title: "PDF with ink",
        icon: "file-text",
        onClick: () =>
          void this.exportToPdf().catch((error) => {
            new Notice(`Could not export PDF: ${errorMessage(error)}`);
          }),
      },
      {
        title: "PowerPoint with ink",
        icon: "presentation",
        onClick: () =>
          void this.exportToPptx().catch((error) => {
            if (error instanceof Error && error.name === "PptxExportError") return;
            new Notice(`Could not export PowerPoint: ${errorMessage(error)}`);
          }),
      },
    ]);

    if (event.clientX !== 0 || event.clientY !== 0) {
      menu.showAtMouseEvent(event);
    } else if (this.exportActionEl) {
      const rect = this.exportActionEl.getBoundingClientRect();
      menu.showAtPosition({ x: rect.left, y: rect.bottom });
    }
  }

  private async runDeckExport<T>(
    run: (ctx: {
      app: DeckView["app"];
      pdfFile: TFile;
      storage: InkStorage;
      saveCoordinator: InkSaveCoordinator;
      deckId: string;
      sourcePath?: string;
      extraInk: Map<number, SlideInk>;
      slideCount: number;
      activityLog?: ActivityLog;
    }) => Promise<T | null>,
  ): Promise<T | null> {
    if (!this.deckFile || !this.deckId) {
      new Notice("Open a converted PDF deck in Slide Ink before exporting.");
      return null;
    }
    const setBusy = (busy: boolean) => {
      this.exportActionEl?.classList.toggle("is-disabled", busy);
      this.exportActionEl?.setAttribute("aria-busy", String(busy));
    };
    setBusy(true);
    try {
      await this.flushPendingSaves();
      return await run({
        app: this.app,
        pdfFile: this.deckFile,
        storage: this.host.storage,
        saveCoordinator: this.host.saveCoordinator,
        deckId: this.deckId,
        sourcePath: this.sourceFilePath ?? undefined,
        extraInk: this.slideInks,
        slideCount: this.slots.length,
        activityLog: this.host.activityLog,
      });
    } finally {
      setBusy(false);
    }
  }

  exportToPdf(): Promise<TFile | null> {
    return this.runDeckExport((ctx) => exportDeckPdfToVault(ctx));
  }

  exportToPptx(): Promise<ExportDeckPptxVaultResult | null> {
    return this.runDeckExport((ctx) => exportDeckPptxToVault(ctx));
  }

  private handleSlideSaved(event: SlideSavedEvent): void {
    if (!this.deckId || event.deckId !== this.deckId) return;
    const current = this.slideInks.get(event.slide);
    if (!current) {
      this.slideInks.set(event.slide, event.savedInk);
      this.syncMountedInk(event.slide, event.savedInk);
      return;
    }
    const merged = mergeSlideInk(current, event.savedInk);
    if (!slideInkEquals(current, merged)) this.slideInks.set(event.slide, merged);
    this.syncMountedInk(event.slide, merged, current);
  }

  private registerScopedHotkeys(scope: Scope): void {
    const on = (mods: Modifier[], key: string, fn: () => void, needSel = false) => {
      scope.register(mods, key, (event) => {
        if (isEditableTarget(event.target)) return;
        if (needSel && !this.selectionController?.hasSelection()) return;
        event.preventDefault();
        fn();
        return false;
      });
    };

    for (let i = 0; i < 3; i++) on([], String(i + 1), () => this.selectPen(i));
    for (const [key, tool, clearSel] of [
      ["p", "pencil", true],
      ["h", "highlighter", true],
      ["e", "eraser", true],
      ["s", "select", false],
      ["t", "text", false],
    ] as const) {
      on([], key, () => this.selectTool(tool, clearSel));
    }

    on([], "l", () => this.objectsController?.toggleLayersPanel(this.toolbar?.getLayersAnchorEl()));
    on(["Mod"], "z", () => this.undo());
    on(["Mod", "Shift"], "z", () => this.redo());
    on(["Mod"], "y", () => this.redo());
    for (const [key, factor] of [
      ["=", 1.25],
      ["+", 1.25],
      ["-", 0.8],
    ] as const) {
      on(["Mod"], key, () => this.setZoomCentered(clampZoom(this.zoom * factor)));
    }
    on(["Mod"], "0", () => this.setZoomCentered(1));
    on([], "PageDown", () => this.jumpSlide(1));
    on([], "PageUp", () => this.jumpSlide(-1));

    const sel = () => this.selectionController;
    for (const [key, delta] of [
      ["ArrowDown", 1],
      ["ArrowUp", -1],
    ] as const) {
      on([], key, () => (sel()?.hasSelection() ? sel()!.nudgeSelection(0, delta) : this.jumpSlide(delta)));
    }
    for (const [mods, key, method] of [
      [[], "Backspace", "deleteSelection"],
      [[], "Delete", "deleteSelection"],
      [[], "Escape", "clearSelection"],
      [["Mod"], "d", "duplicateSelection"],
      [["Mod"], "g", "groupSelection"],
      [["Mod", "Shift"], "g", "ungroupSelection"],
    ] as const) {
      on([...mods], key, () => sel()?.[method](), true);
    }
    for (const [mods, key, dx, dy] of [
      [[], "ArrowLeft", -1, 0],
      [[], "ArrowRight", 1, 0],
      [["Shift"], "ArrowLeft", -10, 0],
      [["Shift"], "ArrowRight", 10, 0],
      [["Shift"], "ArrowUp", 0, -10],
      [["Shift"], "ArrowDown", 0, 10],
    ] as const) {
      on([...mods], key, () => sel()?.nudgeSelection(dx, dy), true);
    }
    scope.register([], "Enter", (event) => {
      if (isEditableTarget(event.target) || !sel()?.hasSelection()) return;
      if (sel()!.editSelectedTextBox()) {
        event.preventDefault();
        return false;
      }
      return;
    });
  }

  private markLocalChange(kind: "ink" | "pages"): void {
    if (kind === "ink") this.hadLocalInkChange = true;
    else this.hadLocalPagesChange = true;
    this.pdfInkDirty = true;
    this.localInkEditGen++;
    this.schedulePdfInkIdleSync();
  }

  private flushDeferredExternalChanges(): void {
    if (this.isDeckBusy()) return;
    if (this.pendingDeckReload) {
      this.pendingDeckReload = false;
      this.pendingPagesMerge = false;
      void this.reloadOpenPdfIfChanged();
      return;
    }
    if (this.pendingPagesMerge) {
      this.pendingPagesMerge = false;
      void this.handleExternalPagesChange();
    }
  }

  private schedulePdfInkIdleSync(): void {
    this.clearTimer("pdfInkIdle");
    if (!this.host.pdfInkCoordinator || !this.deckFile || !this.deckId || this.isInkActive) return;
    this.setTimer("pdfInkIdle", PDF_INK_IDLE_MS, () => {
      if (this.isInkActive || isPencilBusy()) {
        this.schedulePdfInkIdleSync();
        return;
      }
      void this.triggerPdfInkSync("idle");
    });
  }

  private buildPdfSyncRequest(trigger: PdfInkSyncTrigger) {
    if (!this.deckFile || !this.deckId) return null;
    return {
      pdfPath: this.deckFile.path,
      deckId: this.deckId,
      expectedOriginalHash: this.loadedPdfHash ?? undefined,
      extraInk: new Map(this.slideInks),
      extraPages: this.deckPages,
      sourcePath: this.sourceFilePath ?? undefined,
      hadLocalInkChange: this.hadLocalInkChange,
      hadLocalPagesChange: this.hadLocalPagesChange,
      trigger,
    };
  }

  async triggerPdfInkSync(trigger: PdfInkSyncTrigger): Promise<SyncDeckInkOutcome | null> {
    const request = this.host.pdfInkCoordinator ? this.buildPdfSyncRequest(trigger) : null;
    if (!request) return null;
    if (this.isInkActive || isPencilBusy()) return { status: "skipped", reason: "busy" };
    this.clearTimer("pdfInkIdle");
    const editGen = this.localInkEditGen;
    const outcome = await this.host.pdfInkCoordinator!.scheduleSync(request);
    if (this.deckId === request.deckId && this.localInkEditGen === editGen) {
      if (!isTemporarySyncOutcome(outcome)) {
        this.pdfInkDirty = false;
        this.hadLocalInkChange = false;
        this.hadLocalPagesChange = false;
      } else {
        this.pdfInkDirty = true;
      }
    }
    return outcome;
  }

  private async teardownCurrentDeck(skipPdfInkSync = false): Promise<void> {
    this.timers.forEach((id) => window.clearTimeout(id));
    this.timers.clear();
    this.unlistedNotice?.hide();
    this.unlistedNotice = null;
    if (this.scrollRafId !== null) {
      window.cancelAnimationFrame(this.scrollRafId);
      this.scrollRafId = null;
    }

    this.objectsController?.resetForDeck();

    const closingSync =
      !skipPdfInkSync && this.host.pdfInkCoordinator ? this.buildPdfSyncRequest("close") : null;

    await this.flushPendingSaves();

    this.selectionController?.clearSelection();
    for (const pageKey of this.mounted.keys()) this.unmountSlide(pageKey);
    this.mounted.clear();
    this.slots = [];
    this.slotByKey.clear();
    this.slideInks.clear();
    if (this.deckId) closedDeckHistories.keep(this.deckId, this.undoStack);
    this.undoStack = new UndoStack();
    this.isInkActive = false;
    this.pdfInkDirty = false;
    this.hadLocalInkChange = false;
    this.hadLocalPagesChange = false;
    this.localInkEditGen = 0;
    this.deferredSyncNeeded = false;
    this.deferredRescaleNeeded = false;
    this.pendingDeckReload = false;
    this.pendingPagesMerge = false;
    this.previewZoom = null;

    this.cancelPinchPan();
    if (this.slidesEl) {
      this.slidesEl.style.transform = "";
      this.slidesEl.replaceChildren();
    }
    if (this.pdfDoc) {
      const oldDoc = this.pdfDoc;
      this.pdfDoc = null;
      if (this.presenting) {
        const detachCb = this.onPresentationDetached;
        this.presenting = false;
        this.onPresentationDetached = null;
        detachCb?.();
      } else {
        await oldDoc.destroy().catch(() => undefined);
      }
    }
    this.deckId = null;
    this.deckFile = null;
    this.deckFilePath = null;
    this.embeddedPageStyle = null;
    this.loadedPdfHash = null;
    this.focusedPageKey = null;
    this.deckPages = createEmptyDeckPages();
    this.basePageCount = 0;
    this.pdfBlockedReason = null;
    this.ownPdfWriteStat = null;
    this.ownPagesWriteStat = null;
    this.writingOwnPdf = false;
    for (const resolve of this.inkIdleWaiters.splice(0)) resolve();
    this.updateAddPageButton();
    this.syncToolbar();

    if (closingSync) void this.host.pdfInkCoordinator?.scheduleSync(closingSync);
  }

  private showStatusMessage(
    heading: string,
    detail: string,
    action?: { text: string; onClick: () => void; testid?: string; action?: string },
  ): HTMLParagraphElement | null {
    if (!this.statusEl || !this.stageEl) return null;
    this.statusEl.hidden = false;
    this.stageEl.hidden = true;
    if (this.addPageRowEl) this.addPageRowEl.hidden = true;
    this.statusEl.empty();
    const doc = this.contentEl.ownerDocument;
    const detailEl = el("p", { doc, text: detail });
    const actionsEl = action
      ? el(
          "div",
          { doc, class: "slide-ink-status-actions" },
          el("button", {
            doc,
            text: action.text,
            class: "mod-cta slide-ink-touch-btn",
            data: {
              ...(action.action ? { action: action.action } : {}),
              ...(action.testid ? { testid: action.testid } : {}),
            },
            on: { click: action.onClick },
          }),
        )
      : null;
    this.statusEl.appendChild(
      el("div", { doc, class: "slide-ink-status-card" }, el("h3", { doc, text: heading }), detailEl, actionsEl),
    );
    this.syncToolbar();
    return detailEl;
  }

  private async loadPptxSource(sourceFile: TFile, session: number): Promise<void> {
    const stale = () => session !== this.loadSession;
    let latestProgress: { done: number; total: number } | null = null;
    let progressDetailEl: HTMLParagraphElement | null = null;

    const formatProgress = (done: number, total: number): string =>
      total > 0 ? `Slide ${done} of ${total}` : "Preparing slides...";

    this.setTimer("convertProgress", CONVERT_PROGRESS_DELAY_MS, () => {
      if (stale()) return;
      const detail = latestProgress
        ? formatProgress(latestProgress.done, latestProgress.total)
        : "Preparing slides...";
      progressDetailEl = this.showStatusMessage(`Converting ${sourceFile.name}`, detail);
    });

    try {
      const result = await openConvertedDeck(
        this.app,
        sourceFile,
        (done, total) => {
          latestProgress = { done, total };
          if (progressDetailEl && !stale()) {
            progressDetailEl.textContent = formatProgress(done, total);
          }
        },
        {
          pdfInkCoordinator: this.host.pdfInkCoordinator,
          storage: this.host.storage,
          saveCoordinator: this.host.saveCoordinator,
          activityLog: this.host.activityLog,
        },
      );
      this.clearTimer("convertProgress");
      if (stale()) return;

      if (
        result.warnings.length > 0 &&
        (result.conversionId === undefined || !shownConversionWarnings.has(result.conversionId))
      ) {
        if (result.conversionId !== undefined) shownConversionWarnings.add(result.conversionId);
        const noticeText = formatConvertWarningsNotice(result.warnings);
        if (noticeText) new Notice(noticeText, 7000);
      }
      if (result.keptCopyPath) new Notice(formatKeptCopyNotice(result.keptCopyPath), 9000);

      await this.loadPdfDeck(result.pdfFile, sourceFile.path, session);
    } catch (error) {
      this.clearTimer("convertProgress");
      if (stale()) return;
      let heading = "Could not convert PowerPoint file";
      if (error instanceof ConvertSourceError) {
        if (error.code === "password") heading = "Cannot open password-protected file";
        else if (error.code === "damaged") heading = "Could not open PowerPoint file";
      }
      this.showStatusMessage(heading, errorMessage(error), {
        text: "Try again",
        action: "retry-convert",
        testid: "retry-convert-btn",
        onClick: () => void this.onLoadFile(sourceFile),
      });
    }
  }

  async reloadConvertedDeck(pdfFile: TFile, sourcePath: string): Promise<void> {
    this.sourceFilePath = sourcePath;
    await this.reloadDeck(pdfFile, this.currentBookmark(), sourcePath);
  }

  private hideStatusMessage(): void {
    if (this.statusEl) {
      this.statusEl.hidden = true;
      this.statusEl.empty();
    }
    if (this.stageEl) this.stageEl.hidden = false;
  }

  private async loadPdfDeck(
    pdfFile: TFile,
    sourcePath: string | undefined,
    session: number,
  ): Promise<void> {
    const stale = () => session !== this.loadSession;
    const loadStart = performance.now();
    this.showStatusMessage("Loading deck...", pdfFile.name);

    await this.host.pdfInkCoordinator?.recoverPath(pdfFile.path);
    if (stale()) return;

    let pdfBytes: ArrayBuffer;
    try {
      pdfBytes = await this.app.vault.readBinary(pdfFile);
    } catch (error) {
      this.host.activityLog?.recordError(error, "plugin");
      this.showStatusMessage("Could not read PDF", errorMessage(error));
      return;
    }
    if (stale()) return;

    let rawDiskBytes: Uint8Array = new Uint8Array(pdfBytes);
    let activePdfBytes: Uint8Array = extractOriginalPdfBytes(rawDiskBytes).originalBytes;
    let preparedPdfBytes: Uint8Array = await preparePdfBytesForReading(rawDiskBytes);
    let needsPagesWriteOnOpen = false;
    if (stale()) return;
    const resolution = await this.host.storage.resolveDeck(pdfFile.path, activePdfBytes, sourcePath);
    if (stale()) return;

    let deckId = resolution.deckId;
    if (resolution.matchedBy === "duplicate" && resolution.duplicateOfPath) {
      const choice = await this.promptDuplicateDeck(resolution.duplicateOfPath);
      if (stale()) return;
      if (choice === "separate") {
        await this.host.saveCoordinator.flushDeck(deckId);
        if (stale()) return;
        const embeddedBeforeFork = hasEmbeddedSlides(rawDiskBytes)
          ? await readEmbeddedDeckPages(rawDiskBytes)
          : createEmptyDeckPages();
        if (stale()) return;
        const rewritten = rewriteDeckRecordId(activePdfBytes);
        const rewrittenHash = await computePdfSha256Hex(rewritten.bytes);
        if (stale()) return;
        const copied = await this.host.storage.carryInkOver(
          deckId,
          rewritten.deckId,
          pdfFile.path,
          sourcePath,
        );
        if (stale()) return;
        if (hasAnyPageEntries(embeddedBeforeFork)) {
          const forkedPages = await this.host.storage.loadDeckPages(rewritten.deckId);
          await this.savePagesIfChanged(
            rewritten.deckId,
            pdfFile.path,
            mergeDeckPages(forkedPages, embeddedBeforeFork),
            forkedPages,
            { sourcePath },
          );
          if (stale()) return;
        }
        const prevHash = this.loadedPdfHash;
        this.writingOwnPdf = true;
        this.loadedPdfHash = rewrittenHash;
        try {
          await this.app.vault.modifyBinary(pdfFile, toArrayBuffer(rewritten.bytes));
          this.ownPdfWriteStat = await this.readStatStamp(pdfFile.path);
        } catch (error) {
          this.loadedPdfHash = prevHash;
          this.host.activityLog?.recordError(error, "plugin");
          this.showStatusMessage("Could not update duplicate deck", errorMessage(error));
          return;
        } finally {
          this.writingOwnPdf = false;
        }
        if (stale()) return;
        deckId = rewritten.deckId;
        activePdfBytes = rewritten.bytes;
        preparedPdfBytes = rewritten.bytes;
        rawDiskBytes = rewritten.bytes;
        needsPagesWriteOnOpen = true;
        this.host.activityLog?.record({ type: "duplicate_deck_forked", forked: true, slides: copied });
      } else if (choice === "share") {
        await this.host.storage.recordSharedDeckPath(deckId, pdfFile.path);
        if (stale()) return;
        this.host.activityLog?.record({ type: "duplicate_deck_forked", forked: false, slides: 0 });
      }
    } else if (resolution.matchedBy === "path" && resolution.previousDeckId) {
      const insertedCount = await this.host.storage.countInsertedSlides(resolution.previousDeckId);
      if (stale()) return;
      const carry = await new Promise<boolean>((resolve) =>
        new CarryInkModal(this.app, pdfFile.path, resolve, insertedCount, sourcePath).open(),
      );
      if (stale()) return;
      let copied = 0;
      if (carry) {
        const carryMeta = await this.inspectCarryOverMeta(
          resolution.previousDeckId,
          insertedCount,
          preparedPdfBytes,
          rawDiskBytes,
        );
        if (stale()) return;
        copied = await this.host.storage.carryInkOver(
          resolution.previousDeckId,
          deckId,
          pdfFile.path,
          sourcePath,
          carryMeta,
        );
        if (!carryMeta.slidesAreBakedIn && insertedCount > 0) needsPagesWriteOnOpen = true;
      } else {
        await this.host.storage.writeDeckMeta(deckId, pdfFile.path, sourcePath);
      }
      this.host.activityLog?.record({ type: "ink_carried_over", carried: carry, slides: copied });
      if (stale()) return;
    }

    const deckRecord = readDeckRecord(activePdfBytes);
    const contentHash = await computePdfSha256Hex(activePdfBytes);
    if (stale()) return;

    const loadedInks = await this.host.storage.loadAllSlideInk(deckId);
    if (stale()) return;
    for (const [pageKey, pending] of this.host.saveCoordinator.getPendingDeckInk(deckId)) {
      const existing = loadedInks.get(pageKey);
      loadedInks.set(pageKey, existing ? mergeSlideInk(existing, pending) : pending);
    }
    const hasLoadedContent = (key: number): boolean => slideHasContent(loadedInks.get(key));

    const storedPages = await this.host.storage.loadDeckPages(deckId, { pdfBytes: rawDiskBytes });
    if (stale()) return;
    const embeddedPages = hasEmbeddedSlides(rawDiskBytes)
      ? await readEmbeddedDeckPages(rawDiskBytes)
      : createEmptyDeckPages();
    if (stale()) return;
    let mergedPages = await this.savePagesIfChanged(
      deckId,
      pdfFile.path,
      mergeDeckPages(storedPages, embeddedPages),
      storedPages,
      { sourcePath, pdfBytes: rawDiskBytes },
    );
    if (stale()) return;

    let pdfDoc: PdfDocumentProxy;
    let pageOrder: number[];
    let basePageCount: number;
    let blockedReason: PdfInsertBlockReason | null = null;
    try {
      const pdfjs = (await loadPdfJs()) as PdfJsLib;
      const openDoc = (bytes: Uint8Array) => pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
      const fast = mergedPages.pages.length === 0 && !hasEmbeddedSlides(preparedPdfBytes);
      let built: Awaited<ReturnType<typeof buildDeckPdf>>;
      if (fast) {
        pdfDoc = await openDoc(preparedPdfBytes);
        if (stale()) {
          void pdfDoc.destroy();
          return;
        }
        built = await buildDeckPdf(preparedPdfBytes, mergedPages, hasLoadedContent, pdfDoc.numPages);
      } else {
        built = await buildDeckPdf(preparedPdfBytes, mergedPages, hasLoadedContent);
        if (stale()) return;
        if (built.status === "ok") {
          mergedPages = await this.savePagesIfChanged(
            deckId,
            pdfFile.path,
            built.pages,
            mergedPages,
            { sourcePath, pdfBytes: rawDiskBytes },
          );
          if (stale()) return;
          pdfDoc = await openDoc(built.bytes);
        } else {
          blockedReason = built.reason;
          pdfDoc = await openDoc(preparedPdfBytes);
          if (
            (hasAnyPageEntries(mergedPages) || hasEmbeddedSlides(rawDiskBytes)) &&
            !notifiedBlockedOpenDecks.has(deckId)
          ) {
            notifiedBlockedOpenDecks.add(deckId);
            new Notice(blockedOpenSlidesMessage(built.reason), 8000);
          }
        }
      }
      if (built.status === "ok") {
        pageOrder = built.order;
        basePageCount = built.basePages;
        if (fast) mergedPages = built.pages;
      } else {
        pageOrder = sequentialOrder(pdfDoc.numPages);
        basePageCount = pdfDoc.numPages;
      }
    } catch (error) {
      this.host.activityLog?.recordError(error, "plugin");
      this.showStatusMessage("Could not open PDF", errorMessage(error));
      return;
    }
    if (stale()) {
      void pdfDoc.destroy();
      return;
    }

    this.deckFile = pdfFile;
    this.deckFilePath = pdfFile.path;
    this.deckId = deckId;
    this.undoStack = closedDeckHistories.take(deckId);
    this.pdfDoc = pdfDoc;
    this.waitingForPdfPath = null;
    this.embeddedPageStyle = sourcePath === undefined && deckRecord?.style ? deckRecord.style : null;
    this.loadedPdfHash = contentHash;
    this.deckPages = mergedPages;
    this.basePageCount = basePageCount;
    this.pdfBlockedReason = blockedReason;
    for (const [pageKey, ink] of loadedInks) this.slideInks.set(pageKey, ink);

    await this.objectsController?.loadForDeck(deckId);
    if (stale()) return;

    const sizes: SlideSize[] = [];
    for (let position = 1; position <= pdfDoc.numPages; position++) {
      const page = await pdfDoc.getPage(position);
      const vp = page.getViewport({ scale: 1 });
      sizes.push({ width: vp.width, height: vp.height });
      page.cleanup();
      if (stale()) return;
    }

    this.hideStatusMessage();
    this.buildSlideSlots(sizes, pageOrder);
    this.updateAddPageButton();

    const savedBookmark =
      this.pendingBookmark ?? this.host.getBookmark(deckId) ?? this.host.getBookmark(pdfFile.path);
    this.pendingBookmark = null;

    this.zoom = savedBookmark ? clampZoom(savedBookmark.zoom) : 1;
    this.measureBaseWidth();
    this.applySlotLayout();

    if (savedBookmark && this.scrollerEl) {
      const targetSlide = resolveBookmarkPosition(savedBookmark, pageOrder);
      this.setScrollTop(
        resolveScrollTopFromAnchor(
          { slide: targetSlide, offsetRatio: savedBookmark.scrollRatio },
          this.getOffsets(),
        ),
      );
      this.lastScrollLeft = this.scrollerEl.scrollLeft;
    }

    this.syncVisibleSlides(true);
    if (needsPagesWriteOnOpen && visibleInsertedPages(this.deckPages, hasLoadedContent).length > 0) {
      this.markLocalChange("pages");
    }
    void this.scheduleUnlistedInkCheck(session);

    this.host.activityLog?.record({
      type: "deck_opened",
      sourceKind: sourceKindFromExtension(sourceExtension(sourcePath, pdfFile)),
      slides: pdfDoc.numPages,
      sizeBucket: sizeBucketForBytes(pdfBytes.byteLength),
      loadMs: Math.round(performance.now() - loadStart),
    });
  }

  private async inspectCarryOverMeta(
    previousDeckId: string,
    insertedCount: number,
    preparedPdfBytes: Uint8Array,
    rawDiskBytes: Uint8Array,
  ): Promise<{ newOriginalPageCount?: number; slidesAreBakedIn?: boolean }> {
    let probeDoc: PdfDocumentProxy | null = null;
    try {
      const pdfjs = (await loadPdfJs()) as PdfJsLib;
      probeDoc = await pdfjs.getDocument({ data: new Uint8Array(preparedPdfBytes) }).promise;
      const newHasEmbedded = hasEmbeddedSlides(rawDiskBytes);
      let newOriginalPageCount = probeDoc.numPages;
      if (newHasEmbedded) {
        const probeBuilt = await buildDeckPdf(preparedPdfBytes, createEmptyDeckPages(), () => false);
        if (probeBuilt.status === "ok") newOriginalPageCount = probeBuilt.basePages;
      }
      let slidesAreBakedIn = false;
      if (insertedCount > 0 && !newHasEmbedded) {
        const fromPages = await this.host.storage.loadDeckPages(previousDeckId);
        const fromInk = await this.host.storage.loadAllSlideInk(previousDeckId);
        slidesAreBakedIn = await detectBakedInSlides({
          pdfDoc: probeDoc,
          pdfOps: pdfjs.OPS,
          fromPages,
          fromInk,
          newOriginalPageCount,
          newPdfHasEmbeddedSlides: newHasEmbedded,
        });
      }
      return { newOriginalPageCount, slidesAreBakedIn };
    } catch {
      return {};
    } finally {
      void probeDoc?.destroy().catch(() => undefined);
    }
  }

  private async readStatStamp(path: string): Promise<FileStatStamp | null> {
    const st = await this.app.vault.adapter.stat(path);
    return st ? { mtime: st.mtime, size: st.size } : null;
  }

  private async saveDeckPagesAndRecord(
    deckId: string,
    deckPath: string,
    pages: DeckPagesFile,
    options?: { sourcePath?: string; pdfBytes?: Uint8Array },
  ): Promise<DeckPagesFile> {
    const saved = await this.host.storage.saveDeckPages(
      deckId,
      deckPath,
      pages,
      options?.sourcePath ?? this.sourceFilePath ?? undefined,
      options?.pdfBytes ? { pdfBytes: options.pdfBytes } : undefined,
    );
    this.ownPagesWriteStat = await this.readStatStamp(this.host.storage.pagesFilePath(deckId));
    return saved;
  }

  private async savePagesIfChanged(
    deckId: string,
    deckPath: string,
    nextPages: DeckPagesFile,
    prevPages: DeckPagesFile,
    options?: { sourcePath?: string; pdfBytes?: Uint8Array },
  ): Promise<DeckPagesFile> {
    if (
      hasAnyPageEntries(nextPages) &&
      serializeDeckPages(nextPages) !== serializeDeckPages(prevPages)
    ) {
      return this.saveDeckPagesAndRecord(deckId, deckPath, nextPages, options);
    }
    return nextPages;
  }

  private notifyOtherViewsOfPagesChange(deckId: string): void {
    for (const view of openDeckViews) {
      if (view !== this && view.deckId === deckId) void view.handleExternalPagesChange();
    }
  }

  private async getPreparedBasePdfBytes(): Promise<Uint8Array | null> {
    if (!this.deckFile) return null;
    try {
      const raw = new Uint8Array(await this.app.vault.readBinary(this.deckFile));
      if (this.loadedPdfHash !== null) {
        const diskHash = await computePdfSha256Hex(extractOriginalPdfBytes(raw).originalBytes);
        if (diskHash !== this.loadedPdfHash) {
          this.pendingDeckReload = true;
          return null;
        }
      }
      return await preparePdfBytesForReading(raw);
    } catch {
      return null;
    }
  }

  private async reloadDeck(
    pdfFile: TFile,
    bookmark: DeckViewBookmarkWithKey,
    sourcePath: string | undefined,
  ): Promise<void> {
    const nextSession = ++this.loadSession;
    await this.teardownCurrentDeck(true);
    if (nextSession !== this.loadSession) return;
    this.pendingBookmark = bookmark;
    await this.loadPdfDeck(pdfFile, sourcePath, nextSession);
  }

  private async reloadOpenPdfIfChanged(): Promise<void> {
    if (this.reloadingDeck || this.writingOwnPdf || this.isDeckBusy()) {
      if (this.isDeckBusy()) this.pendingDeckReload = true;
      return;
    }
    const pdfFile = this.deckFile;
    const currentDeckId = this.deckId;
    const currentHash = this.loadedPdfHash;
    if (!pdfFile || !currentDeckId) return;
    if (this.host.pdfInkCoordinator?.isWritingPath(pdfFile.path)) return;

    this.reloadingDeck = true;
    try {
      await this.flushPendingSaves();
      if (this.isDeckBusy()) {
        this.pendingDeckReload = true;
        return;
      }
      if (this.deckFile !== pdfFile || this.deckId !== currentDeckId) return;

      let nextBytes: ArrayBuffer;
      try {
        nextBytes = await this.app.vault.readBinary(pdfFile);
      } catch {
        return;
      }
      if (this.isDeckBusy()) {
        this.pendingDeckReload = true;
        return;
      }
      const nextDiskBytes = new Uint8Array(nextBytes);
      const nextHash = await computePdfSha256Hex(extractOriginalPdfBytes(nextDiskBytes).originalBytes);
      if (currentHash !== null && nextHash === currentHash) {
        if (hasEmbeddedSlides(nextDiskBytes)) {
          const embedded = await readEmbeddedDeckPages(nextDiskBytes);
          const merged = mergeDeckPages(this.deckPages, embedded);
          if (serializeDeckPages(merged) !== serializeDeckPages(this.deckPages)) {
            await this.saveDeckPagesAndRecord(currentDeckId, pdfFile.path, merged, {
              pdfBytes: nextDiskBytes,
            });
            this.pendingPagesMerge = true;
          }
        }
        return;
      }

      this.host.activityLog?.record({ type: "deck_changed_on_disk", reloaded: true });
      await this.reloadDeck(pdfFile, this.currentBookmark(), this.sourceFilePath ?? undefined);
    } finally {
      this.reloadingDeck = false;
      if (this.pendingPagesMerge && !this.pendingDeckReload) this.flushDeferredExternalChanges();
    }
  }

  hasLoadedDeck(): boolean {
    return this.deckFile !== null && this.deckId !== null && this.slots.length > 0;
  }

  canAddPage(): boolean {
    return this.hasLoadedDeck() && this.pdfBlockedReason === null;
  }

  private runQueuedPageOp<T>(fn: (session: number) => Promise<T>): Promise<T> {
    const session = this.loadSession;
    this.addPageInFlight++;
    this.updateAddPageButton();
    const task = this.addPageChain.catch(() => undefined).then(() => fn(session));
    this.addPageChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task.finally(() => {
      this.addPageInFlight = Math.max(0, this.addPageInFlight - 1);
      this.updateAddPageButton();
      this.flushDeferredExternalChanges();
    });
  }

  insertSlide(position: number): Promise<number | null> {
    if (!this.hasLoadedDeck()) return Promise.resolve(null);
    return this.runQueuedPageOp((session) => this.performInsertSlide(position, session));
  }

  insertSlideBeforeCurrent(): Promise<number | null> {
    return this.insertSlide(this.currentSlide);
  }

  insertSlideAfterCurrent(): Promise<number | null> {
    return this.insertSlide(this.currentSlide + 1);
  }

  addPage(): Promise<number | null> {
    if (!this.hasLoadedDeck()) return Promise.resolve(null);
    return this.runQueuedPageOp(async (session) => {
      const insertedKey = await this.performInsertSlide(this.slots.length + 1, session);
      return insertedKey === null ? null : this.slots.length;
    });
  }

  private waitForInkIdle(session: number): Promise<void> {
    if (!this.isInkActive || session !== this.loadSession) return Promise.resolve();
    return new Promise((resolve) => this.inkIdleWaiters.push(resolve));
  }

  private updateAddPageButton(): void {
    if (!this.addPageRowEl || !this.addPageBtnEl) return;
    this.addPageRowEl.hidden = !this.canAddPage();
    this.addPageBtnEl.setAttribute("aria-busy", String(this.addPageInFlight > 0));
  }

  private commitPagesChange(deckId: string, syncToolbar = false): void {
    if (syncToolbar) this.syncToolbar();
    this.markLocalChange("pages");
    this.notifyOtherViewsOfPagesChange(deckId);
  }

  private async performInsertSlide(position: number, session: number): Promise<number | null> {
    await this.waitForInkIdle(session);
    if (session !== this.loadSession || !this.hasLoadedDeck()) return null;
    await this.flushPendingSaves();
    if (session !== this.loadSession || !this.hasLoadedDeck()) return null;
    await this.waitForInkIdle(session);
    if (session !== this.loadSession || !this.hasLoadedDeck()) return null;

    const pdfFile = this.deckFile;
    const deckId = this.deckId;
    if (!pdfFile || !deckId) return null;
    const stale = () => session !== this.loadSession || this.deckFile !== pdfFile;
    const block = (reason: PdfInsertBlockReason): null => {
      this.pdfBlockedReason = reason;
      this.updateAddPageButton();
      new Notice(blockedInsertMessage(reason), 6000);
      return null;
    };

    if (!(await isDeckFileWritableOnDesktop(this.app.vault.adapter, pdfFile.path))) {
      return stale() ? null : block("read-only");
    }
    if (stale()) return null;

    const baseBytes = await this.getPreparedBasePdfBytes();
    if (stale()) return null;
    if (!baseBytes) {
      new Notice(
        this.pendingDeckReload
          ? "This deck just changed. Try adding the slide again."
          : "Could not read this deck to add a slide.",
      );
      return null;
    }

    const writability = await inspectPdfWritability(baseBytes);
    if (stale()) return null;
    if (!writability.ok) return block(writability.reason);
    this.pdfBlockedReason = null;

    const prevCount = this.slots.length;
    const clampedPos = clamp(Math.floor(position), 1, prevCount + 1);
    const neighbour = clampedPos > 1 ? this.slots[clampedPos - 2] : this.slots[0];
    const size: SlideSize = neighbour
      ? { width: neighbour.size.width, height: neighbour.size.height }
      : { width: NEW_DECK_PAGE_WIDTH, height: NEW_DECK_PAGE_HEIGHT };
    const effectiveBase = this.effectiveBasePages();
    const pagesWithBase: DeckPagesFile =
      effectiveBase > 0
        ? { ...this.deckPages, basePages: Math.max(this.deckPages.basePages ?? 0, effectiveBase) }
        : this.deckPages;

    const inserted = insertPage(pagesWithBase, this.getPageOrder(), {
      position: clampedPos,
      width: size.width,
      height: size.height,
      style: this.embeddedPageStyle ?? "blank",
    });

    let savedPages: DeckPagesFile;
    try {
      savedPages = await this.saveDeckPagesAndRecord(deckId, pdfFile.path, inserted.file);
    } catch (error) {
      this.host.activityLog?.recordError(error, "plugin");
      new Notice(`Could not save new slide: ${errorMessage(error)}`);
      return null;
    }
    if (stale()) return null;

    const built = await buildDeckPdf(baseBytes, savedPages, this.hasSlideContent);
    if (stale()) return null;
    if (built.status === "blocked") {
      await this.saveDeckPagesAndRecord(
        deckId,
        pdfFile.path,
        setPageRemoved(savedPages, inserted.key, true),
      ).catch((error) => this.host.activityLog?.recordError(error, "plugin"));
      return block(built.reason);
    }

    this.deckPages = built.pages;
    this.basePageCount = built.basePages;
    const swapped = await this.applyRebuiltDeckPdf(built.bytes, built.order, session, {
      mode: "focus-key",
      pageKey: inserted.key,
    });
    if (!swapped) {
      if (stale()) return null;
      await this.reloadDeck(
        pdfFile,
        { slide: clampedPos, pageKey: inserted.key, scrollRatio: 0, zoom: this.zoom },
        this.sourceFilePath ?? undefined,
      );
      if (this.deckFile !== pdfFile || !this.slotByKey.has(inserted.key)) return null;
    }

    this.undoStack.push({ kind: "insert-page", pageKey: inserted.key });
    this.commitPagesChange(deckId, true);

    let where: "start" | "middle" | "end" = "middle";
    if (clampedPos === 1) where = "start";
    else if (clampedPos > prevCount) where = "end";
    const deckKind =
      this.embeddedPageStyle !== null && this.sourceFilePath === null
        ? "new_deck"
        : sourceKindFromExtension(sourceExtension(this.sourceFilePath, pdfFile));
    this.host.activityLog?.record({ type: "slide_inserted", where, deckKind });
    return inserted.key;
  }

  private async rebuildPagesAndApply(
    pdfFile: TFile,
    baseBytes: Uint8Array,
    pages: DeckPagesFile,
    session: number,
    navigation: RebuildNavigation,
    notifyOnBlock: boolean,
  ): Promise<boolean> {
    const built = await buildDeckPdf(baseBytes, pages, this.hasSlideContent);
    if (session !== this.loadSession || this.deckFile !== pdfFile) return false;
    if (built.status === "blocked") {
      if (notifyOnBlock) new Notice(blockedInsertMessage(built.reason), 6000);
      else this.deckPages = pages;
      return false;
    }
    this.deckPages = built.pages;
    this.basePageCount = built.basePages;
    await this.applyRebuiltDeckPdf(built.bytes, built.order, session, navigation);
    return true;
  }

  private applyPageUndoRedo(action: "remove" | "restore", pageKey: number): Promise<void> {
    if (!this.hasLoadedDeck()) return Promise.resolve();
    return this.runQueuedPageOp(async (session) => {
      await this.waitForInkIdle(session);
      if (session !== this.loadSession || !this.hasLoadedDeck()) return;

      const pdfFile = this.deckFile;
      const deckId = this.deckId;
      if (!pdfFile || !deckId) return;
      const stale = () => session !== this.loadSession || this.deckFile !== pdfFile;

      const baseBytes = await this.getPreparedBasePdfBytes();
      if (!baseBytes || stale()) return;

      const anchor = this.captureAnchor();
      let savedPages: DeckPagesFile;
      try {
        savedPages = await this.saveDeckPagesAndRecord(
          deckId,
          pdfFile.path,
          setPageRemoved(this.deckPages, pageKey, action === "remove"),
        );
      } catch (error) {
        this.host.activityLog?.recordError(error, "plugin");
        new Notice(`Could not save this change: ${errorMessage(error)}`);
        return;
      }
      if (stale()) return;

      const nav: RebuildNavigation =
        action === "restore" ? { mode: "focus-key", pageKey } : { mode: "preserve-anchor", anchor };
      if (!(await this.rebuildPagesAndApply(pdfFile, baseBytes, savedPages, session, nav, true))) {
        return;
      }
      this.commitPagesChange(deckId, true);
    });
  }

  private handleExternalPagesChange(): Promise<void> {
    if (!this.hasLoadedDeck()) return Promise.resolve();
    if (this.isDeckBusy() || this.reloadingDeck) {
      this.pendingPagesMerge = true;
      return Promise.resolve();
    }
    return this.runQueuedPageOp(async (session) => {
      if (this.isInkActive || this.presenting) {
        this.pendingPagesMerge = true;
        return;
      }
      const pdfFile = this.deckFile;
      const deckId = this.deckId;
      if (session !== this.loadSession || !pdfFile || !deckId) return;
      const stale = () => session !== this.loadSession || this.deckId !== deckId || this.deckFile !== pdfFile;

      const { merged, changedInMemory } = await this.host.storage.mergeExternalDeckPages(
        deckId,
        this.deckPages,
      );
      if (stale()) return;
      if (this.isInkActive || this.presenting) {
        this.pendingPagesMerge = true;
        return;
      }

      const nextOrder = orderPageKeys(this.effectiveBasePages(), merged, this.hasSlideContent);
      if (!changedInMemory && sameNumberArray(this.getPageOrder(), nextOrder)) {
        this.deckPages = merged;
        return;
      }

      const baseBytes = await this.getPreparedBasePdfBytes();
      if (!baseBytes || stale()) return;

      await this.rebuildPagesAndApply(
        pdfFile,
        baseBytes,
        merged,
        session,
        { mode: "preserve-anchor", anchor: this.captureAnchor() },
        false,
      );
    });
  }

  private async scheduleUnlistedInkCheck(session: number): Promise<void> {
    const deckId = this.deckId;
    const stale = () => session !== this.loadSession || this.deckId !== deckId;
    if (!deckId || stale() || notifiedUnlistedDecks.has(deckId)) return;
    const initial = await this.host.storage.findUnlistedInkKeys(deckId, this.deckPages);
    if (stale() || initial.length === 0) return;
    this.setTimer("unlistedCheck", UNLISTED_INK_CHECK_DELAY_MS, () => {
      void (async () => {
        if (stale() || !this.deckFile || notifiedUnlistedDecks.has(deckId)) return;
        const { merged } = await this.host.storage.mergeExternalDeckPages(deckId, this.deckPages);
        if (stale() || !this.deckFile) return;
        const unlisted = await this.host.storage.findUnlistedInkKeys(deckId, merged);
        if (stale()) return;
        if (unlisted.length === 0) {
          void this.handleExternalPagesChange();
          return;
        }
        notifiedUnlistedDecks.add(deckId);
        const count = unlisted.length;
        const message =
          count === 1
            ? "This deck has ink for 1 added slide that is missing here. It may still be syncing."
            : `This deck has ink for ${count} added slides that are missing here. They may still be syncing.`;
        const doc = this.contentEl.ownerDocument;
        if (typeof doc?.createDocumentFragment === "function") {
          const frag = doc.createDocumentFragment();
          let notice: Notice;
          const btn = el("button", {
            class: "slide-ink-notice-btn",
            data: { action: "restore-unlisted-slides" },
            text: count === 1 ? "Add slide back" : "Add slides back",
            on: {
              click: () => {
                notice.hide();
                if (this.unlistedNotice === notice) this.unlistedNotice = null;
                void this.restoreUnlistedSlides(deckId, unlisted);
              },
            },
          });
          frag.appendChild(
            el(
              "div",
              { class: "slide-ink-unlisted-notice", data: { testid: "unlisted-ink-notice" } },
              el("span", { text: message }),
              btn,
            ),
          );
          notice = new Notice(frag, 0);
          this.unlistedNotice = notice;
          return;
        }
        this.unlistedNotice = new Notice(message, 0);
      })();
    });
  }

  async restoreUnlistedSlides(
    deckId: string,
    entries: ReadonlyArray<{ key: number; size: SlideSize }>,
  ): Promise<boolean> {
    if (!this.hasLoadedDeck() || this.deckId !== deckId || entries.length === 0) return false;
    return this.runQueuedPageOp(async (session) => {
      await this.waitForInkIdle(session);
      const pdfFile = this.deckFile;
      if (session !== this.loadSession || this.deckId !== deckId || !pdfFile) return false;
      const stale = () => session !== this.loadSession || this.deckFile !== pdfFile;
      const baseBytes = await this.getPreparedBasePdfBytes();
      if (!baseBytes || stale()) return false;

      const updated = await this.host.storage.restoreUnlistedPages(
        deckId,
        pdfFile.path,
        this.effectiveBasePages(),
        entries,
        { style: this.embeddedPageStyle ?? "blank", sourcePath: this.sourceFilePath ?? undefined },
      );
      this.ownPagesWriteStat = await this.readStatStamp(this.host.storage.pagesFilePath(deckId));
      if (stale()) return false;

      const applied = await this.rebuildPagesAndApply(
        pdfFile,
        baseBytes,
        updated,
        session,
        { mode: "focus-key", pageKey: entries[0]!.key },
        true,
      );
      if (!applied) return false;
      this.commitPagesChange(deckId);
      return true;
    });
  }

  private createSlideSlot(position: number, pageKey: number, size: SlideSize): SlideSlot {
    const makeDiv = (cls: string): HTMLDivElement => {
      const node =
        typeof window !== "undefined" && window.document
          ? window.document.createElement("div")
          : ({ dataset: {}, style: {} } as unknown as HTMLDivElement);
      node.className = cls;
      if (node.dataset) {
        node.dataset.slide = String(position);
        node.dataset.pageKey = String(pageKey);
      }
      return node;
    };
    const wrapperEl = makeDiv("slide-ink-slide-wrapper");
    const cardEl = makeDiv("slide-ink-slide");
    wrapperEl.appendChild?.(cardEl);
    return {
      position,
      pageKey,
      size,
      wrapperEl,
      cardEl,
      cssHeight: size.height,
      cssScale: 1,
      top: 0,
    };
  }

  private async applyRebuiltDeckPdf(
    pdfBytes: Uint8Array,
    nextOrder: readonly number[],
    session: number,
    navigation: RebuildNavigation,
  ): Promise<boolean> {
    let nextPdfDoc: PdfDocumentProxy;
    try {
      const pdfjs = (await loadPdfJs()) as PdfJsLib;
      nextPdfDoc = await pdfjs.getDocument({ data: new Uint8Array(pdfBytes) }).promise;
    } catch (error) {
      this.host.activityLog?.recordError(error, "plugin");
      return false;
    }
    if (session !== this.loadSession || nextPdfDoc.numPages !== nextOrder.length) {
      void nextPdfDoc.destroy();
      return false;
    }

    const sizesByKey = new Map<number, SlideSize>();
    for (let i = 0; i < nextOrder.length; i++) {
      const key = nextOrder[i]!;
      const existing = this.slotByKey.get(key);
      if (existing) {
        sizesByKey.set(key, existing.size);
        continue;
      }
      const page = await nextPdfDoc.getPage(i + 1);
      const viewport = page.getViewport({ scale: 1 });
      sizesByKey.set(key, { width: viewport.width, height: viewport.height });
      page.cleanup();
      if (session !== this.loadSession) {
        void nextPdfDoc.destroy();
        return false;
      }
    }

    for (const [pageKey, entry] of this.mounted) {
      if (!sizesByKey.has(pageKey)) {
        if (this.selectionController?.getActiveSelection()?.slide === pageKey) {
          this.selectionController.clearSelection();
        }
        this.unmountSlide(pageKey);
        continue;
      }
      if (entry.renderTask) {
        entry.renderTask = cancelRenderTask(entry.renderTask);
        entry.renderedScale = 0;
      }
      if (entry.tileRenderTask) {
        entry.tileRenderTask = cancelRenderTask(entry.tileRenderTask);
        entry.renderedTileKey = "";
      }
      this.cleanupMountedPage(entry);
    }

    const oldPdfDoc = this.pdfDoc;
    this.pdfDoc = nextPdfDoc;
    void oldPdfDoc?.destroy().catch(() => undefined);

    const prevSlotByKey = new Map(this.slotByKey);
    for (const [oldKey, oldSlot] of prevSlotByKey) {
      if (!sizesByKey.has(oldKey)) oldSlot.wrapperEl.remove?.();
    }

    const nextSlots: SlideSlot[] = [];
    this.slotByKey.clear();

    for (let i = 0; i < nextOrder.length; i++) {
      const pageKey = nextOrder[i]!;
      const position = i + 1;
      const size = sizesByKey.get(pageKey) ?? { width: NEW_DECK_PAGE_WIDTH, height: NEW_DECK_PAGE_HEIGHT };
      let slot = prevSlotByKey.get(pageKey);
      if (slot) {
        slot.position = position;
        slot.size = size;
        for (const node of [slot.wrapperEl, slot.cardEl]) {
          if (node.dataset) {
            node.dataset.slide = String(position);
            node.dataset.pageKey = String(pageKey);
          }
        }
      } else {
        slot = this.createSlideSlot(position, pageKey, size);
      }

      if (this.slidesEl) {
        const currentAt = this.slidesEl.children[i];
        if (currentAt !== slot.wrapperEl) this.slidesEl.insertBefore(slot.wrapperEl, currentAt ?? null);
      }

      nextSlots.push(slot);
      this.slotByKey.set(pageKey, slot);
      if (!this.slideInks.has(pageKey)) {
        this.slideInks.set(pageKey, createEmptySlideInk(pageKey, size));
      }
    }

    this.slots = nextSlots;
    this.applySlotLayout();

    if (navigation.mode === "focus-key") {
      const targetSlot = this.slotByKey.get(navigation.pageKey);
      if (targetSlot) {
        this.focusedPageKey = targetSlot.pageKey;
        if (this.scrollerEl) {
          const spareHeight = this.scrollerEl.clientHeight - targetSlot.cssHeight;
          this.setScrollTop(Math.max(0, targetSlot.top - Math.max(SLIDE_GAP_PX, spareHeight / 2)));
        }
      }
    } else {
      const { anchor } = navigation;
      const targetSlot =
        this.slotByKey.get(anchor.pageKey) ??
        this.slots[clamp(anchor.slide - 1, 0, this.slots.length - 1)];
      if (targetSlot) {
        this.setScrollTop(
          Math.max(0, targetSlot.top + targetSlot.cssHeight * clamp(anchor.offsetRatio, 0, 1)),
        );
      }
    }

    this.syncVisibleSlides(true);
    const sharpCap = this.getMountedSharpCap();
    for (const [pageKey, entry] of this.mounted) {
      if (entry.renderedScale === 0) {
        const slot = this.slotByKey.get(pageKey);
        if (slot) void this.renderPdfBaseSlide(entry, slot, entry.isVisible, sharpCap);
      }
    }
    this.objectsController?.syncEditorLayout();
    this.selectionController?.reposition();
    this.updateAddPageButton();
    this.scheduleBookmarkSave();
    return true;
  }

  private promptDuplicateDeck(existingPath: string): Promise<DuplicateDeckChoice> {
    return new Promise((resolve) => new DuplicateDeckModal(this.app, existingPath, resolve).open());
  }

  private buildSlideSlots(sizes: readonly SlideSize[], pageOrder?: readonly number[]): void {
    if (!this.slidesEl) return;
    this.slidesEl.replaceChildren();
    this.slots = [];
    this.slotByKey.clear();

    for (let i = 0; i < sizes.length; i++) {
      const size = sizes[i];
      if (!size) continue;
      const position = i + 1;
      const pageKey = pageOrder?.[i] ?? position;
      const slot = this.createSlideSlot(position, pageKey, size);
      this.slidesEl.appendChild(slot.wrapperEl);
      this.slots.push(slot);
      this.slotByKey.set(pageKey, slot);
      if (!this.slideInks.has(pageKey)) {
        this.slideInks.set(pageKey, createEmptySlideInk(pageKey, size));
      }
    }
  }

  private measureBaseWidth(): void {
    if (!this.scrollerEl) return;
    this.baseContentWidth = Math.max(220, this.scrollerEl.clientWidth - SLIDE_HORIZONTAL_PADDING);
    this.lastObservedWidth = this.scrollerEl.clientWidth;
  }

  private applySlotLayout(): void {
    if (!this.slidesEl) return;
    let cursorTop = SLIDE_GAP_PX;
    let maxRowWidth = this.baseContentWidth;

    for (const slot of this.slots) {
      const cssScale = (this.baseContentWidth / Math.max(1, slot.size.width)) * this.zoom;
      const cssWidth = Math.max(1, Math.round(slot.size.width * cssScale));
      const cssHeight = Math.max(1, Math.round(slot.size.height * cssScale));

      slot.cssScale = cssScale;
      slot.cssHeight = cssHeight;
      slot.top = cursorTop;

      slot.cardEl.style.width = `${cssWidth}px`;
      slot.cardEl.style.height = `${cssHeight}px`;

      cursorTop += cssHeight + SLIDE_GAP_PX;
      if (cssWidth > maxRowWidth) maxRowWidth = cssWidth;
    }

    this.slidesEl.style.minWidth = `${maxRowWidth + SLIDE_HORIZONTAL_PADDING}px`;
  }

  private getOffsets(): SlideOffset[] {
    return this.slots.map((s) => ({ slide: s.position, top: s.top, height: s.cssHeight }));
  }

  private setScrollTop(top: number): void {
    if (!this.scrollerEl) return;
    this.scrollerEl.scrollTop = top;
    this.lastScrollTop = top;
  }

  private captureAnchor(): ScrollAnchorState {
    if (!this.scrollerEl || this.slots.length === 0) {
      return { slide: this.currentSlide, pageKey: this.getCurrentPageKey(), offsetRatio: 0 };
    }
    const anchor = computeScrollAnchor(
      this.scrollerEl.scrollTop,
      this.scrollerEl.clientHeight,
      this.getOffsets(),
    );
    return {
      slide: anchor.slide,
      pageKey: this.slots[anchor.slide - 1]?.pageKey ?? anchor.slide,
      offsetRatio: anchor.offsetRatio,
    };
  }

  private currentBookmark(): DeckViewBookmarkWithKey {
    const anchor = this.captureAnchor();
    return {
      slide: anchor.slide,
      pageKey: anchor.pageKey,
      scrollRatio: anchor.offsetRatio,
      zoom: this.zoom,
    };
  }

  private onContainerResize(): void {
    if (!this.scrollerEl || this.slots.length === 0) return;
    const nextWidth = this.scrollerEl.clientWidth;
    if (nextWidth <= 0 || Math.abs(nextWidth - this.lastObservedWidth) < 2) return;

    const anchor = this.captureAnchor();
    this.measureBaseWidth();
    this.applySlotLayout();
    this.setScrollTop(resolveScrollTopFromAnchor(anchor, this.getOffsets()));

    if (this.isInkActive) {
      this.deferredRescaleNeeded = true;
      return;
    }
    this.syncVisibleSlides(true);
    this.rescaleMountedSlides(true);
    this.objectsController?.syncEditorLayout();
  }

  private computePerVisibleSharpCap(visibleCount: number, neighbourCount: number): number {
    const usableBudget = Math.max(
      6_000_000,
      TOTAL_CANVAS_PIXEL_BUDGET - BUDGET_HEADROOM_PIXELS - neighbourCount * MAX_NEIGHBOUR_PDF_PIXELS,
    );
    const dynamicCap = Math.floor(
      (usableBudget / Math.max(1, visibleCount) - MAX_ZOOMED_BASE_PDF_PIXELS) / 3,
    );
    return clamp(dynamicCap, 1_000_000, MAX_SHARP_PDF_PIXELS);
  }

  private getMountedSharpCap(): number {
    let visibleCount = 0;
    let neighbourCount = 0;
    for (const entry of this.mounted.values()) {
      if (entry.isVisible) visibleCount++;
      else neighbourCount++;
    }
    return this.computePerVisibleSharpCap(visibleCount, neighbourCount);
  }

  private focusSlide(pageKey: number): void {
    const slot = this.slotByKey.get(pageKey);
    if (!slot) return;
    this.focusedPageKey = pageKey;
    if (this.currentSlide === slot.position) return;
    this.currentSlide = slot.position;
    this.syncToolbar();
    this.objectsController?.refreshLayersPanel();
  }

  private syncVisibleSlides(refreshTilesImmediately: boolean): void {
    if (!this.scrollerEl || !this.pdfDoc || this.slots.length === 0) return;
    const windowInfo = computeVisibleSlideWindow(
      this.scrollerEl.scrollTop,
      this.scrollerEl.clientHeight,
      this.getOffsets(),
    );

    const focused = this.focusedPageKey !== null ? this.slotByKey.get(this.focusedPageKey) : null;
    if (
      focused &&
      isMostlyInView(
        focused.top,
        focused.cssHeight,
        this.scrollerEl.scrollTop,
        this.scrollerEl.clientHeight,
      )
    ) {
      this.currentSlide = focused.position;
    } else {
      this.focusedPageKey = null;
      this.currentSlide = windowInfo.currentSlide;
    }

    const visibleKeys = new Set<number>();
    for (const p of windowInfo.visibleSlides) {
      const slot = this.slots[p - 1];
      if (slot) visibleKeys.add(slot.pageKey);
    }
    const mountedKeys: number[] = [];
    const keepKeys = new Set<number>();
    for (const p of windowInfo.mountedSlides) {
      const slot = this.slots[p - 1];
      if (!slot) continue;
      mountedKeys.push(slot.pageKey);
      keepKeys.add(slot.pageKey);
    }
    const sharpCap = this.computePerVisibleSharpCap(
      windowInfo.visibleSlides.length,
      windowInfo.neighbourSlides.length,
    );

    let unmountedAny = false;
    for (const pageKey of this.mounted.keys()) {
      if (!keepKeys.has(pageKey)) {
        this.unmountSlide(pageKey);
        unmountedAny = true;
      }
    }

    for (const pageKey of mountedKeys) {
      const isVisible = visibleKeys.has(pageKey);
      const existing = this.mounted.get(pageKey);
      if (!existing) {
        this.mountSlide(pageKey, isVisible, sharpCap, refreshTilesImmediately);
      } else if (existing.isVisible !== isVisible) {
        const slot = this.slotByKey.get(pageKey);
        if (slot) this.applySlideVisibility(existing, slot, isVisible, sharpCap, refreshTilesImmediately);
      }
    }

    if (refreshTilesImmediately) this.refreshVisibleViewportsAndTiles(sharpCap);
    if (unmountedAny) this.objectsController?.trimImages(this.mounted.keys());
    this.selectionController?.handleVisibilityChange();
    this.syncToolbar();
  }

  private mountSlide(
    pageKey: number,
    isVisible: boolean,
    sharpCap: number,
    refreshTilesImmediately: boolean,
  ): void {
    const slot = this.slotByKey.get(pageKey);
    if (!slot || !this.pdfDoc) return;

    const pdfCanvas = el("canvas", { class: "slide-ink-pdf-canvas" });
    const inkHost = el("div", { class: "slide-ink-ink-host" });
    slot.cardEl.append(pdfCanvas, inkHost);

    const existingInk = this.slideInks.get(pageKey) ?? createEmptySlideInk(pageKey, slot.size);
    this.slideInks.set(pageKey, existingInk);

    const controller = this.objectsController;
    const surface = inkModule.createInkSurface({
      host: inkHost,
      size: slot.size,
      strokes: existingInk.strokes,
      objects: existingInk.objects ?? [],
      layers: controller?.getLayers(),
      activeLayerId: controller?.getActiveLayerId(),
      imageProvider: controller?.getImageProvider(),
      onChange: (change) => this.handleSurfaceChange(pageKey, change),
      onActiveChange: (active) => this.handleSurfaceActiveChange(active),
      onSelectionChange: (selection) =>
        this.selectionController?.handleSelectionChange(pageKey, selection),
      onBlockedDraw: (reason) => this.objectsController?.notifyBlockedDraw(reason),
      onEditTextBox: (objectId) => this.objectsController?.editExistingTextBox(pageKey, objectId),
      onPlaceTextBox: (rect) => this.objectsController?.placeNewTextBox(pageKey, rect),
    });

    const { tool, style } = this.getActiveToolAndStyle();
    surface.setTool(tool, style);

    const entry: MountedSlide = {
      pageKey,
      pdfCanvas,
      pdfTileCanvas: null,
      inkHost,
      surface,
      surfaceActive: false,
      isVisible,
      page: null,
      renderTask: null,
      tileRenderTask: null,
      renderedScale: 0,
      renderedTileKey: "",
      lastViewport: undefined,
    };
    this.mounted.set(pageKey, entry);
    this.applySlideVisibility(entry, slot, isVisible, sharpCap, refreshTilesImmediately);
  }

  private applySlideVisibility(
    entry: MountedSlide,
    slot: SlideSlot,
    isVisible: boolean,
    sharpCap: number,
    refreshTilesImmediately: boolean,
  ): void {
    entry.isVisible = isVisible;
    if (isVisible) {
      const dpr = Math.max(1, this.viewWindow.devicePixelRatio || 1);
      const latest = this.slideInks.get(entry.pageKey);
      if (latest) {
        entry.surface.setStrokes(latest.strokes);
        entry.surface.setObjects?.(latest.objects ?? []);
      }
      if (this.objectsController) {
        entry.surface.setLayers?.(
          this.objectsController.getLayers(),
          this.objectsController.getActiveLayerId(),
        );
      }
      const visibleRect = this.computeTargetViewportForSlot(slot, dpr);
      entry.surface.setViewport(visibleRect);
      entry.lastViewport = visibleRect;
      entry.surface.setScale(slot.cssScale, dpr);
      entry.surfaceActive = true;
      void this.renderPdfBaseSlide(entry, slot, true, sharpCap);
      if (refreshTilesImmediately) this.updateSlideViewportAndTile(entry, slot, sharpCap);
    } else {
      entry.surface.release();
      entry.surfaceActive = false;
      entry.lastViewport = undefined;
      this.clearPdfTile(entry);
      void this.renderPdfBaseSlide(entry, slot, false, sharpCap);
    }
  }

  private clearPdfTile(entry: MountedSlide): void {
    entry.tileRenderTask = cancelRenderTask(entry.tileRenderTask);
    if (entry.pdfTileCanvas) {
      entry.pdfTileCanvas.width = 0;
      entry.pdfTileCanvas.height = 0;
      entry.pdfTileCanvas.remove();
      entry.pdfTileCanvas = null;
    }
    entry.renderedTileKey = "";
  }

  private cleanupMountedPage(entry: MountedSlide): void {
    if (!entry.page) return;
    try {
      entry.page.cleanup();
    } catch {
      void 0;
    }
    entry.page = null;
  }

  private unmountSlide(pageKey: number): void {
    const entry = this.mounted.get(pageKey);
    if (!entry) return;
    this.mounted.delete(pageKey);

    entry.renderTask = cancelRenderTask(entry.renderTask);
    this.clearPdfTile(entry);
    entry.pdfCanvas.width = 0;
    entry.pdfCanvas.height = 0;
    entry.pdfCanvas.remove();
    entry.surface.release();
    entry.surface.destroy();
    entry.inkHost.remove();
    this.cleanupMountedPage(entry);
  }

  private slideFullPixels(slot: SlideSlot, dpr: number): number {
    return slot.size.width * slot.cssScale * dpr * (slot.size.height * slot.cssScale * dpr);
  }

  private computeTargetViewportForSlot(slot: SlideSlot, dpr: number): SlideRect | null {
    if (!this.scrollerEl || this.slideFullPixels(slot, dpr) <= MAX_SHARP_PDF_PIXELS) return null;
    return computeSlideVisibleRect(
      slot.size,
      slot.cssScale,
      slot.cardEl.getBoundingClientRect(),
      this.scrollerEl.getBoundingClientRect(),
      0.08,
    );
  }

  private async renderPdfTask(
    entry: MountedSlide,
    taskKey: "renderTask" | "tileRenderTask",
    prepareCanvas: () => HTMLCanvasElement,
    scale: number,
    width: number,
    height: number,
    transform?: number[],
  ): Promise<boolean> {
    const pdfDoc = this.pdfDoc;
    const isTile = taskKey === "tileRenderTask";
    if (!pdfDoc || this.mounted.get(entry.pageKey) !== entry || (isTile && !entry.isVisible)) {
      return false;
    }
    if (this.isInkActive) {
      this.deferredRescaleNeeded = true;
      return false;
    }
    entry[taskKey] = cancelRenderTask(entry[taskKey]);

    let page = entry.page;
    if (!page) {
      const slot = this.slotByKey.get(entry.pageKey);
      if (!slot) return false;
      const session = this.loadSession;
      try {
        page = await pdfDoc.getPage(slot.position);
      } catch {
        return false;
      }
      if (
        session !== this.loadSession ||
        this.pdfDoc !== pdfDoc ||
        this.mounted.get(entry.pageKey) !== entry
      ) {
        page.cleanup();
        return false;
      }
      entry.page = page;
    }
    if (isTile && !entry.isVisible) return false;
    if (this.isInkActive) {
      this.deferredRescaleNeeded = true;
      return false;
    }

    const canvas = prepareCanvas();
    canvas.width = Math.max(1, Math.round(width));
    canvas.height = Math.max(1, Math.round(height));
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return false;

    const renderTask = page.render({
      canvasContext: ctx,
      viewport: page.getViewport({ scale }),
      transform,
    });
    entry[taskKey] = renderTask;
    try {
      await renderTask.promise;
      return this.mounted.get(entry.pageKey) === entry;
    } catch {
      return false;
    } finally {
      if (entry[taskKey] === renderTask) entry[taskKey] = null;
    }
  }

  private async renderPdfBaseSlide(
    entry: MountedSlide,
    slot: SlideSlot,
    isVisible: boolean,
    sharpCap: number,
  ): Promise<void> {
    const dpr = Math.max(1, this.viewWindow.devicePixelRatio || 1);
    let maxPixels = sharpCap;
    if (!isVisible) maxPixels = MAX_NEIGHBOUR_PDF_PIXELS;
    else if (this.slideFullPixels(slot, dpr) > sharpCap) maxPixels = MAX_ZOOMED_BASE_PDF_PIXELS;

    const scale = clampCanvasScale(slot.size.width, slot.size.height, slot.cssScale * dpr, maxPixels);
    if (Math.abs(entry.renderedScale - scale) < 0.01 && entry.pdfCanvas.width > 0) return;

    const ok = await this.renderPdfTask(
      entry,
      "renderTask",
      () => entry.pdfCanvas,
      scale,
      slot.size.width * scale,
      slot.size.height * scale,
    );
    if (ok) entry.renderedScale = scale;
  }

  private updateSlideViewportAndTile(
    entry: MountedSlide,
    slot: SlideSlot,
    sharpCap: number,
  ): void {
    const dpr = Math.max(1, this.viewWindow.devicePixelRatio || 1);
    const rect = this.computeTargetViewportForSlot(slot, dpr);

    if (entry.surfaceActive && !slideRectsNearlyEqual(entry.lastViewport, rect)) {
      entry.lastViewport = rect;
      entry.surface.setViewport(rect);
    }

    if (!rect || this.slideFullPixels(slot, dpr) <= sharpCap) {
      this.clearPdfTile(entry);
      return;
    }

    const scale = clampCanvasScale(rect.width, rect.height, slot.cssScale * dpr, sharpCap);
    const key = [
      Math.round(rect.x),
      Math.round(rect.y),
      Math.round(rect.width),
      Math.round(rect.height),
      scale.toFixed(3),
    ].join(":");
    if (entry.renderedTileKey === key && entry.pdfTileCanvas && entry.pdfTileCanvas.width > 0) return;

    const prepareTile = (): HTMLCanvasElement => {
      const tile = (entry.pdfTileCanvas ??= el("canvas", { class: "slide-ink-pdf-tile-canvas" }));
      if (!tile.parentElement) slot.cardEl.insertBefore(tile, entry.inkHost);
      Object.assign(tile.style, {
        left: `${(rect.x / slot.size.width) * 100}%`,
        top: `${(rect.y / slot.size.height) * 100}%`,
        width: `${(rect.width / slot.size.width) * 100}%`,
        height: `${(rect.height / slot.size.height) * 100}%`,
      });
      return tile;
    };
    void this.renderPdfTask(
      entry,
      "tileRenderTask",
      prepareTile,
      scale,
      rect.width * scale,
      rect.height * scale,
      [1, 0, 0, 1, -rect.x * scale, -rect.y * scale],
    ).then((ok) => {
      if (ok) entry.renderedTileKey = key;
    });
  }

  private refreshVisibleViewportsAndTiles(explicitSharpCap?: number): void {
    if (!this.scrollerEl || this.isInkActive) return;
    const sharpCap = explicitSharpCap ?? this.getMountedSharpCap();
    for (const [pageKey, entry] of this.mounted) {
      if (!entry.isVisible) continue;
      const slot = this.slotByKey.get(pageKey);
      if (slot) this.updateSlideViewportAndTile(entry, slot, sharpCap);
    }
  }

  private rescaleMountedSlides(refreshTiles: boolean): void {
    const dpr = Math.max(1, this.viewWindow.devicePixelRatio || 1);
    const sharpCap = this.getMountedSharpCap();
    for (const [pageKey, entry] of this.mounted) {
      const slot = this.slotByKey.get(pageKey);
      if (!slot) continue;
      if (entry.isVisible && entry.surfaceActive) {
        const visibleRect = this.computeTargetViewportForSlot(slot, dpr);
        entry.lastViewport = visibleRect;
        entry.surface.setViewport(visibleRect);
        entry.surface.setScale(slot.cssScale, dpr);
      }
      void this.renderPdfBaseSlide(entry, slot, entry.isVisible, sharpCap);
      if (entry.isVisible && refreshTiles) this.updateSlideViewportAndTile(entry, slot, sharpCap);
    }
  }

  handleSurfaceChange(pageKey: number, change: InkChange): void {
    const addedObjects = change.addedObjects ?? [];
    const removedObjects = change.removedObjects ?? [];
    if (
      change.added.length === 0 &&
      change.removed.length === 0 &&
      addedObjects.length === 0 &&
      removedObjects.length === 0
    ) {
      return;
    }
    const slot = this.slotByKey.get(pageKey);
    const current =
      this.slideInks.get(pageKey) ??
      createEmptySlideInk(pageKey, slot ? slot.size : { width: 1, height: 1 });
    const nextInk = applyLocalChange(
      current,
      change.added,
      change.removed,
      addedObjects,
      removedObjects,
    );
    this.slideInks.set(pageKey, nextInk);
    this.focusSlide(pageKey);
    this.markSlideDirty(nextInk);
    this.undoStack.push({
      slide: pageKey,
      added: change.added,
      removed: change.removed,
      addedObjects,
      removedObjects,
    });
    this.handleDeckMutated();
  }

  handleDeckMutated(): void {
    this.syncToolbar();
    this.scheduleSave();
    this.markLocalChange("ink");
  }

  private handleSurfaceActiveChange(active: boolean): void {
    this.isInkActive = active;
    this.selectionController?.setGestureActive(active);
    if (active) {
      this.scrollerEl?.scrollTo(this.lastScrollLeft, this.lastScrollTop);
      this.cancelPinchPan();
      this.clearTimer("save");
      this.clearTimer("pdfInkIdle");
      return;
    }

    for (const resolve of this.inkIdleWaiters.splice(0)) resolve();

    if ((this.pendingDeckReload || this.pendingPagesMerge) && !this.isDeckBusy()) {
      this.flushDeferredExternalChanges();
      if (this.reloadingDeck) return;
    }

    if (this.deckId && this.host.saveCoordinator.hasPending(this.deckId)) this.scheduleSave();
    if (this.pdfInkDirty) this.schedulePdfInkIdleSync();

    if (this.deferredRescaleNeeded || this.deferredSyncNeeded) {
      const needsRescale = this.deferredRescaleNeeded;
      this.deferredRescaleNeeded = false;
      this.deferredSyncNeeded = false;
      window.requestAnimationFrame(() => {
        if (this.isInkActive) return;
        this.syncVisibleSlides(needsRescale);
        if (needsRescale) this.rescaleMountedSlides(true);
      });
    }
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

  private scheduleBookmarkSave(): void {
    this.setTimer("bookmark", 300, () => this.persistCurrentBookmark());
  }

  private persistCurrentBookmark(): void {
    if ((!this.deckId && !this.deckFile) || this.slots.length === 0) return;
    const bookmark = this.currentBookmark();
    if (this.deckId) this.host.saveBookmark(this.deckId, bookmark);
    if (this.deckFile) this.host.saveBookmark(this.deckFile.path, bookmark);
  }

  private handleVaultFileChange(file: TAbstractFile): void {
    if (!(file instanceof TFile)) return;
    const normalized = normalizePath(file.path);

    if (this.waitingForPdfPath && normalized === this.waitingForPdfPath) {
      const session = ++this.loadSession;
      void this.loadPdfDeck(file, this.sourceFilePath ?? undefined, session);
      return;
    }

    if (this.deckFile && normalized === normalizePath(this.deckFile.path)) {
      if (
        this.writingOwnPdf ||
        this.host.pdfInkCoordinator?.isWritingPath(this.deckFile.path) ||
        matchesStat(this.ownPdfWriteStat, file.stat) ||
        this.host.pdfInkCoordinator?.isOwnWriteStat(this.deckFile.path, file.stat)
      ) {
        return;
      }
      if (this.isDeckBusy()) this.pendingDeckReload = true;
      else void this.reloadOpenPdfIfChanged();
      return;
    }

    if (!this.deckId) return;
    const folderPrefix = `${this.host.storage.deckFolderPath(this.deckId)}/`;
    if (!normalized.startsWith(folderPrefix)) return;

    const parsedPages = parsePagesFilename(file.name);
    if (parsedPages) {
      if (!parsedPages.isConflict && matchesStat(this.ownPagesWriteStat, file.stat)) return;
      if (this.isDeckBusy() || this.reloadingDeck) this.pendingPagesMerge = true;
      else void this.handleExternalPagesChange();
      return;
    }

    if (this.host.storage.isOwnWriteStat(normalized, file.stat)) return;

    if (parseLayersFilename(file.name)) {
      this.objectsController?.handleExternalLayersChange();
      return;
    }

    const imagesPrefix = `${this.host.storage.imagesFolderPath(this.deckId)}/`;
    if (normalized.startsWith(imagesPrefix)) {
      this.objectsController?.handleExternalImageAvailable(normalized.slice(imagesPrefix.length));
      return;
    }

    const parsed = parseSlideFilename(file.name);
    if (!parsed) return;

    const deckId = this.deckId;
    const deckPath = this.deckFile?.path;
    const sourcePath = this.sourceFilePath ?? undefined;
    const pageKey = parsed.slide;
    const fallbackSize = this.slotByKey.get(pageKey)?.size ?? { width: 1, height: 1 };

    void this.host.storage
      .mergeExternalSlide(deckId, pageKey, this.slideInks.get(pageKey), fallbackSize)
      .then(({ merged, changedInMemory }) => {
        if (this.deckId !== deckId) return;
        if (changedInMemory) {
          this.host.activityLog?.record({
            type: "external_merge",
            strokes: merged.strokes.length,
            changed: true,
          });
        }
        const latest = this.slideInks.get(pageKey);
        const finalInk = latest ? mergeSlideInk(latest, merged) : merged;

        if (!latest || !slideInkEquals(latest, finalInk)) this.slideInks.set(pageKey, finalInk);
        if (!slideInkEquals(finalInk, merged) && deckPath) {
          this.host.saveCoordinator.markDirty(deckId, deckPath, finalInk, sourcePath);
          this.scheduleSave();
        }
        this.syncMountedInk(pageKey, finalInk, latest);
        if (!latest || !objectListsHaveSameIds(latest.objects, finalInk.objects)) {
          this.objectsController?.refreshLayersPanel();
        }
        if (slideHasContent(finalInk) && isInsertedPageKey(pageKey) && !this.slotByKey.has(pageKey)) {
          if (this.deckPages.pages.some((p) => p.key === pageKey)) {
            void this.handleExternalPagesChange();
          } else {
            void this.scheduleUnlistedInkCheck(this.loadSession);
          }
        }
      });
  }

  private getActiveToolAndStyle(): { tool: ActiveTool; style: ToolStyle } {
    const s = this.host.getSettings();
    if (s.activeTool === "pencil") return { tool: "pencil", style: s.pencil };
    if (s.activeTool === "highlighter") return { tool: "highlighter", style: s.highlighter };
    if (s.activeTool === "eraser") return { tool: "eraser", style: { color: "#000000", width: 12 } };
    if (s.activeTool === "select" || s.activeTool === "text") {
      return { tool: s.activeTool, style: { color: "#2563eb", width: 2 } };
    }
    const preset = s.penPresets[s.selectedPenIndex] ?? s.penPresets[0];
    return {
      tool: "pen",
      style: { color: preset.color, width: preset.width, opacity: preset.opacity },
    };
  }

  private applyToolToMounted(): void {
    const { tool, style } = this.getActiveToolAndStyle();
    for (const entry of this.mounted.values()) entry.surface.setTool(tool, style);
  }

  private buildToolbarState() {
    const settings = this.host.getSettings();
    return {
      penPresets: settings.penPresets,
      selectedPenIndex: settings.selectedPenIndex,
      pencil: settings.pencil,
      highlighter: settings.highlighter,
      activeTool: settings.activeTool,
      canUndo: this.undoStack.canUndo(),
      canRedo: this.undoStack.canRedo(),
      currentSlide: this.slots.length > 0 ? this.currentSlide : 0,
      totalSlides: this.slots.length,
      layersOpen: this.objectsController?.isLayersPanelOpen() ?? false,
      activeLayerBlocked: this.objectsController?.isActiveLayerBlocked() ?? false,
    };
  }

  syncToolbar(): void {
    this.toolbar?.update(this.buildToolbarState());
  }

  private updateToolSettings(
    updater: (settings: SlideInkSettings) => void,
    clearSelection = false,
  ): void {
    if (clearSelection) this.selectionController?.clearSelection();
    void this.host.updateSettings(updater);
    this.applyToolToMounted();
    this.syncToolbar();
  }

  selectTool(tool: ActiveTool, clearSelection = false): void {
    this.updateToolSettings((s) => {
      s.activeTool = tool;
    }, clearSelection);
  }

  private selectPen(index: number): void {
    if (index < 0 || index > 2) return;
    this.updateToolSettings((s) => {
      s.activeTool = "pen";
      s.selectedPenIndex = index;
    }, true);
  }

  private undo(): void {
    this.applyHistory("undo");
  }

  private redo(): void {
    this.applyHistory("redo");
  }

  private applyHistory(direction: "undo" | "redo"): void {
    const getInk = (pageKey: number) => this.slideInks.get(pageKey);
    const transition =
      direction === "undo" ? this.undoStack.undo(getInk) : this.undoStack.redo(getInk);
    if (!transition) return;
    if (transition.kind === "page") {
      this.syncToolbar();
      void this.applyPageUndoRedo(transition.action, transition.pageKey);
      return;
    }
    if (transition.kind === "layer") {
      void this.objectsController?.applyLayerUndoRedo(
        transition.action,
        transition.layer,
        transition.slideUpdates,
      );
      return;
    }
    this.slideInks.set(transition.slide, transition.nextInk);
    this.markSlideDirty(transition.nextInk);
    this.syncMountedInk(transition.slide, transition.nextInk);
    this.handleDeckMutated();
    this.objectsController?.refreshLayersPanel();
  }

  private scrollToSlotTop(slot: SlideSlot): void {
    if (!this.scrollerEl) return;
    this.setScrollTop(Math.max(0, slot.top - SLIDE_GAP_PX));
    this.focusedPageKey = slot.pageKey;
    this.syncVisibleSlides(true);
  }

  private jumpSlide(delta: number): void {
    if (!this.scrollerEl || this.slots.length === 0 || this.isInkActive) return;
    const slot = this.slots[clamp(this.currentSlide + delta, 1, this.slots.length) - 1];
    if (!slot) return;
    this.scrollToSlotTop(slot);
    this.scheduleBookmarkSave();
  }

  private setZoomCentered(targetZoom: number): void {
    if (!this.scrollerEl || this.slots.length === 0) return;
    const rect = this.scrollerEl.getBoundingClientRect();
    this.commitZoomAtClientPoint(clampZoom(targetZoom), {
      x: rect.left + rect.width * 0.5,
      y: rect.top + rect.height * 0.5,
    });
  }

  private onWheel(event: WheelEvent): void {
    if (this.isInkActive || isPencilBusy()) {
      event.preventDefault();
      return;
    }
    if ((!event.ctrlKey && !event.metaKey) || !this.scrollerEl || !this.slidesEl || this.slots.length === 0) {
      return;
    }
    event.preventDefault();

    const nextZoom = clampZoom((this.previewZoom ?? this.zoom) * Math.exp(-event.deltaY * 0.01));
    const rect = this.scrollerEl.getBoundingClientRect();
    const ox = this.scrollerEl.scrollLeft + (event.clientX - rect.left);
    const oy = this.scrollerEl.scrollTop + (event.clientY - rect.top);
    this.previewZoom = nextZoom;
    this.slidesEl.style.transformOrigin = `${ox}px ${oy}px`;
    this.slidesEl.style.transform = `scale(${nextZoom / Math.max(0.05, this.zoom)})`;

    const cx = event.clientX;
    const cy = event.clientY;
    this.setTimer("zoomCommit", ZOOM_COMMIT_DEBOUNCE_MS, () => {
      this.commitZoomAtClientPoint(this.previewZoom ?? this.zoom, { x: cx, y: cy });
    });
  }

  private blockTouch(event: TouchEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.cancelPinchPan();
  }

  private onTouchStart(event: TouchEvent): void {
    releaseStalePencil(event);
    if (isPencilBusy()) return this.blockTouch(event);
    if (event.touches.length >= 2) {
      cancelActiveFingerPickups();
      this.pinchPan?.stopGlide();
      if (event.touches.length === 2) this.pinchPan?.start(event.touches);
      return;
    }
    if (this.isInkActive) return this.blockTouch(event);
    this.pinchPan?.stopGlide();
  }

  private onTouchMove(event: TouchEvent): void {
    if (isPencilBusy()) return this.blockTouch(event);
    if (this.isInkActive) {
      if (isFingerPickupActive() && event.touches.length === 1) return;
      return this.blockTouch(event);
    }
    if (!this.pinchPan?.active || event.touches.length !== 2) return;
    event.preventDefault();
    this.pinchPan.move(event.touches, performance.now());
  }

  private cancelPinchPan(): void {
    if (this.pinchPan?.active) this.clearZoomPreview();
    this.pinchPan?.cancel();
  }

  private clearZoomPreview(): void {
    this.previewZoom = null;
    if (this.slidesEl) {
      this.slidesEl.style.transform = "";
      this.slidesEl.style.transformOrigin = "";
    }
  }

  private pageKeyFromTarget(eventTarget: EventTarget | null): number | undefined {
    const card = asElement(eventTarget)?.closest<HTMLElement>(".slide-ink-slide");
    const pageKey = Number.parseInt(card?.dataset.pageKey ?? "", 10);
    return this.slotByKey.has(pageKey) ? pageKey : undefined;
  }

  private slotNearClientY(clientY: number): SlideSlot | null {
    let best: SlideSlot | null = null;
    let bestGap = Infinity;
    for (const slot of this.slots) {
      const rect = slot.cardEl.getBoundingClientRect();
      const gap = Math.max(rect.top - clientY, clientY - rect.bottom, 0);
      if (gap < bestGap) {
        best = slot;
        bestGap = gap;
      }
      if (gap === 0) break;
    }
    return best;
  }

  private commitZoomAtClientPoint(
    targetZoom: number,
    from: ClientPoint,
    to: ClientPoint = from,
  ): void {
    this.clearZoomPreview();
    if (!this.scrollerEl || !this.slidesEl) return;
    const slot = this.slotNearClientY(from.y);
    if (!slot) return;

    const before = slot.cardEl.getBoundingClientRect();
    const u = (from.x - before.left) / Math.max(1, before.width);
    const v = (from.y - before.top) / Math.max(1, before.height);
    const nextZoom = clampZoom(targetZoom);
    const zoomChanged = Math.abs(nextZoom - this.zoom) >= 0.002;
    if (zoomChanged) {
      this.zoom = nextZoom;
      this.applySlotLayout();
    }

    const after = slot.cardEl.getBoundingClientRect();
    this.scrollerEl.scrollLeft += after.left + u * after.width - to.x;
    this.scrollerEl.scrollTop += after.top + v * after.height - to.y;
    this.lastScrollLeft = this.scrollerEl.scrollLeft;
    this.lastScrollTop = this.scrollerEl.scrollTop;
    this.objectsController?.syncEditorLayout();
    if (!zoomChanged) {
      this.selectionController?.reposition();
      return;
    }

    if (this.isInkActive) {
      this.deferredRescaleNeeded = true;
    } else {
      this.syncVisibleSlides(true);
      this.rescaleMountedSlides(true);
      let totalCanvasPixels = getSharedInkCanvasPixels();
      for (const entry of this.mounted.values()) {
        totalCanvasPixels += entry.pdfCanvas.width * entry.pdfCanvas.height;
        if (entry.pdfTileCanvas) {
          totalCanvasPixels += entry.pdfTileCanvas.width * entry.pdfTileCanvas.height;
        }
        for (const c of entry.inkHost.querySelectorAll("canvas")) totalCanvasPixels += c.width * c.height;
      }
      this.host.activityLog?.record({
        type: "zoom_changed",
        zoom: round2(this.zoom),
        totalCanvasPixels,
        mountedSlides: this.mounted.size,
      });
    }
    this.scheduleBookmarkSave();
  }
}
