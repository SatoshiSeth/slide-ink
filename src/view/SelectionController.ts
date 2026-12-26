import type { InkChange, InkSelection, SlideInk, SlideObject, SlideSize, Stroke } from "../contracts";
import { generateStrokeId } from "../deck/id";
import { isItemLayerHidden, resolveItemLayerId } from "../deck/layers";
import {
  areItemsInOneGroup,
  deleteMixedItems,
  duplicateMixedItems,
  groupMixedItems,
  hasAnyGroupedItem,
  moveItemsToLayer,
  moveMixedItems,
  objectToSelectableItem,
  recolorMixedItems,
  setItemsZOrder,
  strokeToSelectableItem,
  ungroupMixedItems,
} from "../ink/selection";
import type { DeckView } from "./DeckView";
import { SelectionBar, type ClientRectLike } from "./SelectionBar";

interface SelectedContext {
  slide: number;
  ids: string[];
  ink: SlideInk;
  strokes: Stroke[];
  objects: SlideObject[];
  size: SlideSize;
}

const DUPLICATE_OFFSET_PT = 18;

function toSelectableItems(ctx: SelectedContext) {
  return [
    ...ctx.strokes.map((s) => strokeToSelectableItem(s)),
    ...ctx.objects.map((o) => objectToSelectableItem(o)),
  ];
}

export class SelectionController {
  private readonly view: DeckView;
  private readonly bar: SelectionBar;
  private active: { slide: number; selection: InkSelection } | null = null;
  private suppressClearDuringUpdate = false;

  constructor(view: DeckView) {
    this.view = view;
    this.bar = new SelectionBar(view.contentEl, {
      onGroup: () => this.groupSelection(),
      onUngroup: () => this.ungroupSelection(),
      onDuplicate: () => this.duplicateSelection(),
      onRecolor: (color) =>
        this.runAction((ctx) => recolorMixedItems(ctx.strokes, ctx.objects, color, generateStrokeId)),
      onBringToFront: () => this.reorderZ("front"),
      onSendToBack: () => this.reorderZ("back"),
      onMoveToLayer: (layerId) => this.moveSelectionToLayer(layerId),
      onDelete: () => this.deleteSelection(),
    });
  }

  hasSelection(): boolean {
    return this.active !== null;
  }

  getActiveSelection(): { slide: number; selection: InkSelection } | null {
    if (!this.active) return null;
    const { slide, selection } = this.active;
    return {
      slide,
      selection: { ids: selection.ids.slice(), bounds: { ...selection.bounds } },
    };
  }

  handleSelectionChange(slide: number, selection: InkSelection | null): void {
    if (this.suppressClearDuringUpdate && selection === null && slide === this.active?.slide) return;
    if (!selection || selection.ids.length === 0) {
      if (this.active?.slide === slide) this.resetState();
      return;
    }
    const prevSlide = this.active?.slide ?? null;
    this.active = {
      slide,
      selection: { ids: selection.ids.slice(), bounds: { ...selection.bounds } },
    };
    if (prevSlide !== null && prevSlide !== slide) {
      this.view.mounted.get(prevSlide)?.surface.setSelection([]);
    }
    this.refreshBar();
  }

  refreshLayers(): void {
    if (this.active) this.refreshBar();
  }

  setGestureActive(active: boolean): void {
    this.bar.setHiddenForGesture(active);
    if (!active && this.active) this.reposition();
  }

  clearSelection(): void {
    const prev = this.active?.slide ?? null;
    this.resetState();
    if (prev !== null) this.view.mounted.get(prev)?.surface.setSelection([]);
  }

  handleVisibilityChange(): void {
    if (!this.active) return;
    if (!this.view.mounted.get(this.active.slide)?.isVisible) this.clearSelection();
    else this.reposition();
  }

  reposition(): void {
    if (!this.active) return;
    const scroller = this.view.scrollerEl;
    const slot = this.view.slotByKey.get(this.active.slide);
    if (!scroller || !slot) {
      this.bar.hide();
      return;
    }
    const cardRect = slot.cardEl.getBoundingClientRect();
    const viewportRect = scroller.getBoundingClientRect();
    if (cardRect.bottom < viewportRect.top || cardRect.top > viewportRect.bottom) {
      this.clearSelection();
      return;
    }
    const scale = slot.cssScale;
    const b = this.active.selection.bounds;
    const left = cardRect.left + b.x * scale;
    const top = cardRect.top + b.y * scale;
    const width = b.width * scale;
    const height = b.height * scale;
    const rect: ClientRectLike = { left, top, right: left + width, bottom: top + height, width, height };
    this.bar.position(rect, viewportRect, this.view.contentEl.getBoundingClientRect());
  }

  groupSelection(): void {
    this.runAction((ctx) =>
      ctx.strokes.length + ctx.objects.length < 2
        ? null
        : groupMixedItems(ctx.strokes, ctx.objects, `grp-${generateStrokeId()}`, generateStrokeId),
    );
  }

  ungroupSelection(): void {
    this.runAction((ctx) =>
      hasAnyGroupedItem(toSelectableItems(ctx), ctx.ids)
        ? ungroupMixedItems(ctx.strokes, ctx.objects, generateStrokeId)
        : null,
    );
  }

  duplicateSelection(): void {
    this.runAction((ctx) =>
      duplicateMixedItems(
        ctx.strokes,
        ctx.objects,
        DUPLICATE_OFFSET_PT,
        DUPLICATE_OFFSET_PT,
        ctx.size,
        generateStrokeId,
        () => `grp-${generateStrokeId()}`,
      ),
    );
  }

  moveSelectionToLayer(targetLayerId: string): void {
    this.runAction((ctx) => {
      const res = moveItemsToLayer(ctx.strokes, ctx.objects, targetLayerId, generateStrokeId);
      const hidden = isItemLayerHidden(targetLayerId, this.view.objectsController?.getLayers());
      return { change: res.change, ids: hidden ? [] : res.ids };
    });
  }

  deleteSelection(): void {
    this.runAction((ctx) => ({ change: deleteMixedItems(ctx.strokes, ctx.objects).change, ids: [] }));
  }

  nudgeSelection(dx: number, dy: number): void {
    this.runAction((ctx) =>
      moveMixedItems(ctx.strokes, ctx.objects, dx, dy, ctx.size, generateStrokeId),
    );
  }

  editSelectedTextBox(): boolean {
    const ctx = this.getSelectedItems();
    const obj = ctx && ctx.strokes.length === 0 && ctx.objects.length === 1 ? ctx.objects[0] : null;
    if (!ctx || !obj || obj.type !== "text") return false;
    this.view.objectsController?.editExistingTextBox(ctx.slide, obj.id);
    return true;
  }

  destroy(): void {
    this.active = null;
    this.bar.destroy();
  }

  private reorderZ(position: "front" | "back"): void {
    this.runAction((ctx) =>
      setItemsZOrder(
        ctx.strokes,
        ctx.objects,
        ctx.ink.strokes,
        ctx.ink.objects ?? [],
        position,
        generateStrokeId,
      ),
    );
  }

  private resetState(): void {
    this.active = null;
    this.bar.hide();
  }

  private getSelectedItems(): SelectedContext | null {
    if (!this.active) return null;
    const { slide, selection } = this.active;
    const ink = this.view.slideInks.get(slide);
    const size = this.view.slotByKey.get(slide)?.size ?? ink?.size;
    if (!ink || !size) return null;
    const idSet = new Set(selection.ids);
    const strokes = ink.strokes.filter((s) => idSet.has(s.id));
    const objects = (ink.objects ?? []).filter((o) => idSet.has(o.id));
    if (strokes.length === 0 && objects.length === 0) return null;
    return { slide, ids: selection.ids.slice(), ink, strokes, objects, size };
  }

  private runAction(
    fn: (ctx: SelectedContext) => { change: InkChange; ids: string[] } | null,
  ): void {
    const ctx = this.getSelectedItems();
    if (!ctx) return;
    const res = fn(ctx);
    if (!res) return;
    const c = res.change;
    if (
      c.added.length === 0 &&
      c.removed.length === 0 &&
      (c.addedObjects?.length ?? 0) === 0 &&
      (c.removedObjects?.length ?? 0) === 0
    ) {
      return;
    }
    this.suppressClearDuringUpdate = true;
    try {
      this.view.handleSurfaceChange(ctx.slide, c);
      const surface = this.view.mounted.get(ctx.slide)?.surface;
      const ink = this.view.slideInks.get(ctx.slide);
      if (surface && ink) {
        surface.setStrokes(ink.strokes);
        surface.setObjects?.(ink.objects ?? []);
        surface.setSelection(res.ids);
      }
      if (res.ids.length === 0) this.resetState();
    } finally {
      this.suppressClearDuringUpdate = false;
    }
  }

  private refreshBar(): void {
    const ctx = this.getSelectedItems();
    if (!ctx) {
      this.bar.hide();
      return;
    }
    const colors = [
      ...ctx.strokes.map((s) => s.color),
      ...ctx.objects.filter((o) => o.type === "text").map((o) => o.color),
    ];
    const first = colors[0] ?? null;
    const layers = this.view.objectsController?.getLayers() ?? [];
    const layerIds = new Set(
      [...ctx.strokes, ...ctx.objects].map((item) => resolveItemLayerId(item.layer, layers)),
    );

    this.bar.show({
      count: ctx.strokes.length + ctx.objects.length,
      isGrouped: areItemsInOneGroup(toSelectableItems(ctx), ctx.ids),
      canRecolor: colors.length > 0,
      currentColor: first !== null && colors.every((c) => c === first) ? first : null,
      layers,
      currentLayerId: layerIds.size === 1 ? [...layerIds][0]! : null,
      handleClearancePx: ctx.strokes.length === 0 && ctx.objects.length === 1 ? 52 : undefined,
    });
    this.reposition();
  }
}
