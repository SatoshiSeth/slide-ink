import {
  Notice,
  Plugin,
  TFile,
  TFolder,
  apiVersion,
  normalizePath,
  type Command,
  type TAbstractFile,
  type WorkspaceLeaf,
} from "obsidian";
import type { ActiveTool, ToolStyle } from "./contracts";
import {
  formatConvertWarningsNotice,
  formatKeptCopyNotice,
  inspectExistingConvertedPdf,
  moveConvertedPdfOnRename,
  openConvertedDeck,
  resolvePptxSourceFile,
} from "./deck/convertSource";
import { exportDeckPdfToVault, exportDeckPptxToVault } from "./deck/exportVaultDeck";
import { computeDeckId, convertedPdfPathForSource, isConvertibleExtension } from "./deck/id";
import { PdfInkCoordinator } from "./deck/pdfInkCoordinator";
import {
  createVaultPdfWriteJournalStore,
  type BinaryVaultFileAdapter,
} from "./deck/pdfInkRecovery";
import { InkSaveCoordinator } from "./deck/saveCoordinator";
import { InkStorage } from "./deck/storage";
import {
  CONVERTIBLE_EXTENSIONS,
  DECK_VIEW_TYPE,
  DEFAULT_SETTINGS,
  PENCIL_TEST_VIEW_TYPE,
  type SlideInkSettings,
} from "./deck/types";
import { drainInkCounters } from "./ink/counters";
import { PresentController } from "./present/PresentController";
import { clampNotesFontSize, type SpeakerNotes } from "./present/notes";
import { ActivityLog, createObsidianLocalStorage } from "./report/activityLog";
import { detectPlatformKind } from "./report/environment";
import { createDefaultReportDraft, type ReportDraft } from "./report/formatReport";
import { ActivityLogModal, ReportModal } from "./report/ReportModal";
import { SlideInkSettingTab } from "./report/SettingsTab";
import { errorMessage } from "./util/errors";
import { clamp, isFiniteNumber } from "./util/numbers";
import {
  DeckView,
  clearDeckViewSessionState,
  type DeckViewBookmarkWithKey,
  type DeckViewHost,
} from "./view/DeckView";
import {
  GoogleSlidesImportModal,
  LargePdfInkModal,
  PickPdfModal,
  ReconvertConfirmModal,
} from "./view/Modals";
import { NewDeckModal } from "./view/NewDeckModal";
import { registerDeckInObsidianNewMenus } from "./view/obsidianNewMenu";
import { PencilTestView } from "./view/PencilTestView";
import { inkModule, isPencilBusy } from "./view/inkModule";

const VALID_ACTIVE_TOOLS = new Set<ActiveTool>(["pen", "pencil", "highlighter", "eraser", "select"]);

const REMOVE_INK_NOTICES: Record<string, string> = {
  removed: "Removed ink from this PDF. Your notes are still kept in Slide Ink.",
  unchanged: "No Slide Ink annotations found in this PDF. Ink will not be written back for this deck.",
  skipped: "This PDF changed while removing ink. Please try again.",
};

const SHOW_INK_NOTICES: Record<string, string> = {
  written: "Slide Ink annotations are now shown in this PDF.",
  removed: "This deck has no ink to show in the PDF.",
  unchanged: "Slide Ink annotations are already up to date in this PDF.",
  "large-declined": "Left this large PDF unchanged. Your notes are still kept in Slide Ink.",
  busy: "Could not write to this PDF right now. Try again when idle.",
  "stroke-active": "Could not write to this PDF right now. Try again when idle.",
  "changed-during-write": "This PDF changed on disk while writing. Please try again.",
  "original-changed": "This PDF changed on disk while writing. Please try again.",
};

function isDeckSourceFile(file: TFile | null): file is TFile {
  if (!file) return false;
  return file.extension.toLowerCase() === "pdf" || isConvertibleExtension(file.extension);
}

function parseToolStyle(raw: unknown, fallback: ToolStyle, defaultOpacity: number): ToolStyle {
  const candidate = raw as Partial<ToolStyle> | null | undefined;
  if (!candidate || typeof candidate.color !== "string" || typeof candidate.width !== "number") {
    return fallback;
  }
  const opacity = isFiniteNumber(candidate.opacity)
    ? clamp(Math.round(candidate.opacity * 100) / 100, 0.05, 1)
    : (fallback.opacity ?? defaultOpacity);
  return {
    color: candidate.color,
    width: candidate.width > 0 ? candidate.width : fallback.width,
    opacity,
  };
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
}

export default class SlideInkPlugin extends Plugin implements DeckViewHost {
  storage!: InkStorage;
  saveCoordinator!: InkSaveCoordinator;
  pdfInkCoordinator!: PdfInkCoordinator;
  pdfJournalVaultId = "";
  activityLog!: ActivityLog;
  private pluginSettings: SlideInkSettings = structuredClone(DEFAULT_SETTINGS);
  private reportDraft: ReportDraft = createDefaultReportDraft();
  private persistTimer: number | null = null;
  private activePresentation: PresentController | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();

    const localStorage = createObsidianLocalStorage(this.app);
    this.activityLog = new ActivityLog({
      storage: localStorage,
      isPencilActive: () => isPencilBusy(),
      drainInkCounters: () => drainInkCounters(),
    });
    const mainDoc = this.app.workspace.containerEl?.ownerDocument;
    this.activityLog.startSession({
      platform: detectPlatformKind(),
      pluginVersion: this.manifest.version,
      obsidianVersion: typeof apiVersion === "string" ? apiVersion : "unknown",
      initiallyHidden: mainDoc?.visibilityState === "hidden",
    });

    if (typeof window !== "undefined") {
      this.register(this.activityLog.attachGlobalErrorHandlers(window));
      this.registerDomEvent(window, "pagehide", () => this.activityLog.handlePageHide());
    }
    if (mainDoc) {
      this.registerDomEvent(mainDoc, "visibilitychange", () =>
        this.activityLog.handleVisibilityChange(mainDoc.visibilityState === "hidden"),
      );
    }

    this.storage = new InkStorage({
      adapter: this.app.vault.adapter,
      onCorruptBackup: ({ originalPath, backupPath, isConflict }) => {
        this.activityLog.record({
          type: "corrupt_ink_quarantined",
          isConflict: Boolean(isConflict),
        });
        new Notice(
          `Slide Ink could not parse ${originalPath} and saved a backup copy at ${backupPath}.`,
          8000,
        );
      },
      onConflictMerged: ({ conflictCount, strokeCount }) => {
        this.activityLog.record({
          type: "conflict_copy_merged",
          copies: conflictCount,
          strokes: strokeCount,
        });
      },
    });

    this.saveCoordinator = new InkSaveCoordinator({
      storage: this.storage,
      onSaveError: (error) => {
        new Notice(
          `Slide Ink could not save changes (${errorMessage(error)}). Retrying automatically.`,
          6000,
        );
      },
      onSaveFinished: ({ durationMs, retriedAttempts }) => {
        if (retriedAttempts > 0) {
          this.activityLog.record({ type: "save_retried", attempt: retriedAttempts, ok: true });
        }
        this.activityLog.recordSaveFinished(durationMs);
      },
      onSaveAttemptFailed: ({ attempt, retrying, isFirstFailure, error }) => {
        if (!isFirstFailure) return;
        this.activityLog.record({ type: "save_failed", attempt, retrying });
        this.activityLog.recordError(error, "plugin");
      },
    });

    const vaultJournal = createVaultPdfWriteJournalStore(localStorage);
    this.pdfJournalVaultId = vaultJournal.vaultId;
    this.pdfInkCoordinator = new PdfInkCoordinator({
      vault: this.createBinaryVaultAdapter(),
      journal: vaultJournal.store,
      storage: this.storage,
      saveCoordinator: this.saveCoordinator,
      strokeOutline: (stroke) => inkModule.strokeOutline(stroke),
      getSettings: () => this.getSettings(),
      updateSettings: (updater) => this.updateSettings(updater),
      isBusy: () => isPencilBusy(),
      confirmLargePdf: (byteLength) =>
        new Promise((resolve) => new LargePdfInkModal(this.app, byteLength, resolve).open()),
      notify: (message, timeoutMs) => {
        new Notice(message, timeoutMs);
      },
      activityLog: this.activityLog,
      reuseStore: localStorage,
    });
    this.pdfInkCoordinator.addBusyGuard(() => this.activePresentation !== null);
    this.app.workspace.onLayoutReady(() => void this.pdfInkCoordinator.recoverAll());

    this.addSettingTab(new SlideInkSettingTab(this.app, this));
    this.registerView(DECK_VIEW_TYPE, (leaf) => new DeckView(leaf, this));
    this.registerView(PENCIL_TEST_VIEW_TYPE, (leaf) => new PencilTestView(leaf));

    for (const ext of CONVERTIBLE_EXTENSIONS) {
      try {
        this.registerExtensions([ext], DECK_VIEW_TYPE);
      } catch {
        void 0;
      }
    }

    this.addRibbonIcon("file-plus", "New deck", () => this.openNewDeckModal());
    registerDeckInObsidianNewMenus(this.app, this, () => this.openNewDeckModal());

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (file instanceof TFolder) {
          menu.addItem((item) =>
            item.setTitle("New deck").setIcon("file-plus").onClick(() => this.openNewDeckModal(file)),
          );
          return;
        }
        if (!(file instanceof TFile)) return;
        if (isDeckSourceFile(file)) {
          menu.addItem((item) =>
            item
              .setTitle("Open in Slide Ink")
              .setIcon("pen-tool")
              .onClick(() => void this.openFileInSlideInk(file)),
          );
        }
        const pptxSource = resolvePptxSourceFile(this.app, file);
        if (pptxSource) {
          menu.addItem((item) =>
            item
              .setTitle("Convert PowerPoint again")
              .setIcon("refresh-cw")
              .onClick(() => void this.reconvertPowerPoint(pptxSource)),
          );
        }
      }),
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => void this.handleSourceRename(file, oldPath)),
    );

    this.registerCommands();
  }

  private registerCommands(): void {
    const deckCommand = (
      id: string,
      name: string,
      run: (view: DeckView) => unknown,
    ): Command => ({
      id,
      name,
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(DeckView);
        if (!view?.hasLoadedDeck()) return false;
        if (!checking) void run(view);
        return true;
      },
    });

    const pdfCommand = (
      id: string,
      name: string,
      run: (file: TFile, view: DeckView | undefined) => unknown,
      canRun?: (view: DeckView | undefined) => boolean,
    ): Command => ({
      id,
      name,
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(DeckView) ?? undefined;
        const activeFile = this.app.workspace.getActiveFile();
        const file =
          view?.getDeckFile() ??
          (activeFile && activeFile.extension.toLowerCase() === "pdf" ? activeFile : null);
        if (!file || (canRun && !canRun(view))) return false;
        if (!checking) void run(file, view);
        return true;
      },
    });

    const commands: Command[] = [
      { id: "new-deck", name: "New deck", callback: () => this.openNewDeckModal() },
      deckCommand("add-slide-before", "Add slide before current slide", (v) =>
        v.insertSlideBeforeCurrent(),
      ),
      deckCommand("add-slide-after", "Add slide after current slide", (v) =>
        v.insertSlideAfterCurrent(),
      ),
      deckCommand("add-page", "Add slide at the end", (v) => v.addPage()),
      {
        id: "open-pdf",
        name: "Open PDF",
        callback: () => {
          const activeFile = this.app.workspace.getActiveFile();
          if (isDeckSourceFile(activeFile)) {
            void this.openFileInSlideInk(activeFile);
            return;
          }
          new PickPdfModal(this.app, (file) => void this.openFileInSlideInk(file)).open();
        },
      },
      {
        id: "import-google-slides",
        name: "Import Google Slides deck",
        callback: () => {
          new GoogleSlidesImportModal(
            this.app,
            (file) => void this.openFileInSlideInk(file),
            (ok) => this.activityLog.record({ type: "import_result", ok, source: "google_slides" }),
          ).open();
        },
      },
      pdfCommand("export-pdf", "Export deck with ink to PDF", (file, view) =>
        this.runExport("pdf", view?.getDeckFile() ? view : null, file),
      ),
      pdfCommand("export-pptx", "Export deck with ink to PowerPoint", (file, view) =>
        this.runExport("pptx", view?.getDeckFile() ? view : null, file),
      ),
      pdfCommand("remove-ink-from-pdf", "Remove ink from this PDF", (file, view) =>
        this.runRemoveInkFromPdf(file, view),
      ),
      pdfCommand(
        "show-ink-in-pdf",
        "Show ink in this PDF",
        (file, view) => this.runShowInkInPdf(file, view),
        (view) => {
          const knownId = view?.getDeckId();
          return (
            !knownId ||
            this.pdfInkCoordinator.isDeckOptedOut(knownId) ||
            this.pluginSettings.writeInkToPdf === false
          );
        },
      ),
      {
        id: "convert-powerpoint-again",
        name: "Convert PowerPoint again",
        checkCallback: (checking) => {
          const sourceFile = this.findActivePptxSourceFile();
          if (!sourceFile) return false;
          if (!checking) void this.reconvertPowerPoint(sourceFile);
          return true;
        },
      },
      { id: "run-pencil-test", name: "Run Pencil test", callback: () => void this.openPencilTestView() },
      {
        id: "report-feedback",
        name: "Report a problem or send feedback",
        callback: () => this.openReportModal(),
      },
      {
        id: "present-deck",
        name: "Present deck",
        checkCallback: (checking) => {
          const view = this.app.workspace.getActiveViewOfType(DeckView);
          const readyView = view?.getPresentationDeck() ? view : null;
          const activeFile = this.app.workspace.getActiveFile();
          const targetFile = isDeckSourceFile(activeFile) ? activeFile : null;
          if (!readyView && !targetFile) return false;
          if (!checking) {
            if (readyView) this.presentDeckView(readyView);
            else if (targetFile) void this.openAndPresentFile(targetFile);
          }
          return true;
        },
      },
    ];
    for (const command of commands) this.addCommand(command);
  }

  onunload(): void {
    const session = this.activePresentation;
    this.activePresentation = null;
    if (session) void session.exit();
    this.pdfInkCoordinator?.dispose();
    if (this.persistTimer !== null) {
      window.clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.saveCoordinator) {
      void this.saveCoordinator.flushAll();
      this.saveCoordinator.dispose();
    }
    this.activityLog?.handleUnload();
    clearDeckViewSessionState();
  }

  openNewDeckModal(folder?: TFolder): NewDeckModal {
    const modal = new NewDeckModal({
      app: this.app,
      folder,
      onCreated: ({ file, style }) => {
        this.activityLog.record({ type: "deck_created", style, pages: 1 });
        void this.openFileInSlideInk(file);
      },
      onError: (error) => this.activityLog.recordError(error, "plugin"),
    });
    modal.open();
    return modal;
  }

  openReportModal(options?: { showGitHubButton?: boolean }): ReportModal {
    const modal = new ReportModal({
      app: this.app,
      pluginVersion: this.manifest.version,
      getSettings: () => this.getSettings(),
      activityLog: this.activityLog,
      draft: this.reportDraft,
      showGitHubButton: options?.showGitHubButton,
    });
    modal.open();
    return modal;
  }

  openActivityLogModal(onChanged?: () => void): ActivityLogModal {
    const modal = new ActivityLogModal(this.app, this.activityLog, onChanged);
    modal.open();
    return modal;
  }

  presentDeckView(
    view: DeckView,
    options?: {
      preferredMode?: "auto" | "single" | "dual";
      notes?: SpeakerNotes;
      disableNativeFullscreen?: boolean;
    },
  ): PresentController | null {
    const active = this.activePresentation;
    if (active?.isExiting()) {
      void active.exit().then(() => this.presentDeckView(view, options));
      return null;
    }
    if (active) return active;
    let controllerRef: PresentController | null = null;
    const deck = view.beginPresentation(() => controllerRef?.detachFromDeckView());
    if (!deck) {
      new Notice("Open a PDF deck in Slide Ink before presenting.");
      return null;
    }
    const controller = new PresentController({
      host: this,
      deck,
      preferredMode: options?.preferredMode,
      notes: options?.notes,
      disableNativeFullscreen: options?.disableNativeFullscreen,
      onExit: (result) => {
        if (this.activePresentation === controller) this.activePresentation = null;
        if (!controller.isDetachedFromDeckView()) {
          view.returnFromPresentation(
            result.lastSlide,
            result.slideInks,
            result.inkChanged,
            result.lastPageKey,
          );
          return;
        }
        void this.pdfInkCoordinator.scheduleSync({
          pdfPath: result.deckPath,
          deckId: deck.deckId,
          extraInk: result.slideInks,
          extraPages: deck.deckPages,
          sourcePath: result.sourcePath,
          hadLocalInkChange: result.inkChanged || deck.hadLocalInkChange,
          hadLocalPagesChange: deck.hadLocalPagesChange,
          trigger: "close",
        });
      },
    });
    controllerRef = controller;
    this.activePresentation = controller;
    controller.start();
    return controller;
  }

  getActivePresentation(): PresentController | null {
    return this.activePresentation;
  }

  private async openAndPresentFile(file: TFile): Promise<void> {
    const leaf = await this.openFileInSlideInk(file, false);
    if (!(leaf.view instanceof DeckView)) return;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (leaf.view.getPresentationDeck()) {
        this.presentDeckView(leaf.view);
        return;
      }
      await new Promise((r) => window.setTimeout(r, 100));
    }
    new Notice("Deck is still loading. Try Present deck again once it opens.");
  }

  getSettings(): SlideInkSettings {
    return this.pluginSettings;
  }

  async updateSettings(updater: (settings: SlideInkSettings) => void): Promise<void> {
    updater(this.pluginSettings);
    await this.saveData(this.pluginSettings);
  }

  getBookmark(key: string): DeckViewBookmarkWithKey | undefined {
    return this.pluginSettings.viewStates[key];
  }

  saveBookmark(key: string, bookmark: DeckViewBookmarkWithKey): void {
    this.pluginSettings.viewStates[key] = { ...bookmark };
    if (this.persistTimer !== null) window.clearTimeout(this.persistTimer);
    this.persistTimer = window.setTimeout(() => {
      this.persistTimer = null;
      void this.saveData(this.pluginSettings);
    }, 400);
  }

  async openFileInSlideInk(file: TFile, newLeaf = false): Promise<WorkspaceLeaf> {
    return this.openViewInLeaf(this.app.workspace.getLeaf(newLeaf), DECK_VIEW_TYPE, {
      file: file.path,
    });
  }

  async openPencilTestView(): Promise<WorkspaceLeaf> {
    const leaf =
      this.app.workspace.getLeavesOfType(PENCIL_TEST_VIEW_TYPE)[0] ?? this.app.workspace.getLeaf(true);
    return this.openViewInLeaf(leaf, PENCIL_TEST_VIEW_TYPE);
  }

  private async openViewInLeaf(
    leaf: WorkspaceLeaf,
    type: string,
    state?: Record<string, unknown>,
  ): Promise<WorkspaceLeaf> {
    await leaf.setViewState(state ? { type, active: true, state } : { type, active: true });
    await this.app.workspace.revealLeaf(leaf);
    return leaf;
  }

  private createBinaryVaultAdapter(): BinaryVaultFileAdapter {
    const adapter = this.app.vault.adapter;
    return {
      exists: (p) => adapter.exists(p),
      stat: async (p) => {
        const st = await adapter.stat(p);
        return st ? { mtime: st.mtime, size: st.size } : null;
      },
      readBinary: (p) => {
        const af = this.app.vault.getAbstractFileByPath(p);
        return af instanceof TFile ? this.app.vault.readBinary(af) : adapter.readBinary(p);
      },
      writeBinary: async (p, data) => {
        const af = this.app.vault.getAbstractFileByPath(p);
        if (af instanceof TFile) await this.app.vault.modifyBinary(af, data);
        else await adapter.writeBinary(p, data);
      },
    };
  }

  private findActivePptxSourceFile(): TFile | null {
    const view = this.app.workspace.getActiveViewOfType(DeckView);
    if (view) {
      const fromViewFile = resolvePptxSourceFile(this.app, view.file);
      if (fromViewFile) return fromViewFile;
      if (view.sourceFilePath) {
        const af = this.app.vault.getAbstractFileByPath(normalizePath(view.sourceFilePath));
        if (af instanceof TFile && af.extension.toLowerCase() === "pptx") return af;
      }
      const fromDeck = resolvePptxSourceFile(this.app, view.getDeckFile());
      if (fromDeck) return fromDeck;
    }
    return resolvePptxSourceFile(this.app, this.app.workspace.getActiveFile());
  }

  private async handleSourceRename(file: TAbstractFile, oldPath: string): Promise<void> {
    if (!(file instanceof TFile)) return;
    try {
      await moveConvertedPdfOnRename(this.app, file, oldPath, this.storage);
    } catch (error) {
      this.activityLog.recordError(error, "plugin");
    }
  }

  async reconvertPowerPoint(sourceFile: TFile): Promise<void> {
    try {
      const info = await inspectExistingConvertedPdf(
        this.app,
        sourceFile,
        this.storage,
        this.saveCoordinator,
      );
      if (info.pdfFile && (!info.madeByBuiltIn || info.hasInk)) {
        const confirmed = await new Promise<boolean>((resolve) =>
          new ReconvertConfirmModal(
            this.app,
            info.pdfFile!.name,
            sourceFile.name,
            { madeByBuiltIn: info.madeByBuiltIn, hasInk: info.hasInk },
            resolve,
          ).open(),
        );
        if (!confirmed) return;
      }

      const targetPdfPath = normalizePath(convertedPdfPathForSource(sourceFile.path));
      const matchingViews: DeckView[] = [];
      for (const leaf of this.app.workspace.getLeavesOfType(DECK_VIEW_TYPE)) {
        const view = leaf.view;
        if (!(view instanceof DeckView)) continue;
        const matches =
          view.file?.path === sourceFile.path ||
          view.sourceFilePath === sourceFile.path ||
          view.getDeckFile()?.path === targetPdfPath;
        if (matches) {
          matchingViews.push(view);
          await view.flushPendingSaves();
        }
      }

      let progressNotice: Notice | null = null;
      let progressText = `Converting ${sourceFile.name}...`;
      const showNotice = () => {
        if (progressNotice) progressNotice.setMessage(progressText);
        else progressNotice = new Notice(progressText, 0);
      };
      const progressTimer = window.setTimeout(showNotice, 150);

      let result;
      try {
        result = await openConvertedDeck(
          this.app,
          sourceFile,
          (done, total) => {
            progressText =
              total > 0
                ? `Converting ${sourceFile.name}: slide ${done} of ${total}`
                : `Converting ${sourceFile.name}...`;
            progressNotice?.setMessage(progressText);
          },
          {
            force: true,
            pdfInkCoordinator: this.pdfInkCoordinator,
            storage: this.storage,
            saveCoordinator: this.saveCoordinator,
            activityLog: this.activityLog,
          },
        );
      } finally {
        window.clearTimeout(progressTimer);
        if (progressNotice) (progressNotice as Notice).hide();
      }

      if (result.warnings.length > 0) {
        const noticeText = formatConvertWarningsNotice(result.warnings);
        if (noticeText) new Notice(noticeText, 7000);
      }
      if (result.keptCopyPath) new Notice(formatKeptCopyNotice(result.keptCopyPath), 9000);

      if (matchingViews.length > 0) {
        for (const view of matchingViews) {
          await view.reloadConvertedDeck(result.pdfFile, sourceFile.path);
        }
      } else {
        await this.openFileInSlideInk(sourceFile);
      }
    } catch (error) {
      new Notice(`Could not convert ${sourceFile.name}: ${errorMessage(error)}`, 7000);
    }
  }

  private async runRemoveInkFromPdf(pdfFile: TFile, deckView?: DeckView): Promise<void> {
    await deckView?.flushPendingSaves();
    const outcome = await this.pdfInkCoordinator.removeInkFromPdf({
      pdfPath: pdfFile.path,
      deckId: deckView?.getDeckId() ?? undefined,
    });
    const text = REMOVE_INK_NOTICES[outcome.status];
    if (text) new Notice(text);
    else if (outcome.status === "failed") {
      new Notice(`Could not remove ink from PDF: ${errorMessage(outcome.error)}`);
    }
  }

  private async runShowInkInPdf(pdfFile: TFile, deckView?: DeckView): Promise<void> {
    await deckView?.flushPendingSaves();
    const deckId =
      deckView?.getDeckId() ?? (await computeDeckId(await this.app.vault.readBinary(pdfFile)));
    await this.pdfInkCoordinator.enableInkForDeck(deckId);
    const outcome = deckView
      ? await deckView.triggerPdfInkSync("manual")
      : await this.pdfInkCoordinator.syncDeckInkToPdf({
          pdfPath: pdfFile.path,
          deckId,
          hadLocalInkChange: true,
          trigger: "manual",
        });
    if (!outcome) return;
    if (outcome.status === "failed") {
      new Notice(`Could not show ink in this PDF: ${errorMessage(outcome.error)}`);
      return;
    }
    const key = outcome.status === "skipped" ? outcome.reason : outcome.status;
    if (SHOW_INK_NOTICES[key]) new Notice(SHOW_INK_NOTICES[key]);
  }

  private async runExport(
    kind: "pdf" | "pptx",
    deckView: DeckView | null,
    pdfFile: TFile,
  ): Promise<void> {
    try {
      if (deckView) {
        if (kind === "pdf") await deckView.exportToPdf();
        else await deckView.exportToPptx();
        return;
      }
      const opts = {
        app: this.app,
        pdfFile,
        storage: this.storage,
        saveCoordinator: this.saveCoordinator,
        activityLog: this.activityLog,
      };
      if (kind === "pdf") await exportDeckPdfToVault(opts);
      else await exportDeckPptxToVault(opts);
    } catch (error) {
      if (kind === "pptx" && error instanceof Error && error.name === "PptxExportError") return;
      const label = kind === "pdf" ? "PDF" : "PowerPoint";
      new Notice(`Could not export ${label}: ${errorMessage(error)}`);
    }
  }

  private async loadSettings(): Promise<void> {
    const raw = (await this.loadData()) as Partial<SlideInkSettings> | null;
    const defaults = structuredClone(DEFAULT_SETTINGS);
    if (!raw || typeof raw !== "object") {
      this.pluginSettings = defaults;
      return;
    }

    const presets = defaults.penPresets;
    if (Array.isArray(raw.penPresets)) {
      for (let i = 0; i < 3; i++) {
        const candidate = raw.penPresets[i];
        const fallback = presets[i]!;
        const parsed = parseToolStyle(candidate, fallback, 1);
        if (parsed !== fallback && candidate) {
          presets[i] = {
            id: typeof candidate.id === "string" ? candidate.id : fallback.id,
            label: typeof candidate.label === "string" ? candidate.label : fallback.label,
            ...parsed,
          };
        }
      }
    }

    this.pluginSettings = {
      penPresets: presets,
      selectedPenIndex:
        typeof raw.selectedPenIndex === "number" &&
        raw.selectedPenIndex >= 0 &&
        raw.selectedPenIndex <= 2
          ? raw.selectedPenIndex
          : defaults.selectedPenIndex,
      pencil: parseToolStyle(raw.pencil, defaults.pencil, 1),
      highlighter: parseToolStyle(raw.highlighter, defaults.highlighter, 0.34),
      activeTool:
        raw.activeTool && VALID_ACTIVE_TOOLS.has(raw.activeTool)
          ? raw.activeTool
          : defaults.activeTool,
      viewStates:
        raw.viewStates && typeof raw.viewStates === "object" ? { ...raw.viewStates } : {},
      writeInkToPdf:
        typeof raw.writeInkToPdf === "boolean" ? raw.writeInkToPdf : defaults.writeInkToPdf,
      pdfInkOptOutDecks: stringArray(raw.pdfInkOptOutDecks),
      largePdfApprovedDecks: stringArray(raw.largePdfApprovedDecks),
      presenterNotesFontSize: clampNotesFontSize(raw.presenterNotesFontSize),
    };
  }
}
