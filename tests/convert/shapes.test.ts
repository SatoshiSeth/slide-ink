import { zlibSync } from "fflate";
import { describe, expect, it } from "vitest";
import type { PageOp } from "./recordingPdf";
import { relationship, renderOne, shape, xfrm, type SlideParts } from "./oneSlide";

const RECT = '<a:prstGeom prst="rect"/>';
const solid = (hex: string): string => `<a:solidFill><a:srgbClr val="${hex}"/></a:solidFill>`;
const only = <K extends PageOp["op"]>(ops: PageOp[], kind: K): Extract<PageOp, { op: K }>[] =>
  ops.filter((entry): entry is Extract<PageOp, { op: K }> => entry.op === kind);
const group = (attrs: string, box: string, inner: string, children: string): string =>
  `<p:grpSp><p:grpSpPr><a:xfrm ${attrs}>${box}${inner}</a:xfrm></p:grpSpPr>${children}</p:grpSp>`;

describe("groups", () => {
  it("keeps line widths and text upright when the group uses tiny units", async () => {
    const { ops, texts } = await renderOne({
      slide: group(
        "",
        '<a:off x="127000" y="254000"/><a:ext cx="2540000" cy="1270000"/>',
        '<a:chOff x="10" y="20"/><a:chExt cx="200" cy="100"/>',
        `<p:sp><p:spPr><a:xfrm><a:off x="110" y="20"/><a:ext cx="100" cy="50"/></a:xfrm>${RECT}<a:ln w="25400">${solid("000000")}</a:ln></p:spPr><p:txBody/></p:sp>`,
      ),
    });
    const [stroke] = only(ops, "stroke");
    expect(stroke!.style.width).toBe(2);
    expect(stroke!.path[0]).toEqual(["M", 110, 20]);
    expect(stroke!.path[2]).toEqual(["L", 210, 70]);
    expect(only(ops, "transform")).toEqual([]);
    expect(texts[0]!.box).toEqual({ x: 110, y: 20, w: 100, h: 50 });
  });

  it("swaps the scale of children turned on their side", async () => {
    const { ops } = await renderOne({
      slide: group(
        "",
        '<a:off x="0" y="0"/><a:ext cx="2540000" cy="1270000"/>',
        '<a:chOff x="0" y="0"/><a:chExt cx="1270000" cy="1270000"/>',
        shape(xfrm(40, 20, 20, 60, 'rot="5400000"') + RECT + solid("FF0000")),
      ),
    });
    expect(only(ops, "fill")[1]!.path.slice(0, 3)).toEqual([["M", 90, -10], ["L", 110, -10], ["L", 110, 110]]);
  });

  it("scales a SmartArt drawing with the group around its frame", async () => {
    const { ops } = await renderOne({
      slide: group(
        "",
        '<a:off x="0" y="0"/><a:ext cx="1270000" cy="1270000"/>',
        '<a:chOff x="0" y="0"/><a:chExt cx="2540000" cy="2540000"/>',
        `<p:graphicFrame>${xfrm(100, 100, 100, 100).replaceAll("a:xfrm", "p:xfrm")}<a:graphic><a:graphicData><dgm:relIds/></a:graphicData></a:graphic></p:graphicFrame>`,
      ),
      rels: relationship("d", "diagramDrawing", "../diagrams/drawing1.xml"),
      files: {
        "ppt/diagrams/drawing1.xml": `<dsp:drawing><dsp:spTree>${shape(xfrm(20, 40, 60, 20) + RECT + solid("FF0000"))}</dsp:spTree></dsp:drawing>`,
      },
    });
    expect(only(ops, "fill")[1]!.path.slice(0, 3)).toEqual([["M", 60, 70], ["L", 90, 70], ["L", 90, 80]]);
  });
});

describe("placeholder styles", () => {
  it("lets the slide's own style win over the master's empty fill and line", async () => {
    const placeholder = '<p:ph type="title"/>';
    const { ops } = await renderOne({
      master: shape(`${xfrm(10, 10, 100, 50)}${RECT}<a:noFill/><a:ln><a:noFill/></a:ln>`, "", placeholder),
      slide: shape(
        "",
        '<p:style><a:lnRef idx="1"><a:srgbClr val="FF0000"/></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef></p:style>',
        placeholder,
      ),
    });
    expect(only(ops, "fill")[1]!.paint).toEqual({ kind: "solid", color: { r: 0, g: 0, b: 1, a: 1 } });
    expect(only(ops, "stroke")[0]!.paint).toEqual({ kind: "solid", color: { r: 1, g: 0, b: 0, a: 1 } });
  });
});

const crc = (bytes: Uint8Array): number => {
  let value = -1;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return ~value;
};

function png(width: number, height: number, kind: number, raw: number[], dotsPerMeter = 0): Uint8Array {
  const chunk = (type: string, data: Uint8Array | number[]): Uint8Array => {
    const out = new Uint8Array(data.length + 12);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set([...type].map((letter) => letter.charCodeAt(0)), 4);
    out.set(data, 8);
    view.setInt32(data.length + 8, crc(out.subarray(4, data.length + 8)));
    return out;
  };
  const u32 = (value: number): number[] => [value >>> 24, (value >> 16) & 255, (value >> 8) & 255, value & 255];
  return Uint8Array.from([
    ...[137, 80, 78, 71, 13, 10, 26, 10],
    ...chunk("IHDR", [...u32(width), ...u32(height), 8, kind, 0, 0, 0]),
    ...(dotsPerMeter ? chunk("pHYs", [...u32(dotsPerMeter), ...u32(dotsPerMeter), 1]) : []),
    ...chunk("IDAT", zlibSync(Uint8Array.from(raw))),
    ...chunk("IEND", []),
  ]);
}

const pictureSlide = (blip: string, how: string, bytes: Uint8Array, name = "p.png"): SlideParts => ({
  background: `<p:bg><p:bgPr><a:blipFill><a:blip r:embed="pic">${blip}</a:blip>${how}</a:blipFill></p:bgPr></p:bg>`,
  slide: "",
  rels: relationship("pic", "image", `../media/${name}`),
  files: { [`ppt/media/${name}`]: bytes },
});

describe("picture fills", () => {
  const DUOTONE = '<a:duotone><a:srgbClr val="800000"/><a:srgbClr val="FFFF00"/></a:duotone>';

  it("recolors PNG pixels between the two duotone colors", async () => {
    const { pixels } = await renderOne(
      pictureSlide(DUOTONE, "<a:stretch/>", png(2, 2, 2, [1, 0, 0, 0, 255, 255, 255, 2, 255, 255, 255, 0, 0, 0])),
    );
    expect([...pixels[0]!]).toEqual([128, 0, 0, 255, 255, 255, 0, 255, 255, 255, 0, 255, 255, 255, 0, 255]);
  });

  it("asks the host for JPEG pixels and lays a flat color over the picture without one", async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 1, 0, 72, 0, 72, 0, 0]);
    const slide = pictureSlide(DUOTONE, "<a:stretch/>", jpeg, "p.jpeg");
    const hosted = await renderOne(slide, {
      decodeImage: async () => ({ rgba: new Uint8ClampedArray([0, 0, 0, 255]), width: 1, height: 1 }),
    });
    expect([...hosted.pixels[0]!]).toEqual([128, 0, 0, 255]);
    expect(only(hosted.ops, "fill")).toEqual([]);
    const plain = await renderOne(slide);
    expect(only(plain.ops, "image").length).toBe(1);
    expect(only(plain.ops, "fill").length).toBe(1);
  });

  it("sizes tiles by the picture's own resolution and alignment", async () => {
    const tile = png(100, 100, 0, new Array<number>(10100).fill(0), 1969);
    const { ops } = await renderOne(pictureSlide("", '<a:tile sx="200000" sy="200000" algn="br"/>', tile));
    const boxes = only(ops, "image").map((entry) => entry.box);
    expect(boxes[0]!.w).toBeCloseTo(288.2, 0);
    expect(boxes.at(-1)!.x + 288).toBeCloseTo(720, 0);
    expect(boxes.at(-1)!.y + 288).toBeCloseTo(540, 0);
  });

  it("stretches past the box and crops the source", async () => {
    const how = '<a:srcRect l="50000"/><a:stretch><a:fillRect l="-50000" t="25000"/></a:stretch>';
    const { ops } = await renderOne(pictureSlide("", how, png(1, 1, 0, [0, 0])));
    expect(only(ops, "image")[0]!.box).toEqual({ x: -1440, y: 135, w: 2160, h: 405 });
  });
});

describe("shadows", () => {
  const SHADOW = '<a:outerShdw blurRad="76200" dist="127000" dir="5400000" rotWithShape="0"><a:srgbClr val="000000"><a:alpha val="40000"/></a:srgbClr></a:outerShdw>';
  const THEME = `<a:effectStyleLst><a:effectStyle><a:effectLst>${SHADOW}</a:effectLst></a:effectStyle></a:effectStyleLst>`;
  const STYLE = '<p:style><a:effectRef idx="1"/></p:style>';
  const box = xfrm(100, 100, 50, 20, 'rot="5400000"') + RECT + solid("FF0000");

  it("stacks three faint copies that fall down the page even when the shape is turned", async () => {
    const { ops } = await renderOne({ theme: THEME, slide: shape(box, STYLE) });
    const [, ...copies] = only(ops, "fill");
    expect(copies.length).toBe(4);
    const seen = copies.slice(0, 3).reduce((rest, { paint }) => rest * (1 - (paint.kind === "solid" ? paint.color.a : 0)), 1);
    expect(1 - seen).toBeCloseTo(0.4, 5);
    expect(copies[0]!.path[0]).toEqual(["M", 98, 98]);
    const [first] = only(ops, "transform");
    const [a, b, c, d, e, f] = first!.matrix;
    expect([a * 125 + c * 110 + e, b * 125 + d * 110 + f].map(Math.round)).toEqual([125, 120]);
  });

  it("draws none when the shape clears its effects", async () => {
    const { ops } = await renderOne({ theme: THEME, slide: shape(`${box}<a:effectLst/>`, STYLE) });
    expect(only(ops, "fill").length).toBe(2);
  });
});

describe("text boxes", () => {
  it("adds the turn of a SmartArt text box to the turn of its shape", async () => {
    const { ops, texts } = await renderOne({
      slide: shape(
        xfrm(0, 0, 100, 50, 'rot="10800000"') + RECT,
        `<p:txBody/>${xfrm(10, 10, 80, 30, 'rot="10800000"').replaceAll("a:xfrm", "p:txXfrm")}`,
      ),
    });
    expect(texts[0]!.box).toEqual({ x: 10, y: 10, w: 80, h: 30 });
    expect(only(ops, "transform")).toEqual([]);
  });

  it("finds the master placeholder by type and never by index", async () => {
    const master = (type: string, idx: number, x: number): string =>
      shape(xfrm(x, 0, 50, 50), "", `<p:ph type="${type}" idx="${idx}"/>`);
    const { texts } = await renderOne({
      master: master("body", 1, 10) + master("sldNum", 4, 99),
      layout: shape("", "", '<p:ph type="body" idx="4"/>'),
      slide: shape("", "<p:txBody/>", '<p:ph idx="4"/>'),
    });
    expect(texts[0]!.box.x).toBe(10);
  });
});

describe("embedded objects", () => {
  const object = (spid: string): string =>
    `<p:graphicFrame><p:xfrm><a:off x="127000" y="254000"/><a:ext cx="1270000" cy="635000"/></p:xfrm><a:graphic><a:graphicData><p:oleObj spid="${spid}" progId="MSGraph.Chart.8"><p:embed/></p:oleObj></a:graphicData></a:graphic></p:graphicFrame>`;
  const parts = (spid: string): SlideParts => ({
    slide: object(spid),
    rels: relationship("vml", "vmlDrawing", "../drawings/vmlDrawing1.vml"),
    files: {
      "ppt/drawings/vmlDrawing1.vml": `<xml><v:shapetype id="_x0000_t75"/><v:shape id="Object" o:spid="_x0000_s1026"><v:imagedata o:relid="rId1" o:title=""/></v:shape></xml>`,
      "ppt/drawings/_rels/vmlDrawing1.vml.rels": `<Relationships>${relationship("rId1", "image", "../media/image1.tiff")}</Relationships>`,
      "ppt/media/image1.tiff": new Uint8Array(40),
    },
  });
  const host = { decodeImage: () => Promise.resolve({ rgba: new Uint8ClampedArray(16), width: 2, height: 2 }) };

  it("shows the preview that PowerPoint 2007 keeps in the old drawing part", async () => {
    const { ops, warnings } = await renderOne(parts("_x0000_s1026"), host);
    expect(only(ops, "image").map(({ box }) => box)).toEqual([{ x: 10, y: 20, w: 100, h: 50 }]);
    expect(warnings).toEqual([]);
  });

  it("says so when an object has no preview", async () => {
    const { ops, warnings } = await renderOne(parts("_x0000_s9"), host);
    expect(only(ops, "image")).toEqual([]);
    expect(warnings).toEqual(["Skipped an embedded object without a preview picture."]);
  });
});
