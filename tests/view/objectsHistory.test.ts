import { describe, expect, it } from "vitest";
import type { DeckLayersFile } from "../../src/contracts";
import { deleteLayer, restoreLayer } from "../../src/deck/layers";
import { applyLocalChange, cloneObjectsWithNewIds, createEmptySlideInk, serializeSlideInk } from "../../src/deck/merge";
import { InkStorage } from "../../src/deck/storage";
import { UndoStack } from "../../src/view/UndoStack";
import { makeImageObj, makeLayer, makeTextBox } from "../helpers/builders";
import { MemoryStorageAdapter } from "../helpers/memoryAdapter";

const SIZE = { width: 800, height: 600 };
const DECK = "0123456789abcdef";
const twoLayers = (): DeckLayersFile => ({
  version: 1,
  layers: [makeLayer("layer-2", 1, { updatedAt: 5 }), makeLayer("layer-1", 0, { updatedAt: 1 })],
});

describe("Objects and layers history", () => {
  it("undoes and redoes an object edit with new ids that keep origin", () => {
    let seq = 0;
    const stack = new UndoStack(() => `new-id-${++seq}`);
    const original = makeTextBox("obj-1", { layer: "layer-1", align: "left" });
    let ink = applyLocalChange(createEmptySlideInk(1, SIZE), [], [], [original], []);
    const edited = { ...original, id: "obj-2", origin: "obj-1", text: "Edited" };
    ink = applyLocalChange(ink, [], [], [edited], [original]);
    stack.push({ slide: 1, added: [], removed: [], addedObjects: [edited], removedObjects: [original] });

    const undo = stack.undo(() => ink);
    expect(undo?.kind).toBe("slide");
    if (undo?.kind !== "slide") return;
    expect(undo.nextInk.objects?.map((o) => o.id)).toEqual(["new-id-1"]);
    expect(undo.nextInk.objects?.[0]?.origin).toBe("obj-1");
    ink = undo.nextInk;

    const redo = stack.redo(() => ink);
    expect(redo?.kind).toBe("slide");
    if (redo?.kind !== "slide") return;
    expect(redo.nextInk.objects?.map((o) => o.id)).toEqual(["new-id-2"]);
    expect(redo.nextInk.objects?.[0]?.origin).toBe("obj-1");
  });

  it("restores a deleted layer and its objects after reopening the deck", async () => {
    const adapter = new MemoryStorageAdapter();
    const storage = new InkStorage({ adapter, now: () => 1700000000000 });
    const layersFile = twoLayers();
    await storage.saveDeckLayers(DECK, "Lecture.pdf", layersFile);

    const original = makeTextBox("obj-1", { layer: "layer-2" });
    let ink = applyLocalChange(createEmptySlideInk(1, SIZE), [], [], [original], []);
    await storage.saveSlideInk(DECK, "Lecture.pdf", ink);

    const stack = new UndoStack(() => "restored-id");
    stack.push({
      kind: "delete-layer",
      layer: layersFile.layers.find((l) => l.id === "layer-2")!,
      slideRemovals: [{ slide: 1, strokes: [], objects: [original] }],
    });
    ink = applyLocalChange(ink, [], [], [], [original]);
    await storage.saveSlideInk(DECK, "Lecture.pdf", ink);
    const deletedLayers = deleteLayer(layersFile, "layer-2");
    await storage.saveDeckLayers(DECK, "Lecture.pdf", deletedLayers);

    const undo = stack.undo(() => ink);
    expect(undo?.kind).toBe("layer");
    if (undo?.kind !== "layer") return;
    expect(undo.action).toBe("restore");
    const restoredInk = undo.slideUpdates[0]!.nextInk;
    expect(restoredInk.objects?.map((o) => o.id)).toEqual(["restored-id"]);
    expect(restoredInk.objects?.[0]?.origin).toBe("obj-1");
    expect(restoredInk.deleted).toContain("obj-1");

    await storage.saveSlideInk(DECK, "Lecture.pdf", restoredInk);
    await storage.saveDeckLayers(DECK, "Lecture.pdf", restoreLayer(deletedLayers, undo.layer));

    const reopened = new InkStorage({ adapter, now: () => 1700000000000 });
    expect((await reopened.loadDeckLayers(DECK)).layers.find((l) => l.id === "layer-2")?.deleted).toBeUndefined();
    const reopenedSlide = await reopened.loadSlideInk(DECK, 1, SIZE);
    expect(reopenedSlide.objects?.map((o) => o.id)).toEqual(["restored-id"]);
    expect(reopenedSlide.objects?.[0]?.origin).toBe("obj-1");

    const redo = stack.redo(() => restoredInk);
    expect(redo?.kind).toBe("layer");
    if (redo?.kind !== "layer") return;
    expect(redo.action).toBe("delete");
    await reopened.saveSlideInk(DECK, "Lecture.pdf", redo.slideUpdates[0]!.nextInk);
    await reopened.saveDeckLayers(DECK, "Lecture.pdf", deleteLayer(restoreLayer(deletedLayers, undo.layer), "layer-2"));

    const reverted = new InkStorage({ adapter, now: () => 1700000000000 });
    expect((await reverted.loadDeckLayers(DECK)).layers.find((l) => l.id === "layer-2")?.deleted).toBe(true);
    const revertedSlide = await reverted.loadSlideInk(DECK, 1, SIZE);
    expect(revertedSlide.objects ?? []).toHaveLength(0);
    expect(revertedSlide.deleted).toContain("restored-id");
  });

  it("picks up external layer and slide changes without losing local objects", async () => {
    const adapter = new MemoryStorageAdapter();
    const storage = new InkStorage({ adapter, now: () => 1700000000000 });
    const localLayers = twoLayers();
    await storage.saveDeckLayers(DECK, "Lecture.pdf", localLayers);

    const hiddenFile: DeckLayersFile = {
      version: 1,
      layers: localLayers.layers.map((l) => (l.id === "layer-2" ? { ...l, hidden: true, updatedAt: 99 } : l)),
    };
    await adapter.write(`Slide Ink/${DECK}/layers.json`, JSON.stringify(hiddenFile));
    const external = await storage.mergeExternalDeckLayers(DECK, localLayers);
    expect(external.changedInMemory).toBe(true);
    expect(external.merged.layers.find((l) => l.id === "layer-2")?.hidden).toBe(true);

    const localObject = makeTextBox("local-1", { layer: "layer-1", align: "left" });
    const ink = applyLocalChange(createEmptySlideInk(1, SIZE), [], [], [localObject], []);
    await storage.saveSlideInk(DECK, "Lecture.pdf", ink);
    const remoteInk = applyLocalChange(
      createEmptySlideInk(1, SIZE),
      [],
      [],
      [makeTextBox("remote-1", { layer: "layer-2", text: "From another device", align: "left" })],
      [],
    );
    await adapter.write(`Slide Ink/${DECK}/slide-0001.json`, serializeSlideInk(remoteInk));

    const merged = await storage.mergeExternalSlide(DECK, 1, ink, SIZE);
    expect(merged.changedInMemory).toBe(true);
    expect(merged.merged.objects?.map((o) => o.id).sort()).toEqual(["local-1", "remote-1"]);
    const remote = merged.merged.objects?.find((o) => o.id === "remote-1");
    expect(remote?.type === "text" ? remote.text : null).toBe("From another device");
  });

  it("keeps picture bytes while any undo step still refers to them", async () => {
    const adapter = new MemoryStorageAdapter();
    const storage = new InkStorage({ adapter, now: () => 1700000000000 });
    const bytes = new Uint8Array([1, 2, 3, 4]).buffer;
    await storage.saveImageAsset(DECK, "abc123.png", bytes);
    expect(await storage.readImageAsset(DECK, "abc123.png")).toEqual(new Uint8Array(bytes));

    const original = makeImageObj("obj-1", "abc123.png", { x: 10, y: 10, width: 100, height: 80, layer: "layer-1" });
    const cloned = cloneObjectsWithNewIds([original], () => "obj-2")[0]!;
    expect(cloned).toMatchObject({ origin: "obj-1", type: "image", file: "abc123.png" });
    expect(await storage.readImageAsset(DECK, "abc123.png")).toEqual(new Uint8Array(bytes));
  });
});
