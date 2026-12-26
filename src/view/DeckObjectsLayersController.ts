import { Notice, TFile } from "obsidian";
import type {
  DeckLayer,
  DeckLayersFile,
  ImageAssetProvider,
  SlideImage,
  SlideInk,
  SlideRect,
  SlideTextBox,
} from "../contracts";
import { generateStrokeId } from "../deck/id";
import {
  addLayer,
  createDefaultDeckLayers,
  deckLayersEquals,
  deleteLayer,
  findLayerById,
  getDefaultLayerId,
  getLiveLayers,
  isItemLayerHidden,
  isItemLayerLocked,
  renameLayer,
  reorderLayer,
  resolveItemLayerId,
  restoreLayer,
  setLayerHidden,
  setLayerLocked,
} from "../deck/layers";
import { applyLocalChange, createEmptySlideInk } from "../deck/merge";
import { computePlacedImageRect, prepareImageForDeck } from "../ink/imageImport";
import { DeckImageLoader, imageFilesOf } from "../ink/imageLoader";
import { replaceObjectPreservingOrigin } from "../ink/selection";
import { DEFAULT_TEXT_FONT_SIZE } from "../ink/textLayout";
import { el } from "../ui/dom";
import { errorMessage } from "../util/errors";
import type { DeckView } from "./DeckView";
import { DeleteLayerModal, VaultImagePickerModal, isVaultImageFile } from "./ImagePickerModal";
import { LayersPanel } from "./LayersPanel";
import { TextBoxEditor } from "./TextBoxEditor";
import type { LayerSlideRemoval } from "./UndoStack";

const BLOCKED_NOTICE_COOLDOWN_MS = 1800;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|heic|heif|bmp)$/i;

export class DeckObjectsLayersController {
  private readonly view: DeckView;
  private readonly layersPanel: LayersPanel;
  private readonly fileInputEl: HTMLInputElement;
  private layersFile: DeckLayersFile = createDefaultDeckLayers(0);
  private activeLayerId: string = getDefaultLayerId();
  private imageLoader: DeckImageLoader | null = null;
  private textEditor: TextBoxEditor | null = null;
  private lastBlockedNoticeAt = -Infinity;

  constructor(view: DeckView) {
    this.view = view;

    this.layersPanel = new LayersPanel(view.contentEl, {
      onSelectActive: (layerId) => {
        const found = findLayerById(this.layersFile.layers, layerId);
        if (!found || found.deleted) return;
        this.activeLayerId = found.id;
        this.finishLayerMutation(true, false, true);
      },
      onAddLayer: () => {
        const { file, layer } = addLayer(this.layersFile);
        this.activeLayerId = layer.id;
        void this.applyLayerEdit(file, true, false, true);
      },
      onRenameLayer: (layerId, name) =>
        void this.applyLayerEdit(renameLayer(this.layersFile, layerId, name)),
      onToggleHidden: (layerId, hidden) =>
        void this.applyLayerEdit(setLayerHidden(this.layersFile, layerId, hidden), true, true, true),
      onToggleLocked: (layerId, locked) =>
        void this.applyLayerEdit(setLayerLocked(this.layersFile, layerId, locked), true, false, true),
      onReorderLayer: (layerId, dir) =>
        void this.applyLayerEdit(reorderLayer(this.layersFile, layerId, dir), true, true),
      onDeleteLayer: (layerId) => void this.handleDeleteLayer(layerId),
      onMoveSelectionToLayer: (layerId) => {
        this.view.selectionController?.moveSelectionToLayer(layerId);
        this.refreshLayersPanel();
      },
      onClose: () => this.view.syncToolbar(),
    });

    this.fileInputEl = el("input", {
      class: "slide-ink-hidden-file-input",
      data: { testid: "image-file-input" },
      attrs: { type: "file", accept: "image/*", "aria-hidden": "true", tabindex: "-1" },
      on: {
        change: () => {
          const file = this.fileInputEl.files?.[0];
          this.fileInputEl.value = "";
          if (file) void this.insertImageFromFile(file);
        },
      },
    });
    view.contentEl.appendChild(this.fileInputEl);
  }

  getLayers(): readonly DeckLayer[] {
    return this.layersFile.layers;
  }

  getActiveLayerId(): string {
    return this.activeLayerId;
  }

  isActiveLayerBlocked(): boolean {
    return this.isLayerBlocked(this.activeLayerId);
  }

  isLayersPanelOpen(): boolean {
    return this.layersPanel.isOpen();
  }

  getImageProvider(): ImageAssetProvider | undefined {
    return this.imageLoader ?? undefined;
  }

  async loadForDeck(deckId: string): Promise<void> {
    this.resetForDeck();
    this.imageLoader = this.createImageProvider(deckId);
    const layersFile = await this.view.host.storage.loadDeckLayers(deckId);
    if (this.view.getDeckId() !== deckId) return;
    this.layersFile = layersFile;
    this.activeLayerId = getDefaultLayerId(this.layersFile.layers);
    this.pushLayersToMounted();
    this.view.syncToolbar();
  }

  trimImages(mountedSlides: Iterable<number>): void {
    if (!this.imageLoader) return;
    const keep = new Set<string>();
    for (const slide of mountedSlides) {
      for (const file of imageFilesOf(this.view.slideInks.get(slide)?.objects)) keep.add(file);
    }
    this.imageLoader.trim(keep);
  }

  createImageProvider(deckId: string): DeckImageLoader {
    return new DeckImageLoader((filename) => this.view.host.storage.readImageAsset(deckId, filename));
  }

  resetForDeck(): void {
    this.finishActiveTextEdit();
    this.layersPanel.close();
    this.imageLoader?.dispose();
    this.imageLoader = null;
    this.layersFile = createDefaultDeckLayers(0);
    this.activeLayerId = getDefaultLayerId(this.layersFile.layers);
  }

  destroy(): void {
    this.resetForDeck();
    this.layersPanel.destroy();
    this.fileInputEl.remove();
  }

  followWindow(): void {
    this.finishActiveTextEdit();
    this.layersPanel.close();
  }

  notifyBlockedDraw(reason: "hidden" | "locked"): void {
    const now = performance.now();
    if (now - this.lastBlockedNoticeAt < BLOCKED_NOTICE_COOLDOWN_MS) return;
    this.lastBlockedNoticeAt = now;
    new Notice(
      reason === "hidden"
        ? "Active layer is hidden. Show it or choose another layer to draw."
        : "Active layer is locked. Unlock it or choose another layer to draw.",
      3000,
    );
  }

  toggleLayersPanel(anchorEl?: HTMLElement | null): void {
    if (this.layersPanel.isOpen()) {
      this.layersPanel.close();
      return;
    }
    this.finishActiveTextEdit();
    this.layersPanel.open(this.buildLayersPanelState(), anchorEl);
    this.view.syncToolbar();
  }

  refreshLayersPanel(): void {
    if (this.layersPanel.isOpen()) this.layersPanel.update(this.buildLayersPanelState());
    this.view.selectionController?.refreshLayers();
  }

  openSystemImagePicker(): void {
    if (!this.ensureActiveLayerEditable()) return;
    this.finishActiveTextEdit();
    this.fileInputEl.click();
  }

  openVaultImagePicker(): void {
    if (!this.ensureActiveLayerEditable()) return;
    this.finishActiveTextEdit();
    new VaultImagePickerModal(this.view.app, (file) => void this.insertImageFromVaultFile(file)).open();
  }

  insertImageFromVaultFile(file: TFile, targetSlide?: number): Promise<SlideImage | null> {
    return this.tryInsertImage(() => this.view.app.vault.readBinary(file), file.name, targetSlide);
  }

  insertImageFromFile(file: File, targetSlide?: number): Promise<SlideImage | null> {
    return this.tryInsertImage(() => file.arrayBuffer(), file.type || file.name, targetSlide);
  }

  async insertImageFromBytes(
    rawBytes: ArrayBuffer | Uint8Array,
    mimeOrName: string,
    targetSlide?: number,
  ): Promise<SlideImage | null> {
    const deckId = this.view.getDeckId();
    if (!deckId) {
      new Notice("Open a deck before adding an image.");
      return null;
    }
    if (!this.ensureActiveLayerEditable()) return null;

    const slide = targetSlide ?? Math.max(1, this.view.getCurrentPageKey());
    const slideSize = this.view.slotByKey.get(slide)?.size;
    if (!slideSize) return null;

    const prepared = await prepareImageForDeck(rawBytes, mimeOrName);
    await this.view.host.storage.saveImageAsset(deckId, prepared.filename, prepared.bytes);
    this.imageLoader?.notifyFileAvailable(prepared.filename);
    await this.imageLoader?.preload([prepared.filename]);

    const placed = computePlacedImageRect(
      prepared.width,
      prepared.height,
      slideSize,
      this.view.getSlideVisibleRect(slide),
    );
    const imageObj: SlideImage = {
      id: generateStrokeId(),
      type: "image",
      ...placed,
      file: prepared.filename,
      layer: this.activeLayerId,
    };

    this.view.handleSurfaceChange(slide, {
      added: [],
      removed: [],
      addedObjects: [imageObj],
      removedObjects: [],
    });
    this.selectInsertedObject(slide, imageObj.id);
    return imageObj;
  }

  handleDrop(event: DragEvent, targetSlide?: number): boolean {
    const dt = event.dataTransfer;
    if (!dt) return false;

    const imageFiles = Array.from(dt.files ?? []).filter(
      (f) => f.type.startsWith("image/") || IMAGE_EXT_RE.test(f.name),
    );
    if (this.consumeImageFiles(event, imageFiles, targetSlide)) return true;

    const text = dt.getData("text/plain") || dt.getData("text/uri-list") || "";
    const match = /obsidian:\/\/open\?[^#]*file=([^&\s]+)/i.exec(text);
    if (match?.[1]) {
      const found = this.view.app.vault.getAbstractFileByPath(decodeURIComponent(match[1]));
      if (found instanceof TFile && isVaultImageFile(found)) {
        event.preventDefault();
        event.stopPropagation();
        void this.insertImageFromVaultFile(found, targetSlide);
        return true;
      }
    }
    return false;
  }

  handlePaste(event: ClipboardEvent): boolean {
    if (this.textEditor) return false;
    const fromItems = Array.from(event.clipboardData?.items ?? [])
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((f): f is File => f !== null);
    const imageFiles =
      fromItems.length > 0
        ? fromItems
        : Array.from(event.clipboardData?.files ?? []).filter((f) => f.type.startsWith("image/"));
    return this.consumeImageFiles(event, imageFiles);
  }

  placeNewTextBox(slide: number, rect: SlideRect): void {
    if (!this.ensureActiveLayerEditable()) return;
    this.finishActiveTextEdit();
    this.openTextBoxEditor(
      slide,
      {
        id: generateStrokeId(),
        type: "text",
        ...rect,
        text: "",
        font: "sans",
        size: DEFAULT_TEXT_FONT_SIZE,
        color: "#1c1c1e",
        align: "left",
        layer: this.activeLayerId,
      },
      null,
    );
  }

  editExistingTextBox(slide: number, objectId: string): void {
    const existing = this.view.slideInks.get(slide)?.objects?.find((o) => o.id === objectId);
    if (!existing || existing.type !== "text" || this.isLayerBlocked(existing.layer)) return;
    this.finishActiveTextEdit();
    this.openTextBoxEditor(slide, existing, existing);
  }

  finishActiveTextEdit(): void {
    this.textEditor?.finish();
  }

  syncEditorLayout(): void {
    this.textEditor?.syncLayout();
  }

  handleExternalLayersChange(): void {
    const deckId = this.view.getDeckId();
    if (!deckId) return;
    void this.view.host.storage
      .mergeExternalDeckLayers(deckId, this.layersFile)
      .then(({ merged, changedInMemory }) => {
        if (this.view.getDeckId() !== deckId) return;
        if (!changedInMemory && deckLayersEquals(this.layersFile, merged)) return;
        this.layersFile = merged;
        this.ensureValidActiveLayer();
        this.finishLayerMutation(true, false, true);
      });
  }

  handleExternalImageAvailable(filename: string): void {
    this.imageLoader?.notifyFileAvailable(filename);
  }

  async applyLayerUndoRedo(
    action: "restore" | "delete",
    layer: DeckLayer,
    slideUpdates: Array<{ slide: number; nextInk: SlideInk }>,
  ): Promise<void> {
    for (const upd of slideUpdates) this.applySlideInkUpdate(upd.slide, upd.nextInk);
    const nextFile =
      action === "restore"
        ? restoreLayer(this.layersFile, layer)
        : deleteLayer(this.layersFile, layer.id);
    await this.commitLayersFile(nextFile);
    if (action === "restore") this.activeLayerId = layer.id;
    else this.ensureValidActiveLayer();
    this.finishLayerMutation(true, true, true);
  }

  private isLayerBlocked(layerId: string | undefined): boolean {
    return (
      isItemLayerHidden(layerId, this.layersFile.layers) ||
      isItemLayerLocked(layerId, this.layersFile.layers)
    );
  }

  private async tryInsertImage(
    readBytes: () => Promise<ArrayBuffer>,
    mimeOrName: string,
    targetSlide?: number,
  ): Promise<SlideImage | null> {
    if (!this.ensureActiveLayerEditable()) return null;
    try {
      return await this.insertImageFromBytes(await readBytes(), mimeOrName, targetSlide);
    } catch (error) {
      new Notice(`Could not add image: ${errorMessage(error)}`);
      return null;
    }
  }

  private consumeImageFiles(event: Event, files: File[], targetSlide?: number): boolean {
    if (files.length === 0) return false;
    event.preventDefault();
    event.stopPropagation();
    void (async () => {
      for (const file of files) await this.insertImageFromFile(file, targetSlide);
    })();
    return true;
  }

  private selectInsertedObject(slide: number, objectId: string): void {
    const surface = this.view.mounted.get(slide)?.surface;
    const ink = this.view.slideInks.get(slide);
    if (surface && ink) {
      surface.setObjects?.(ink.objects ?? []);
      this.view.selectTool("select");
      surface.setSelection([objectId]);
    }
    this.refreshLayersPanel();
  }

  private applySlideInkUpdate(slide: number, nextInk: SlideInk): void {
    this.view.slideInks.set(slide, nextInk);
    this.view.markSlideDirty(nextInk);
    const surface = this.view.mounted.get(slide)?.surface;
    if (surface) {
      surface.setStrokes(nextInk.strokes);
      surface.setObjects?.(nextInk.objects ?? []);
    }
  }

  private openTextBoxEditor(
    slide: number,
    initialBox: SlideTextBox,
    originalBox: SlideTextBox | null,
  ): void {
    const slot = this.view.slotByKey.get(slide);
    if (!slot) return;

    this.view.selectionController?.clearSelection();
    if (originalBox) this.view.mounted.get(slide)?.surface.setEditingObjectId?.(originalBox.id);

    this.textEditor = new TextBoxEditor(slide, {
      viewEl: this.view.contentEl,
      scrollerEl: this.view.scrollerEl,
      cardEl: slot.cardEl,
      slideSize: slot.size,
      getCssScale: () => this.view.slotByKey.get(slide)?.cssScale ?? 1,
      initialBox,
      isNew: originalBox === null,
      onFinish: ({ box, empty }) => {
        this.textEditor = null;
        const surface = this.view.mounted.get(slide)?.surface;
        surface?.setEditingObjectId?.(null);

        if (empty) {
          if (originalBox) {
            this.view.handleSurfaceChange(slide, {
              added: [],
              removed: [],
              addedObjects: [],
              removedObjects: [originalBox],
            });
            const ink = this.view.slideInks.get(slide);
            if (surface && ink) surface.setObjects?.(ink.objects ?? []);
          }
          this.view.selectTool("select");
          this.refreshLayersPanel();
          return;
        }

        const res = originalBox
          ? replaceObjectPreservingOrigin(originalBox, box, generateStrokeId)
          : null;
        this.view.handleSurfaceChange(
          slide,
          res?.change ?? { added: [], removed: [], addedObjects: [box], removedObjects: [] },
        );
        this.selectInsertedObject(slide, res?.ids[0] ?? box.id);
      },
    });
  }

  private ensureActiveLayerEditable(): boolean {
    const layer = findLayerById(this.layersFile.layers, this.activeLayerId);
    if (layer?.hidden || layer?.deleted) {
      this.notifyBlockedDraw("hidden");
      return false;
    }
    if (layer?.locked) {
      this.notifyBlockedDraw("locked");
      return false;
    }
    return true;
  }

  private async applyLayerEdit(
    nextFile: DeckLayersFile,
    push = false,
    mutated = false,
    toolbar = false,
  ): Promise<void> {
    await this.commitLayersFile(nextFile);
    this.finishLayerMutation(push, mutated, toolbar);
  }

  private finishLayerMutation(push = false, mutated = false, toolbar = false): void {
    if (push) this.pushLayersToMounted();
    this.refreshLayersPanel();
    if (mutated) this.view.handleDeckMutated();
    if (toolbar) this.view.syncToolbar();
  }

  private async handleDeleteLayer(layerId: string): Promise<void> {
    const live = getLiveLayers(this.layersFile.layers);
    const target = live.length > 1 ? live.find((l) => l.id === layerId) : undefined;
    if (!target) return;

    const slideRemovals: LayerSlideRemoval[] = [];
    let totalItems = 0;
    const matches = (item: { layer?: string }) =>
      resolveItemLayerId(item.layer, this.layersFile.layers) === layerId;
    for (const [slide, ink] of this.view.slideInks) {
      const strokes = ink.strokes.filter(matches);
      const objects = (ink.objects ?? []).filter(matches);
      if (strokes.length > 0 || objects.length > 0) {
        slideRemovals.push({ slide, strokes, objects });
        totalItems += strokes.length + objects.length;
      }
    }

    if (totalItems > 0) {
      const ok = await new Promise<boolean>((resolve) =>
        new DeleteLayerModal(this.view.app, target.name, totalItems, resolve).open(),
      );
      if (!ok) return;
    }

    for (const rem of slideRemovals) {
      const cur =
        this.view.slideInks.get(rem.slide) ??
        createEmptySlideInk(rem.slide, this.view.slotByKey.get(rem.slide)?.size ?? { width: 1, height: 1 });
      this.applySlideInkUpdate(rem.slide, applyLocalChange(cur, [], rem.strokes, [], rem.objects));
    }

    await this.commitLayersFile(deleteLayer(this.layersFile, layerId));
    this.ensureValidActiveLayer();
    this.view.undoStack.push({ kind: "delete-layer", layer: { ...target }, slideRemovals });
    this.finishLayerMutation(true, true, true);
  }

  private ensureValidActiveLayer(): void {
    const live = getLiveLayers(this.layersFile.layers);
    if (!live.some((l) => l.id === this.activeLayerId)) {
      this.activeLayerId = live[0]?.id ?? getDefaultLayerId(this.layersFile.layers);
    }
  }

  private async commitLayersFile(nextFile: DeckLayersFile): Promise<void> {
    if (deckLayersEquals(this.layersFile, nextFile)) return;
    this.layersFile = nextFile;
    const deckId = this.view.getDeckId();
    const deckPath = this.view.getDeckFile()?.path;
    if (!deckId || !deckPath) return;
    const saved = await this.view.host.storage.saveDeckLayers(
      deckId,
      deckPath,
      nextFile,
      this.view.sourceFilePath ?? undefined,
    );
    if (this.view.getDeckId() === deckId) this.layersFile = saved;
  }

  private pushLayersToMounted(): void {
    for (const entry of this.view.mounted.values()) {
      entry.surface.setLayers?.(this.layersFile.layers, this.activeLayerId);
    }
  }

  private buildLayersPanelState() {
    const counts = new Map<string, number>();
    const bump = (layer?: string) => {
      const lid = resolveItemLayerId(layer, this.layersFile.layers);
      counts.set(lid, (counts.get(lid) ?? 0) + 1);
    };
    for (const ink of this.view.slideInks.values()) {
      for (const stroke of ink.strokes) bump(stroke.layer);
      for (const obj of ink.objects ?? []) bump(obj.layer);
    }
    return {
      layers: this.layersFile.layers,
      activeLayerId: this.activeLayerId,
      itemCountsByLayer: counts,
      hasSelection: Boolean(this.view.selectionController?.hasSelection()),
    };
  }
}
