import { gzipSync, zlibSync } from "fflate";
import { describe, expect, it } from "vitest";
import { convertPptx } from "../../src/convert/convert";
import { createFontBook } from "../../src/convert/fonts";
import { decodeImage, decodePixels } from "../../src/convert/images";
import { drawMetafile } from "../../src/convert/metafile";
import { createPdf } from "../../src/convert/pdf";
import { deck, FRAME } from "./deckBuilder";

const SECONDS = 1_000;
const bytesOf = (size: number, values: readonly number[]): number[] =>
  values.flatMap((value) => Array.from({ length: size }, (_, i) => (value >> (i * 8)) & 255));
const i16 = (...values: number[]): number[] => bytesOf(2, values);
const i32 = (...values: number[]): number[] => bytesOf(4, values);

function repeat(head: readonly number[], record: readonly number[], count: number, tail: readonly number[] = []): Uint8Array {
  const out = new Uint8Array(head.length + record.length * count + tail.length);
  out.set(head);
  for (let i = 0; i < count; i++) out.set(record, head.length + i * record.length);
  out.set(tail, head.length + record.length * count);
  return out;
}

const WMF_HEAD = [...i16(1, 9, 0x300), ...i32(0), ...i16(0), ...i32(0), ...i16(0)];
const EMF_HEAD = [
  ...i32(1, 108, 0, 0, 100, 50, 0, 0, 10_000, 5_000, 0x464d4520, 0x10000, 0, 0),
  ...i16(9, 0),
  ...i32(0, 0, 0, 100, 100, 100, 100),
  ...i32(0, 0, 0, 0, 0),
];
const wmfRecord = (code: number, data: readonly number[]): number[] => [...i32(3 + data.length / 2), ...i16(code), ...data];
const emfRecord = (id: number, data: readonly number[]): number[] => [...i32(id, 8 + data.length), ...data];
const RECTANGLE = emfRecord(43, i32(0, 0, 50, 25));

function draw(bytes: Uint8Array): { drawn: boolean; depth: number; ms: number } {
  const pdf = createPdf();
  const page = pdf.addPage(720, 540);
  page.save();
  const start = performance.now();
  const drawn = drawMetafile(page, pdf, createFontBook(), bytes, { x: 0, y: 0, w: 200, h: 100 });
  return { drawn, depth: page.depth, ms: performance.now() - start };
}

function bitmap(width: number, height: number, depth: number, packing: number, pixels: readonly number[]): Uint8Array {
  const header = [...i32(40, width, height), ...i16(1, depth), ...i32(packing, 0, 0, 0, 0, 0)];
  const colors = depth <= 8 ? Array.from({ length: 4 << depth }, (_, i) => i & 255) : [];
  const from = 14 + header.length + colors.length;
  return new Uint8Array([0x42, 0x4d, ...i32(from + pixels.length, 0, from), ...header, ...colors, ...pixels]);
}

describe("metafiles that try to use up time or memory", () => {
  it("refuses a compressed drawing that unpacks to more than 64 MB", () => {
    const packed = gzipSync(repeat(EMF_HEAD, RECTANGLE, 200_000));
    new DataView(packed.buffer, packed.byteOffset).setUint32(packed.length - 4, 65 * 1024 * 1024, true);
    expect(draw(packed).drawn).toBe(false);
    expect(draw(gzipSync(repeat(EMF_HEAD, RECTANGLE, 20))).drawn).toBe(true);
  });

  const picture = [...i32(40, 5_000, 5_000), ...i16(1, 8), ...i32(1, 0, 0, 0, 1, 0), ...i32(0xff0000), ...i16(0x100)];
  const traps: [name: string, bytes: Uint8Array][] = [
    ["new brushes", repeat(WMF_HEAD, wmfRecord(0x2fc, i16(0, 0, 0, 0)), 400_000)],
    ["clip areas", repeat(EMF_HEAD, emfRecord(30, i32(0, 0, 50, 25)), 100_000, RECTANGLE)],
    ["saved states", repeat(EMF_HEAD, emfRecord(33, []), 2_000_000)],
    ["large pictures in small records", repeat(WMF_HEAD, wmfRecord(0x940, [...i32(0xcc0020), ...i16(0, 0, 50, 50, 0, 0), ...picture]), 100)],
    ["texts longer than their record", repeat(EMF_HEAD, emfRecord(108, i32(0, 0, 0x7fffffff, 0x100, 0, 0, 0)), 50_000)],
  ];
  it.each(traps)("stops drawing after too many %s", (_name, bytes) => {
    const { depth, ms } = draw(bytes);
    expect(depth).toBe(1);
    expect(ms).toBeLessThan(5 * SECONDS);
  });

  it("leaves the page state as it was when a drawing ends halfway", () => {
    const clip = emfRecord(30, i32(0, 0, 50, 25));
    const cut = emfRecord(84, i32(0, 0, 0, 0, 0, 0, 0, 0, 0, 1)).slice(0, 48);
    cut.splice(4, 4, ...i32(48));
    const bytes = new Uint8Array([...EMF_HEAD, ...clip, ...RECTANGLE, ...cut]);
    expect(draw(bytes)).toMatchObject({ drawn: true, depth: 1 });
    for (let end = 0; end < bytes.length; end += 3) expect(draw(bytes.slice(0, end)).depth).toBe(1);
  });
});

describe("damaged pictures", () => {
  const pixels = Array.from({ length: 32 * 32 * 3 }, (_, i) => (i * 7) & 255);
  const samples = [
    bitmap(32, 32, 24, 0, pixels),
    bitmap(32, -32, 8, 0, pixels),
    bitmap(32, 32, 8, 1, [5, 7, 0, 3, 1, 2, 3, 0, 0, 0, 0, 2, 9, 1, 4, 4, 0, 1]),
    bitmap(32, 32, 4, 2, [5, 0x71, 0, 3, 0x12, 0x30, 0, 1]),
    bitmap(32, 32, 16, 0, pixels),
  ];
  it("reads BMP files and never throws for changed or cut bytes", () => {
    let seed = 11;
    const next = (limit: number): number => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    for (const sample of samples) {
      expect(decodeImage(sample)).toMatchObject({ width: 32, height: 32 });
      for (let i = 0; i < 400; i++) {
        const bytes = i % 4 ? sample.slice() : sample.slice(0, next(sample.length));
        if (i % 4) for (let k = 0; k < 3; k++) bytes[next(i % 2 ? 60 : bytes.length)] = next(256);
        expect(() => decodeImage(bytes)).not.toThrow();
      }
    }
  });

  const png = (width: number, height: number, type: number, data: Uint8Array): Uint8Array => {
    const big = (value: number): number[] => i32(value).reverse();
    const chunk = (name: string, body: ArrayLike<number>): number[] => [
      ...big(body.length),
      ...Array.from(name, (letter) => letter.charCodeAt(0)),
      ...Array.from(body),
      ...big(0),
    ];
    return new Uint8Array([
      ...[137, 80, 78, 71, 13, 10, 26, 10],
      ...chunk("IHDR", [...big(width), ...big(height), 8, type, 0, 0, 0]),
      ...chunk("IDAT", data),
      ...chunk("IEND", []),
    ]);
  };

  it("does not unpack more PNG data than the picture needs", () => {
    const bomb = png(4, 4, 6, zlibSync(new Uint8Array(100_000_000)));
    const before = process.memoryUsage().arrayBuffers;
    decodeImage(bomb);
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(20_000_000);
  });

  it("does not recolor a PNG with an impossible size", () => {
    expect(decodePixels(png(60_000, 60_000, 2, zlibSync(new Uint8Array(100))))).toBeNull();
  });
});

describe("previews of old embedded objects", () => {
  const vml = (body: string): Uint8Array =>
    deck({
      shapes:
        `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="o"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>${FRAME.replaceAll("a:xfrm", "p:xfrm")}` +
        `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/presentationml/2006/ole"><p:oleObj spid="_x0000_s1"/></a:graphicData></a:graphic></p:graphicFrame>`,
      slideRels: [["rId3", "vmlDrawing", "../drawings/v.vml"]],
      files: {
        "ppt/drawings/v.vml": body,
        "ppt/drawings/_rels/v.vml.rels": '<Relationships><Relationship Id="rId1" Type="x/image" Target="../media/a.emf"/></Relationships>',
        "ppt/media/a.emf": repeat(EMF_HEAD, RECTANGLE, 1),
      },
    });
  const good = '<xml><v:shape id="_x0000_s1"><v:imagedata o:relid="rId1"/></v:shape></xml>';

  it("draws the preview and explains when it is missing or damaged", async () => {
    expect((await convertPptx(vml(good))).warnings).toEqual([]);
    for (const body of ["", "<xml", good.slice(0, 60), good.replace("rId1", "rId9"), good.replace("s1", "s2"), "\0\0\0"]) {
      const { slides, warnings } = await convertPptx(vml(body));
      expect(slides).toBe(1);
      expect(warnings.length).toBeLessThanOrEqual(1);
    }
  });
});
