import { describe, expect, it } from "vitest";
import { drawTable } from "../../src/convert/table";
import type { DrawScope, Paint, Path, Rect, Rgba, StrokeStyle, TextRequest, XmlNode } from "../../src/convert/types";
import { child, num, parseXml } from "../../src/convert/xml";

interface Fill { box: Rect; color: string }
interface Stroke { x1: number; y1: number; x2: number; y2: number; color: string; width: number }

const names: string[] = [];
const named = (name: string): Rgba => {
  if (!names.includes(name)) names.push(name);
  return { r: names.indexOf(name) / 100, g: 0, b: 0, a: 1 };
};
const nameOf = (paint: Paint): string => (paint.kind === "solid" ? names[Math.round(paint.color.r * 100)]! : "gradient");
const color = (node: XmlNode | undefined): Rgba | null => {
  const scheme = node?.name === "schemeClr" ? node : child(node, "schemeClr");
  const change = scheme?.children[0];
  return scheme ? named(scheme.attrs.val! + (change ? ` ${change.name}${num(change, "val") / 1000}` : "")) : null;
};

const pt = (value: number): number => value * 12700;
const solid = (name: string): string => `<solidFill><schemeClr val="${name}"/></solidFill>`;
const line = (tag: string, name: string, width = 1): string => `<${tag} w="${pt(width)}">${solid(name)}</${tag}>`;
const cell = (text: string, tcPr = "", attrs = ""): string => `<tc ${attrs}><txBody><p><r><t>${text}</t></r></p></txBody>${tcPr}</tc>`;
const table = (rows: string[][], props = "<tblPr/>", widths = [50, 30], height = 20): string =>
  `<tbl>${props}<tblGrid>${widths.map((w) => `<gridCol w="${pt(w)}"/>`).join("")}</tblGrid>${rows.map((row) => `<tr h="${pt(height)}">${row.join("")}</tr>`).join("")}</tbl>`;

function draw(xml: string, options: { height?: (request: TextRequest) => number; styles?: string } = {}) {
  const fills: Fill[] = [];
  const strokes: Stroke[] = [];
  const texts: { text: string; box: Rect; request: TextRequest }[] = [];
  const unused = (): never => { throw new Error("unused"); };
  const root = parseXml(xml);
  const scope: DrawScope = {
    page: {
      depth: 0,
      save: unused,
      restore: unused,
      transform: unused,
      clip: unused,
      text: unused,
      image: unused,
      link: unused,
      fill: (path: Path, paint: Paint) => {
        const [from, , to] = path as [[string, number, number], unknown, [string, number, number]];
        fills.push({ box: { x: from[1], y: from[2], w: to[1] - from[1], h: to[2] - from[2] }, color: nameOf(paint) });
      },
      stroke: (path: Path, paint: Paint, style: StrokeStyle) => {
        const [from, to] = path as [[string, number, number], [string, number, number]];
        strokes.push({ x1: from[1], y1: from[2], x2: to[1], y2: to[2], color: nameOf(paint), width: style.width });
      },
    },
    pdf: { addPage: unused, addImage: unused, addPixels: unused, finish: unused },
    fonts: { face: unused },
    host: {},
    pack: { part: (path) => (options.styles ? { path, root: parseXml(options.styles), target: () => null, targetOfType: () => null } : null), bytes: () => null },
    part: { path: "slide", root, target: () => null, targetOfType: () => null },
    theme: { format: { fills: [], lines: [], effects: [], backgrounds: [] }, color, fontFamily: (name) => name },
    slideNumber: 1,
    paint: (parent) => {
      const found = color(child(parent, "solidFill"));
      return found && { kind: "solid", color: found };
    },
    line: (node) => {
      const found = color(child(node, "solidFill"));
      return found && { paint: { kind: "solid", color: found }, style: { width: num(node, "w") / 12700, cap: "butt", join: "miter", dash: [] } };
    },
    warn: unused,
  };
  drawTable(scope, root, { x: 100, y: 200, w: 80, h: 40 }, [], (_scope, request, measureOnly) => {
    if (!measureOnly) texts.push({ text: request.body.children[0]!.children[0]!.children[0]!.text, box: request.box, request });
    return { height: options.height?.(request) ?? 0 };
  });
  const colorAt = (x: number, y: number): string | undefined => fills.filter(({ box }) => x > box.x && x < box.x + box.w && y > box.y && y < box.y + box.h).at(-1)?.color;
  const edgeAt = (x: number, y: number): Stroke | undefined => strokes.find((s) => (s.x1 === s.x2 ? s.x1 === x && y > s.y1 && y < s.y2 : s.y1 === y && x > s.x1 && x < s.x2));
  return { fills, strokes, texts, colorAt, edgeAt };
}

const grid = [[cell("a"), cell("b")], [cell("c"), cell("d")]];
const styled = (id: string, flags = ""): string => `<tblPr ${flags}><tableStyleId>{${id}}</tableStyleId></tblPr>`;
const MEDIUM = "5C22544A-7EE6-4342-B048-85BDC9FD1C3A";

describe("table layout", () => {
  it("places cells by column width and row height", () => {
    const { texts, fills, strokes } = draw(table(grid));
    expect(texts.map(({ text, box }) => [text, box])).toEqual([
      ["a", { x: 100, y: 200, w: 50, h: 20 }],
      ["b", { x: 150, y: 200, w: 30, h: 20 }],
      ["c", { x: 100, y: 220, w: 50, h: 20 }],
      ["d", { x: 150, y: 220, w: 30, h: 20 }],
    ]);
    expect(fills).toEqual([]);
    expect(strokes).toEqual([]);
  });

  it("mirrors the columns of a right-to-left table", () => {
    const { texts, edgeAt } = draw(table([[cell("a", `<tcPr>${line("lnR", "red")}</tcPr>`), cell("b")]], '<tblPr rtl="1"/>'));
    expect(texts.map(({ box }) => box.x)).toEqual([130, 100]);
    expect(edgeAt(180, 210)?.color).toBe("red");
  });

  it("shares the width of the frame when the grid has none", () => {
    expect(draw(table(grid, "<tblPr/>", [])).texts.map(({ box }) => box.w)).toEqual([40, 40, 40, 40]);
  });

  it("grows a row to fit its text and moves the rows below", () => {
    const { texts } = draw(table(grid), { height: ({ body }) => (body.children[0]!.children[0]!.children[0]!.text === "b" ? 35 : 5) });
    expect(texts.map(({ box }) => [box.y, box.h])).toEqual([[200, 35], [200, 35], [235, 20], [235, 20]]);
  });

  it("does not grow a row for vertical text", () => {
    const { texts } = draw(table([[cell("a", '<tcPr vert="vert270"/>'), cell("b")]]), { height: ({ bodyProperties }) => (bodyProperties[0]!.attrs.vert ? 90 : 5) });
    expect(texts[0]!.box.h).toBe(20);
  });

  it("passes cell margins and anchor to the text", () => {
    const { request } = draw(table([[cell("a", '<tcPr marL="0" marB="12700" anchor="ctr"/>')]])).texts[0]!;
    expect(request.bodyProperties[0]!.attrs).toEqual({ lIns: "0", bIns: "12700", anchor: "ctr" });
  });
});

describe("merged cells", () => {
  const red = `<tcPr>${["lnL", "lnR", "lnT", "lnB"].map((tag) => line(tag, "red")).join("")}</tcPr>`;

  it("draws a cell over several columns once, without inner lines", () => {
    const { texts, edgeAt } = draw(table([[cell("a", red, 'gridSpan="2"'), cell("", "", 'hMerge="1"')], [cell("c"), cell("d")]]));
    expect(texts[0]).toMatchObject({ text: "a", box: { x: 100, y: 200, w: 80, h: 20 } });
    expect(texts.map(({ text }) => text)).toEqual(["a", "c", "d"]);
    expect(edgeAt(150, 210)).toBeUndefined();
    expect(edgeAt(180, 210)?.color).toBe("red");
  });

  it("draws a cell over several rows once, without inner lines", () => {
    const { texts, edgeAt } = draw(table([[cell("a", red, 'rowSpan="2"'), cell("b")], [cell("", "", 'vMerge="1"'), cell("d")]]));
    expect(texts[0]!.box).toEqual({ x: 100, y: 200, w: 50, h: 40 });
    expect(edgeAt(125, 220)).toBeUndefined();
    expect(edgeAt(125, 240)?.color).toBe("red");
  });

  it("adds missing height to the last row of the cell", () => {
    const { texts } = draw(table([[cell("a", "", 'rowSpan="2"'), cell("b")], [cell("", "", 'vMerge="1"'), cell("d")]]), {
      height: ({ box }) => (box.w === 50 ? 60 : 5),
    });
    expect(texts.map(({ box }) => box.h)).toEqual([60, 20, 40]);
  });
});

describe("borders", () => {
  const pair = (left: string, right: string) => draw(table([[cell("a", `<tcPr>${left}</tcPr>`), cell("b", `<tcPr>${right}</tcPr>`)]])).edgeAt(150, 210);

  it("draws a shared edge once with the wider line", () => {
    expect(pair(line("lnR", "red", 1), line("lnL", "blue", 3))).toMatchObject({ color: "blue", width: 3 });
    expect(pair(line("lnR", "red", 3), line("lnL", "blue", 1))).toMatchObject({ color: "red", width: 3 });
  });

  it("prefers a line of the cell over a wider line of the style", () => {
    const rows = [[cell("a", `<tcPr>${line("lnB", "red", 0.5)}</tcPr>`), cell("b")], [cell("c"), cell("d")]];
    const { edgeAt } = draw(table(rows, styled(MEDIUM, 'firstRow="1"')));
    expect(edgeAt(125, 220)).toMatchObject({ color: "red", width: 0.5 });
    expect(edgeAt(165, 220)).toMatchObject({ color: "lt1", width: 3 });
  });

  it("draws diagonals", () => {
    const { strokes } = draw(table([[cell("a", `<tcPr>${line("lnTlToBr", "red")}${line("lnBlToTr", "blue")}</tcPr>`)]]));
    expect(strokes).toMatchObject([
      { x1: 100, y1: 200, x2: 150, y2: 220, color: "red" },
      { x1: 150, y1: 200, x2: 100, y2: 220, color: "blue" },
    ]);
  });
});

describe("table styles", () => {
  it("draws the default style with header, bands and total row", () => {
    const rows = [[cell("a"), cell("b")], [cell("c"), cell("d")], [cell("e"), cell("f")], [cell("g"), cell("h")]];
    const { colorAt, texts } = draw(table(rows, styled(MEDIUM, 'firstRow="1" lastRow="1" bandRow="1"')));
    expect([210, 230, 250, 270].map((y) => colorAt(110, y))).toEqual(["accent1", "accent1 tint40", "accent1 tint20", "accent1"]);
    expect(texts.map(({ request }) => request.forceBold)).toEqual([true, true, undefined, undefined, undefined, undefined, true, true]);
    expect(texts[0]!.request.defaultColor).toEqual(named("lt1"));
    expect(texts[2]!.request.defaultColor).toEqual(named("dk1"));
  });

  it("falls back to the default style for an unknown id", () => {
    expect(draw(table(grid, styled("00000000-0000-0000-0000-000000000000"))).colorAt(110, 210)).toBe("accent1 tint20");
  });

  it("draws only lines in the plain grid style", () => {
    const { fills, strokes } = draw(table(grid, styled("5940675A-B579-460E-94D1-54222C63F5DA")));
    expect(fills).toEqual([]);
    expect(strokes).toHaveLength(12);
    expect(new Set(strokes.map((stroke) => stroke.color))).toEqual(new Set(["tx1"]));
  });

  it("reads styles of the file and lets regions override each other", () => {
    const part = (name: string, fill: string, more = ""): string => `<${name}>${more}<tcStyle><tcBdr/><fill>${solid(fill)}</fill></tcStyle></${name}>`;
    const styles = `<tblStyleLst><tblStyle styleId="{X}"><tblBg><fill>${solid("back")}</fill></tblBg>${part("firstCol", "column", '<tcTxStyle b="on"/>')}${part("firstRow", "row", '<tcTxStyle b="off"/>')}${part("nwCell", "corner")}</tblStyle></tblStyleLst>`;
    const { colorAt, texts, fills } = draw(table(grid, styled("X", 'firstRow="1" firstCol="1"')), { styles });
    expect(fills[0]).toEqual({ box: { x: 100, y: 200, w: 80, h: 40 }, color: "back" });
    expect([colorAt(110, 210), colorAt(160, 210), colorAt(110, 230), colorAt(160, 230)]).toEqual(["corner", "row", "column", "back"]);
    expect(texts.map(({ request }) => request.forceBold)).toEqual([false, false, true, undefined]);
  });

  it("lets a cell replace or remove the fill of its style", () => {
    const rows = [[cell("a", `<tcPr>${solid("red")}</tcPr>`), cell("b", "<tcPr><noFill/></tcPr>")]];
    const { colorAt } = draw(table(rows, styled(MEDIUM)));
    expect(colorAt(110, 210)).toBe("red");
    expect(colorAt(160, 210)).toBeUndefined();
  });
});
