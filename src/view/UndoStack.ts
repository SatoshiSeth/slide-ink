import type { DeckLayer, SlideInk, SlideObject, Stroke } from "../contracts";
import { generateStrokeId } from "../deck/id";
import {
  applyLocalChange,
  cloneObjectsWithNewIds,
  cloneStrokesWithNewIds,
} from "../deck/merge";

export interface LayerSlideRemoval {
  slide: number;
  strokes: Stroke[];
  objects: SlideObject[];
}

export type HistoryEntry =
  | {
      kind?: "slide";
      slide: number;
      added: Stroke[];
      removed: Stroke[];
      addedObjects?: SlideObject[];
      removedObjects?: SlideObject[];
    }
  | { kind: "delete-layer"; layer: DeckLayer; slideRemovals: LayerSlideRemoval[] }
  | { kind: "insert-page"; pageKey: number };

export type HistoryTransition =
  | { kind: "slide"; slide: number; nextInk: SlideInk }
  | {
      kind: "layer";
      action: "restore" | "delete";
      layer: DeckLayer;
      slideUpdates: Array<{ slide: number; nextInk: SlideInk }>;
    }
  | { kind: "page"; action: "remove" | "restore"; pageKey: number };

const MAX_HISTORY_ENTRIES = 200;
const MAX_KEPT_DECKS = 12;

function swapItems<T extends { id: string }>(items: T[], restored: ReadonlyMap<string, T>): T[] {
  return items.map((item) => restored.get(item.id) ?? item);
}

function mapRestored<T extends { id: string }>(before: readonly T[], after: readonly T[]): Map<string, T> {
  return new Map(before.map((item, i) => [item.id, after[i]!]));
}

export class UndoStack {
  private readonly undoEntries: HistoryEntry[] = [];
  private readonly redoEntries: HistoryEntry[] = [];
  private readonly idGen: () => string;

  constructor(idGen: () => string = generateStrokeId) {
    this.idGen = idGen;
  }

  push(entry: HistoryEntry): void {
    if (entry.kind === "insert-page") {
      this.undoEntries.push({ kind: "insert-page", pageKey: entry.pageKey });
    } else if (entry.kind === "delete-layer") {
      this.undoEntries.push({
        kind: "delete-layer",
        layer: { ...entry.layer },
        slideRemovals: entry.slideRemovals.map((rem) => ({
          slide: rem.slide,
          strokes: rem.strokes.slice(),
          objects: rem.objects.slice(),
        })),
      });
    } else {
      const addedObjects = entry.addedObjects ?? [];
      const removedObjects = entry.removedObjects ?? [];
      if (
        entry.added.length === 0 &&
        entry.removed.length === 0 &&
        addedObjects.length === 0 &&
        removedObjects.length === 0
      ) {
        return;
      }
      this.undoEntries.push({
        kind: "slide",
        slide: entry.slide,
        added: entry.added.slice(),
        removed: entry.removed.slice(),
        addedObjects: addedObjects.slice(),
        removedObjects: removedObjects.slice(),
      });
    }
    if (this.undoEntries.length > MAX_HISTORY_ENTRIES) {
      this.undoEntries.shift();
    }
    this.redoEntries.length = 0;
  }

  canUndo(): boolean {
    return this.undoEntries.length > 0;
  }

  canRedo(): boolean {
    return this.redoEntries.length > 0;
  }

  clear(): void {
    this.undoEntries.length = 0;
    this.redoEntries.length = 0;
  }

  undo(getSlideInk: (slide: number) => SlideInk | undefined): HistoryTransition | null {
    return this.step("undo", getSlideInk);
  }

  redo(getSlideInk: (slide: number) => SlideInk | undefined): HistoryTransition | null {
    return this.step("redo", getSlideInk);
  }

  private step(
    direction: "undo" | "redo",
    getSlideInk: (slide: number) => SlideInk | undefined,
  ): HistoryTransition | null {
    const isUndo = direction === "undo";
    const from = isUndo ? this.undoEntries : this.redoEntries;
    const to = isUndo ? this.redoEntries : this.undoEntries;
    const entry = from.pop();
    if (!entry) return null;

    if (entry.kind === "insert-page") {
      to.push({ kind: "insert-page", pageKey: entry.pageKey });
      return { kind: "page", action: isUndo ? "remove" : "restore", pageKey: entry.pageKey };
    }

    if (entry.kind === "delete-layer") {
      const slideUpdates: Array<{ slide: number; nextInk: SlideInk }> = [];
      const nextRemovals: LayerSlideRemoval[] = isUndo ? [] : entry.slideRemovals;
      for (const rem of entry.slideRemovals) {
        const current = getSlideInk(rem.slide);
        if (!current) continue;
        if (isUndo) {
          const { strokes, objects } = this.restoreItems(rem.strokes, rem.objects);
          slideUpdates.push({
            slide: rem.slide,
            nextInk: applyLocalChange(current, strokes, [], objects, []),
          });
          nextRemovals.push({ slide: rem.slide, strokes, objects });
        } else {
          slideUpdates.push({
            slide: rem.slide,
            nextInk: applyLocalChange(current, [], rem.strokes, [], rem.objects),
          });
        }
      }
      to.push({ kind: "delete-layer", layer: { ...entry.layer }, slideRemovals: nextRemovals });
      return {
        kind: "layer",
        action: isUndo ? "restore" : "delete",
        layer: { ...entry.layer },
        slideUpdates,
      };
    }

    const current = getSlideInk(entry.slide);
    if (!current) return null;

    const addedObjects = entry.addedObjects ?? [];
    const { strokes: restoredStrokes, objects: restoredObjects } = this.restoreItems(
      entry.removed,
      entry.removedObjects ?? [],
    );
    const nextInk = applyLocalChange(
      current,
      restoredStrokes,
      entry.added,
      restoredObjects,
      addedObjects,
    );

    to.push({
      kind: "slide",
      slide: entry.slide,
      added: restoredStrokes,
      removed: entry.added.slice(),
      addedObjects: restoredObjects,
      removedObjects: addedObjects.slice(),
    });

    return { kind: "slide", slide: entry.slide, nextInk };
  }

  private restoreItems(
    removedStrokes: readonly Stroke[],
    removedObjects: readonly SlideObject[],
  ): { strokes: Stroke[]; objects: SlideObject[] } {
    const strokes = cloneStrokesWithNewIds(removedStrokes, this.idGen);
    const objects = cloneObjectsWithNewIds(removedObjects, this.idGen);
    const strokeMap = mapRestored(removedStrokes, strokes);
    const objectMap = mapRestored(removedObjects, objects);
    for (const entry of [...this.undoEntries, ...this.redoEntries]) {
      if (entry.kind === "insert-page") continue;
      if (entry.kind === "delete-layer") {
        for (const removal of entry.slideRemovals) {
          removal.strokes = swapItems(removal.strokes, strokeMap);
          removal.objects = swapItems(removal.objects, objectMap);
        }
        continue;
      }
      entry.added = swapItems(entry.added, strokeMap);
      entry.removed = swapItems(entry.removed, strokeMap);
      entry.addedObjects = swapItems(entry.addedObjects ?? [], objectMap);
      entry.removedObjects = swapItems(entry.removedObjects ?? [], objectMap);
    }
    return { strokes, objects };
  }
}

export class ClosedDeckHistories {
  private readonly byDeck = new Map<string, UndoStack>();

  keep(deckId: string, history: UndoStack): void {
    if (!history.canUndo() && !history.canRedo()) return;
    this.byDeck.delete(deckId);
    this.byDeck.set(deckId, history);
    for (const oldest of this.byDeck.keys()) {
      if (this.byDeck.size <= MAX_KEPT_DECKS) break;
      this.byDeck.delete(oldest);
    }
  }

  take(deckId: string): UndoStack {
    const history = this.byDeck.get(deckId) ?? new UndoStack();
    this.byDeck.delete(deckId);
    return history;
  }

  clear(): void {
    this.byDeck.clear();
  }
}
