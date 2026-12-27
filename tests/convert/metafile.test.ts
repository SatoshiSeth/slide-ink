import { gzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { drawMetafile } from "../../src/convert/metafile";
import type { Rgba } from "../../src/convert/types";
import { relationship, renderOne } from "./oneSlide";
import { createFakeFontBook, createRecordingPdf, type PageOp } from "./recordingPdf";

const BOX = { x: 10, y: 20, w: 200, h: 100 };

const bytesOf = (values: readonly number[], size: 1 | 2 | 4): number[] =>
  values.flatMap((value) => Array.from({ length: size }, (_, i) => (value >> (i * 8)) & 255));
const i16 = (...values: number[]): number[] => bytesOf(values, 2);
const i32 = (...values: number[]): number[] => bytesOf(values, 4);
const f32 = (...values: number[]): number[] => Array.from(new Uint8Array(new Float32Array(values).buffer));

function wmf(records: readonly (readonly [number, readonly number[]])[], placeable = false): Uint8Array {
  const body = [...records, [0, []] as const].flatMap(([code, data]) => {
    const even = data.length % 2 ? [...data, 0] : data;
    return [...i32(3 + even.length / 2), ...i16(code), ...even];
  });
  const head = placeable ? [...i32(0x9ac6cdd7 | 0), ...i16(0, 0, 0, 100, 50, 96), ...i32(0), ...i16(0)] : [];
  return new Uint8Array([...head, ...i16(1, 9, 0x300), ...i32(0), ...i16(0), ...i32(0), ...i16(0), ...body]);
}

function emf(records: readonly (readonly [number, readonly number[]])[]): Uint8Array {
  const header = [...i32(0, 0, 100, 50), ...i32(0, 0, 10000, 5000), ...i32(0x464d4520, 0x10000, 0, 0), ...i16(9, 0), ...i32(0, 0, 0)];
  const size = [...i32(100, 100), ...i32(100, 100)];
  return new Uint8Array(
    ([[1, [...header, ...size]], ...records, [14, i32(0, 0, 20)]] as const).flatMap(([id, data]) => [
      ...i32(id, data.length + 8),
      ...data,
    ]),
  );
}

function draw(bytes: Uint8Array, recolor?: (color: Rgba) => Rgba): { ops: PageOp[]; drawn: boolean } {
  const { pdf, pages } = createRecordingPdf();
  const drawn = drawMetafile(pdf.addPage(720, 540), pdf, createFakeFontBook(), bytes, BOX, recolor);
  return { ops: pages[0]!.ops, drawn };
}

const only = <K extends PageOp["op"]>(ops: readonly PageOp[], op: K): Extract<PageOp, { op: K }>[] =>
  ops.filter((entry): entry is Extract<PageOp, { op: K }> => entry.op === op);

const WINDOW = [
  [0x20b, i16(0, 0)],
  [0x20c, i16(50, 100)],
] as const;
const RED_BRUSH = [0x2fc, [...i16(0), 255, 0, 0, 0, ...i16(0)]] as const;

describe("metafiles", () => {
  it("draws WMF polygons through the window with the selected pen and brush", () => {
    const { ops, drawn } = draw(
      wmf([
        ...WINDOW,
        RED_BRUSH,
        [0x2fa, [...i16(0, 2, 0), 0, 0, 255, 0]],
        [0x12d, i16(0)],
        [0x12d, i16(1)],
        [0x106, i16(2)],
        [0x324, i16(3, 0, 0, 100, 0, 100, 50)],
      ]),
    );
    expect(drawn).toBe(true);
    const [fill] = only(ops, "fill");
    expect(fill!.path).toEqual([["M", 10, 20], ["L", 210, 20], ["L", 210, 120], ["Z"]]);
    expect(fill!.paint).toEqual({ kind: "solid", color: { r: 1, g: 0, b: 0, a: 1 } });
    expect(fill!.evenOdd).toBe(false);
    expect(only(ops, "stroke")[0]!.style.width).toBeCloseTo(4);
  });

  it("uses the placeable bounds without a window and reuses freed object slots", () => {
    const { ops } = draw(
      wmf(
        [
          [0x2fc, [...i16(0), 0, 255, 0, 0, ...i16(0)]],
          [0x1f0, i16(0)],
          RED_BRUSH,
          [0x12d, i16(0)],
          [0x41b, i16(50, 100, 25, 50)],
        ],
        true,
      ),
    );
    const [fill] = only(ops, "fill");
    expect(fill!.path[0]).toEqual(["M", 110, 70]);
    expect(fill!.paint).toMatchObject({ color: { r: 1, g: 0 } });
  });

  it("restores clips by leaving and entering the page state", () => {
    const { ops } = draw(
      wmf([
        ...WINDOW,
        [0x1e, []],
        [0x416, i16(25, 50, 0, 0)],
        [0x41b, i16(50, 100, 0, 0)],
        [0x127, i16(-1)],
        [0x41b, i16(50, 100, 0, 0)],
      ]),
    );
    expect(ops.map((entry) => entry.op)).toEqual(["save", "clip", "fill", "stroke", "restore", "fill", "stroke"]);
  });

  it("draws EMF paths with curves, world transforms and 16-bit points", () => {
    const { ops } = draw(
      emf([
        [35, f32(2, 0, 0, 2, 10, 0)],
        [59, []],
        [27, i32(0, 0)],
        [88, [...i32(0, 0, 0, 0), ...i32(3), ...i16(10, 0, 20, 10, 20, 20)]],
        [54, i32(0, 20)],
        [61, []],
        [60, []],
        [62, i32(0, 0, 0, 0)],
      ]),
    );
    expect(ops).toHaveLength(1);
    expect(only(ops, "fill")[0]!.path).toEqual([
      ["M", 30, 20],
      ["C", 70, 20, 110, 60, 110, 100],
      ["L", 30, 100],
      ["Z"],
    ]);
  });

  it("turns ellipses, pies and arcs into curves with the right direction", () => {
    const { ops } = draw(emf([[42, i32(0, 0, 100, 50)], [47, i32(0, 0, 100, 50, 100, 25, 50, 0)], [45, i32(0, 0, 100, 50, 100, 25, 50, 0)]]));
    const strokes = only(ops, "stroke");
    expect(strokes[0]!.path.filter((entry) => entry[0] === "C")).toHaveLength(4);
    expect(strokes[1]!.path.map((entry) => entry[0])).toEqual(["M", "C", "L", "Z"]);
    const end = strokes[2]!.path[1] as readonly number[];
    expect(end[5]).toBeCloseTo(110);
    expect(end[6]).toBeCloseTo(20);
  });

  it("places text by alignment and by the given character steps", () => {
    const font = [...i16(-10, 0, 0, 0, 400), 0, 0, 0, 0, 0, 0, 0, 0, ...Array.from("Arial\0", (c) => c.charCodeAt(0))];
    const { ops } = draw(
      wmf([
        ...WINDOW,
        [0x2fb, font],
        [0x12d, i16(0)],
        [0x102, i16(1)],
        [0x12e, i16(24 | 2)],
        [0xa32, [...i16(30, 80, 5, 0), ...Array.from("ab cd", (c) => c.charCodeAt(0)), 0, ...i16(6, 6, 6, 6, 6)]],
      ]),
    );
    const [transform] = only(ops, "transform");
    expect(transform!.matrix.slice(4)).toEqual([170, 80]);
    const texts = only(ops, "text");
    expect(texts.map((entry) => entry.text)).toEqual(["ab ", "cd"]);
    expect(texts[0]!.x).toBeCloseTo(-60);
    expect(texts[1]!.x).toBeCloseTo(-24);
  });

  it("draws bitmaps with a mask step and an ink step as transparent pictures", () => {
    const dib = [...i32(40, 2, 1), ...i16(1, 24), ...i32(0, 0, 0, 0, 0, 0), 255, 255, 255, 0, 0, 0, 0, 0];
    const blit = (rop: number): readonly [number, number[]] => [0xb41, [...i32(rop), ...i16(1, 2, 0, 0, 50, 100, 0, 0), ...dib]];
    const { ops, drawn } = draw(wmf([...WINDOW, blit(0x8800c6), blit(0x660046)]));
    expect(drawn).toBe(true);
    const images = only(ops, "image");
    expect(images).toHaveLength(2);
    expect(images[0]!.box).toEqual({ x: 0, y: 0, w: 2, h: 1 });
    expect(only(ops, "transform")[0]!.matrix).toEqual([100, 0, 0, 100, 10, 20]);
  });

  it("keeps only the named part of a bitmap", () => {
    const pixels = Array.from({ length: 4 }, () => [1, 2, 3, 4, 5, 6, 7, 8, 9, 1, 2, 3]).flat();
    const dib = [...i32(40, 4, 4), ...i16(1, 24), ...i32(0, 0, 0, 0, 0, 0), ...pixels];
    const { ops } = draw(wmf([...WINDOW, [0xb41, [...i32(0xcc0020), ...i16(2, 2, 1, 1, 50, 100, 0, 0), ...dib]]]));
    expect(only(ops, "image")[0]!.image).toEqual({ width: 2, height: 2 });
  });

  it("unpacks compressed files and changes colors on request", () => {
    const plain = wmf([...WINDOW, RED_BRUSH, [0x12d, i16(0)], [0x418, i16(50, 100, 0, 0)]]);
    const { ops } = draw(gzipSync(plain), (color) => ({ ...color, r: 0, b: 1 }));
    expect(only(ops, "fill")[0]!.paint).toMatchObject({ color: { r: 0, b: 1 } });
  });

  it("returns false for empty, foreign and damaged files and always closes the page state", () => {
    expect(draw(emf([])).drawn).toBe(false);
    expect(draw(new Uint8Array(0)).drawn).toBe(false);
    expect(draw(new Uint8Array(200).fill(7)).drawn).toBe(false);
    const whole = wmf([...WINDOW, [0x416, i16(25, 50, 0, 0)], [0x41b, i16(50, 100, 0, 0)], [0x324, i16(30000, 1, 2)]]);
    for (let length = 0; length <= whole.length; length += 3) {
      const { ops } = draw(whole.slice(0, length));
      expect(only(ops, "save")).toHaveLength(only(ops, "restore").length);
    }
  });

  it("fills slides with vector pictures in the colors and opacity of the slide", async () => {
    const picture = wmf([...WINDOW, RED_BRUSH, [0x12d, i16(0)], [0x41b, i16(50, 100, 0, 0)]]);
    const slide = (blip: string, how = "<a:stretch/>"): Parameters<typeof renderOne>[0] => ({
      background: `<p:bg><p:bgPr><a:blipFill><a:blip r:embed="pic">${blip}</a:blip>${how}</a:blipFill></p:bgPr></p:bg>`,
      slide: "",
      rels: relationship("pic", "image", "../media/p.wmf"),
      files: { "ppt/media/p.wmf": picture },
    });
    const last = async (parts: Parameters<typeof renderOne>[0]): Promise<unknown> => {
      const { ops, warnings } = await renderOne(parts);
      expect(warnings).toEqual([]);
      return only(ops, "fill").at(-1)!.paint;
    };
    const paint = (r: number, g: number, b: number, a = 1): unknown => ({ kind: "solid", color: { r, g, b, a } });
    expect(await last(slide(""))).toEqual(paint(1, 0, 0));
    expect(await last(slide('<a:alphaModFix amt="50000"/>'))).toEqual(paint(1, 0, 0, 0.5));
    expect(await last(slide('<a:duotone><a:srgbClr val="0000FF"/><a:srgbClr val="0000FF"/></a:duotone>'))).toEqual(paint(0, 0, 1));
    const { warnings } = await renderOne(slide("", "<a:tile/>"));
    expect(warnings.length).toBe(1);
  });
});
