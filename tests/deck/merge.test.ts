import { describe, expect, it } from "vitest";
import type { Stroke } from "../../src/contracts";
import {
  applyLocalChange,
  cloneStroke,
  cloneStrokesWithNewIds,
  createEmptySlideInk,
  mergeManySlideInk,
  mergeSlideInk,
  parseSlideInk,
  parseSlideInkWithMeta,
  serializeSlideInk,
  slideInkEquals,
} from "../../src/deck/merge";
import { InkStorage } from "../../src/deck/storage";
import { StrokeSpatialIndex } from "../../src/ink/spatialIndex";
import { strokeOutline } from "../../src/ink/strokeShape";
import { makeInkByIds, makeSlideInk, makeStroke } from "../helpers/builders";
import { MemoryStorageAdapter } from "../helpers/memoryAdapter";

const SIZE = { width: 960, height: 540 };

describe("slide ink parsing and merging", () => {
  it("merges union of strokes minus union of deleted ids", () => {
    const a = makeInkByIds(1, ["s1", "s2"], { size: { width: 800, height: 600 }, deleted: ["s3"] });
    const b = makeInkByIds(1, ["s2", "s3", "s4"], { size: { width: 800, height: 600 }, deleted: ["s1"] });
    const [mergedAB, mergedBA] = [mergeSlideInk(a, b), mergeSlideInk(b, a)];
    expect(mergedAB.strokes.map((s) => s.id)).toEqual(["s2", "s4"]);
    expect(mergedAB.deleted).toEqual(["s1", "s3"]);
    expect(mergedBA.strokes.map((s) => s.id).sort()).toEqual(["s2", "s4"]);
    expect(mergedBA.deleted).toEqual(["s1", "s3"]);
  });

  it("is idempotent when merged with itself", () => {
    const base = makeInkByIds(3, ["a", "b"], { size: SIZE, deleted: ["z", "c"] });
    const once = mergeSlideInk(base, base);
    expect(slideInkEquals(once, mergeSlideInk(once, base))).toBe(true);
  });

  it("merges multiple versions via mergeManySlideInk", () => {
    const size = { width: 640, height: 480 };
    const merged = mergeManySlideInk([
      makeInkByIds(2, ["s1"], { size }),
      makeInkByIds(2, ["s2"], { size }),
      makeInkByIds(2, ["s3"], { size, deleted: ["s1"] }),
    ]);
    expect(merged.strokes.map((s) => s.id)).toEqual(["s2", "s3"]);
    expect(merged.deleted).toEqual(["s1"]);
  });

  it.each([
    "{not valid json",
    "null",
    JSON.stringify({ version: 2, slide: 1 }),
    JSON.stringify({ version: 1, slide: 1, size: { width: 0, height: 600 }, strokes: [], deleted: [] }),
    JSON.stringify({
      version: 1,
      slide: 1,
      size: { width: 800, height: 600 },
      strokes: [{ id: "bad-points", tool: "pen", color: "#000", width: 2, pressure: false, points: [1, 2, 3] }],
      deleted: [],
    }),
  ])("rejects malformed or corrupt JSON payload %#", (raw) => {
    expect(parseSlideInk(raw)).toBeNull();
  });

  it("round-trips valid SlideInk through serializeSlideInk and parseSlideInk", () => {
    const ink = applyLocalChange(
      createEmptySlideInk(4, { width: 1000, height: 750 }),
      [makeStroke({ id: "k1" }), makeStroke({ id: "k2" })],
      [],
    );
    const afterDelete = applyLocalChange(ink, [], [makeStroke({ id: "k1" })]);
    const restored = parseSlideInk(serializeSlideInk(afterDelete));
    expect(restored).not.toBeNull();
    expect(slideInkEquals(afterDelete, restored!)).toBe(true);
  });

  it("clones strokes with new ids for undo-of-deletion", () => {
    let counter = 0;
    const orig = makeStroke({ id: "old-1" });
    const cloned = cloneStrokesWithNewIds([orig], () => `new-${++counter}`);
    expect(cloned[0]).toMatchObject({ id: "new-1", points: orig.points });
  });

  it("keeps strokes with unknown tools and unknown fields unchanged through parse, merge, clone, and save", () => {
    const raw = JSON.stringify(
      makeSlideInk(
        1,
        [
          makeStroke({
            id: "000000001-future01",
            tool: "fountain" as Stroke["tool"],
            width: 3,
            pressure: true,
            opacity: 0.75,
            group: "grp-1",
            nibAngle: 35,
            extraMeta: { version: 2, flags: ["a", "b"] },
          }),
          makeStroke({
            id: "000000002-pencil01",
            tool: "pencil",
            color: "#334155",
            pressure: true,
            opacity: 0.9,
            customField: "keep-me",
          }),
        ],
        { size: SIZE },
      ),
    );

    const parsed = parseSlideInkWithMeta(raw)!;
    expect(parsed.wasNormalized).toBe(false);
    expect(parsed.ink.strokes).toHaveLength(2);

    const merged = mergeSlideInk(
      applyLocalChange(parsed.ink, [makeStroke({ id: "000000003-localpen" })], []),
      parsed.ink,
    );
    const saved = JSON.parse(serializeSlideInk(merged)) as { strokes: Array<Record<string, unknown>> };
    expect(saved.strokes).toHaveLength(3);
    expect(saved.strokes[0]).toMatchObject({
      id: "000000001-future01",
      tool: "fountain",
      opacity: 0.75,
      group: "grp-1",
      nibAngle: 35,
      extraMeta: { version: 2, flags: ["a", "b"] },
    });
    expect(saved.strokes[1]).toMatchObject({
      id: "000000002-pencil01",
      tool: "pencil",
      opacity: 0.9,
      customField: "keep-me",
    });

    const clonedOne = cloneStroke(parsed.ink.strokes[0]!, "000000009-cloned01") as unknown as Record<string, unknown>;
    expect(clonedOne).toMatchObject({ tool: "fountain", opacity: 0.75, group: "grp-1", nibAngle: 35 });

    const clonedMany = cloneStrokesWithNewIds(parsed.ink.strokes, () => "000000010-cloned02") as unknown as Array<
      Record<string, unknown>
    >;
    expect(clonedMany[0]?.extraMeta).toEqual({ version: 2, flags: ["a", "b"] });
    expect(clonedMany[1]?.customField).toBe("keep-me");
  });

  it("validates opacity and group without dropping the stroke", () => {
    const raw = JSON.stringify(
      makeSlideInk(
        1,
        [
          makeStroke({ id: "000000001-s1", opacity: "not-a-number" as unknown as number, group: "", extra: 42 }),
          makeStroke({ id: "000000002-s2", opacity: 5, group: 123 as unknown as string }),
          makeStroke({
            id: "000000003-s3",
            tool: "highlighter",
            color: "#facc15",
            width: 14,
            opacity: 0.01,
            group: "valid-group",
          }),
        ],
        { size: SIZE },
      ),
    );

    const res = parseSlideInkWithMeta(raw)!;
    expect(res.wasNormalized).toBe(true);
    expect(res.ink.strokes).toHaveLength(3);

    const s1 = res.ink.strokes[0] as unknown as Record<string, unknown>;
    expect(["opacity" in s1, "group" in s1, s1.extra]).toEqual([false, false, 42]);
    const s2 = res.ink.strokes[1] as unknown as Record<string, unknown>;
    expect([s2.opacity, "group" in s2]).toEqual([1, false]);
    expect(res.ink.strokes[2]).toMatchObject({ opacity: 0.05, group: "valid-group" });
  });

  it("does not draw or erase strokes with unknown tools", () => {
    const unknownStroke = makeStroke({
      id: "000000001-unk00001",
      tool: "future-brush" as Stroke["tool"],
      points: [10, 10, 0.5, 0, 100, 10, 0.5, 16],
    });
    expect(strokeOutline(unknownStroke)).toEqual([]);
    const idx = new StrokeSpatialIndex();
    idx.insert(unknownStroke);
    expect(idx.queryEraseHits(50, 0, 50, 20, 10)).toEqual([]);
  });

  it("merges objects, layer, z, and unknown top-level fields across two devices and carry-over", async () => {
    const deviceBJson = JSON.stringify({
      version: 1,
      slide: 1,
      size: SIZE,
      strokes: [
        makeStroke({ id: "000000001-bstroke1", color: "#1d4ed8", pressure: true, layer: "layer-notes", z: 3 }),
        makeStroke({ id: "000000002-badlayer", layer: "", z: "invalid" as unknown as number }),
      ],
      objects: [
        { id: "000000002-objtext1", type: "text", x: 100, y: 80, width: 240, height: 60, text: "Hello", font: "sans", size: 18, color: "#111827", layer: "layer-notes", z: 1 },
        { id: "000000001-objunk01", type: "sticky-note", x: 300, y: 120, width: 120, height: 120, noteColor: "amber" },
        { id: "000000003-objdel01", type: "image", x: 40, y: 40, width: 100, height: 100, file: "abc123.png" },
      ],
      deleted: ["000000003-objdel01"],
      futureSlideMeta: { theme: "chalk", flags: [1, 2] },
    });

    const parsedB = parseSlideInkWithMeta(deviceBJson)!;
    expect(parsedB.wasNormalized).toBe(true);
    expect(parsedB.ink.strokes[0]).toMatchObject({ layer: "layer-notes", z: 3 });
    const bad = parsedB.ink.strokes[1] as unknown as Record<string, unknown>;
    expect(["layer" in bad, "z" in bad]).toEqual([false, false]);
    expect(parsedB.ink.objects?.map((o) => o.id)).toEqual(["000000001-objunk01", "000000002-objtext1"]);

    const deviceA = applyLocalChange(createEmptySlideInk(1, SIZE), [makeStroke({ id: "000000004-astroke1" })], []);
    const deviceBExtraObj = parseSlideInk(
      JSON.stringify({
        version: 1,
        slide: 1,
        size: SIZE,
        strokes: [],
        objects: [{ id: "000000005-objimg02", type: "image", x: 10, y: 10, width: 80, height: 80, file: "img2.png" }],
        deleted: ["000000002-objtext1"],
      }),
    )!;

    const savedRaw = serializeSlideInk(mergeSlideInk(mergeSlideInk(deviceA, parsedB.ink), deviceBExtraObj));
    const roundTripped = JSON.parse(savedRaw) as Record<string, unknown>;
    expect((roundTripped.strokes as Array<{ id: string }>).map((s) => s.id)).toEqual([
      "000000001-bstroke1",
      "000000002-badlayer",
      "000000004-astroke1",
    ]);
    expect((roundTripped.objects as Array<{ id: string }>).map((o) => o.id)).toEqual([
      "000000001-objunk01",
      "000000005-objimg02",
    ]);
    expect((roundTripped.objects as Array<Record<string, unknown>>)[0]?.noteColor).toBe("amber");
    expect(roundTripped.futureSlideMeta).toEqual({ theme: "chalk", flags: [1, 2] });

    const adapter = new MemoryStorageAdapter();
    const storage = new InkStorage({ adapter });
    await adapter.write("Slide Ink/deck-old/slide-0001.json", savedRaw);
    await adapter.write(
      "Slide Ink/deck-old/slide-0002.json",
      JSON.stringify({
        version: 1,
        slide: 2,
        size: SIZE,
        strokes: [],
        objects: [{ id: "000000001-onlyobj1", type: "custom-widget", x: 5, y: 5, width: 50, height: 50, tag: "v2" }],
        deleted: [],
        topExtra: "preserve-on-carry",
      }),
    );

    expect(await storage.carryInkOver("deck-old", "deck-new", "Deck.pdf")).toBe(2);
    const carried1 = JSON.parse(await adapter.read("Slide Ink/deck-new/slide-0001.json")) as Record<string, unknown>;
    expect(carried1.futureSlideMeta).toEqual({ theme: "chalk", flags: [1, 2] });
    expect((carried1.objects as Array<{ id: string }>).map((o) => o.id)).toEqual([
      "000000001-objunk01",
      "000000005-objimg02",
    ]);
    const carried2 = JSON.parse(await adapter.read("Slide Ink/deck-new/slide-0002.json")) as Record<string, unknown>;
    expect(carried2.topExtra).toBe("preserve-on-carry");
    expect((carried2.objects as Array<Record<string, unknown>>)[0]?.tag).toBe("v2");
  });
});
