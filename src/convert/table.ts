import type { DrawTable, Paint, Path, Rect, Rgba, StrokeStyle, TextRequest, XmlNode } from "./types";
import { all, child, flag, num, parseXml } from "./xml";

const color = (name: string, change = ""): string => `<schemeClr val="${name}">${change}</schemeClr>`;
const fill = (name: string, change?: string): string => `<fill><solidFill>${color(name, change)}</solidFill></fill>`;
const edges = (sides: string, name = "", width = 1): string =>
  sides.replace(/\w+ ?/g, (side) => `<${side}><ln w="${width * 12700}">${name ? `<solidFill>${color(name)}</solidFill>` : "<noFill/>"}</ln></${side.trim()}>`);
const region = (name: string, text: string, borders: string, paint = "", bold = true): string =>
  `<${name}><tcTxStyle${bold ? ' b="on"' : ""}>${text && color(text)}</tcTxStyle><tcStyle><tcBdr>${borders}</tcBdr>${paint}</tcStyle></${name}>`;
const GRID = "left right top bottom insideH insideV";

const plain = (line: string): string => region("wholeTbl", "tx1", line && edges(GRID, line), "", false);
const themed = (accent: string): string => {
  const soft = fill(accent, '<alpha val="40000"/>');
  return (
    region("wholeTbl", "dk1", edges(GRID, accent), "", false) +
    region("band1H", "", "", soft, false) +
    region("band1V", "", edges("top bottom", accent), soft, false) +
    region("firstCol", "", edges("left top bottom insideH", accent) + edges("right", accent, 1.5) + edges("insideV")) +
    region("lastCol", "", edges("right top bottom insideH", accent) + edges("left", accent, 1.5) + edges("insideV")) +
    region("lastRow", "", edges("left right", accent) + edges("top bottom", accent, 1.5) + edges("insideH insideV"), "<fill><noFill/></fill>") +
    region("firstRow", "lt1", edges("left right top", accent) + edges("bottom", "lt1", 1.5) + edges("insideH insideV"), fill(accent))
  );
};
const medium = (accent: string): string => {
  const band = fill(accent, '<tint val="40000"/>');
  const head = fill(accent);
  return (
    region("wholeTbl", "dk1", edges(GRID, "lt1"), fill(accent, '<tint val="20000"/>'), false) +
    region("band1H", "", "", band, false) +
    region("band1V", "", "", band, false) +
    region("firstCol", "lt1", "", head) +
    region("lastCol", "lt1", "", head) +
    region("lastRow", "lt1", edges("top", "lt1", 3), head) +
    region("firstRow", "lt1", edges("bottom", "lt1", 3), head)
  );
};
const PRESETS: Record<string, readonly [(accent: string) => string, string]> = {
  "2D5ABB26": [plain, ""],
  "5940675A": [plain, "tx1"],
  "3C2FFA5D": [themed, "accent1"],
  "284E427A": [themed, "accent2"],
  "69C7853C": [themed, "accent3"],
  "775DCB02": [themed, "accent4"],
  "35758FB7": [themed, "accent5"],
  "08FB837D": [themed, "accent6"],
  "073A0DAA": [medium, "dk1"],
  "5C22544A": [medium, "accent1"],
  "21E4AEA4": [medium, "accent2"],
  F5AB1C69: [medium, "accent3"],
  "00A15C55": [medium, "accent4"],
  "7DF18680": [medium, "accent5"],
  "93296810": [medium, "accent6"],
};
const built = new Map<string, XmlNode>();
const preset = (id: string): XmlNode => {
  let style = built.get(id);
  if (!style) {
    const [make, accent] = PRESETS[id.slice(1, 9)] ?? [medium, "accent1"];
    built.set(id, (style = parseXml(`<tblStyle>${make(accent)}</tblStyle>`)));
  }
  return style;
};

const MARGINS = { marL: "lIns", marR: "rIns", marT: "tIns", marB: "bIns", anchor: "anchor", anchorCtr: "anchorCtr", vert: "vert" };
const LINES = { left: "lnL", right: "lnR", top: "lnT", bottom: "lnB", tl2br: "lnTlToBr", tr2bl: "lnBlToTr" };
type Side = keyof typeof LINES;
const SIDES = Object.keys(LINES) as Side[];

interface Edge { paint: Paint; style: StrokeStyle; own: boolean }
interface Cell {
  r: number; c: number; rows: number; cols: number; text?: Omit<TextRequest, "box">;
  fill?: (box: Rect) => Paint | null; color?: Rgba; bold?: boolean; edges: Partial<Record<Side, Edge | null>>;
}

const darkness = ({ paint }: Edge): number => {
  const c = paint.kind === "solid" ? paint.color : paint.stops[0]?.color;
  return c ? -0.299 * c.r - 0.587 * c.g - 0.114 * c.b : 0;
};
const stronger = (a: Edge | null, b: Edge | null): Edge | null => {
  if (!a || !b) return a ?? b;
  return (Number(b.own) - Number(a.own) || b.style.width - a.style.width || darkness(b) - darkness(a)) > 0 ? b : a;
};
const sums = (sizes: readonly number[]): number[] => {
  const out = [0];
  for (const size of sizes) out.push(out[out.length - 1]! + size);
  return out;
};
const outline = ({ x, y, w, h }: Rect): Path => [["M", x, y], ["L", x + w, y], ["L", x + w, y + h], ["L", x, y + h], ["Z"]];

export const drawTable: DrawTable = (scope, table, box, styles, drawText) => {
  const { theme, page } = scope;
  const props = child(table, "tblPr");
  const raw = all(table, "tr").map((row) => all(row, "tc"));
  let widths = all(child(table, "tblGrid"), "gridCol").map((column) => Math.max(0, num(column, "w") / 12700));
  if (!widths.some((w) => w > 0)) {
    const count = widths.length || Math.max(0, ...raw.map((row) => row.length));
    widths = Array.from({ length: count }, () => box.w / count);
  }
  const heights = all(table, "tr").map((row) => Math.max(0, num(row, "h") / 12700));
  const nR = raw.length;
  const nC = widths.length;
  if (!nR || !nC) return;
  const xs = sums(widths);
  const width = xs[nC]!;

  const id = child(props, "tableStyleId")?.text.trim().toUpperCase();
  const style = child(props, "tableStyle") ?? (id ? all(scope.pack.part("ppt/tableStyles.xml")?.root, "tblStyle").find((entry) => entry.attrs.styleId?.trim().toUpperCase() === id) ?? preset(id) : undefined);
  const [rtl, firstRow, lastRow, firstCol, lastCol, bandRow, bandCol] = ["rtl", "firstRow", "lastRow", "firstCol", "lastCol", "bandRow", "bandCol"].map((name) => flag(props, name));

  const fillOf = (parent: XmlNode | undefined): Cell["fill"] => {
    const holder = child(parent, "fill") ?? parent;
    if (holder?.children.some((entry) => entry.name.endsWith("Fill"))) return (area) => scope.paint(holder, area);
    const ref = child(parent, "fillRef");
    const solid = num(ref, "idx") > 0 ? theme.color(ref) : null;
    return ref && (() => solid && { kind: "solid", color: solid });
  };
  const known = new Map<XmlNode, Edge | null>();
  const lineOf = (node: XmlNode, own: boolean): Edge | null => {
    let edge = known.get(node);
    if (edge === undefined) {
      const line = scope.line(node, { ...box, w: width });
      known.set(node, (edge = line && { ...line, own }));
    }
    return edge;
  };
  const styledLine = (slot: XmlNode): Edge | null | undefined => {
    const line = child(slot, "ln");
    if (line) return lineOf(line, false);
    const ref = child(slot, "lnRef");
    const solid = num(ref, "idx") > 0 ? theme.color(ref) : null;
    return ref && solid && { paint: { kind: "solid", color: solid }, style: { width: num(ref, "idx") < 2 ? 1 : num(ref, "idx") < 3 ? 1.5 : 2, cap: "butt", join: "miter", dash: [] }, own: false };
  };

  const read = (r: number, c: number, tc: XmlNode): Cell => {
    const rows = Math.max(1, Math.min(nR - r, Math.floor(num(tc, "rowSpan", 1))));
    const cols = Math.max(1, Math.min(nC - c, Math.floor(num(tc, "gridSpan", 1))));
    const cell: Cell = { r, c, rows, cols, edges: {} };
    const [top, bottom, left, right] = [r === 0, r + rows === nR, c === 0, c + cols === nC];
    const [inTop, inBottom, inLeft, inRight] = [firstRow && top, lastRow && bottom, firstCol && left, lastCol && right];
    const apply = (name: string, on: boolean | undefined, column: boolean, row: boolean): void => {
      const part = on ? child(style, name) : undefined;
      const text = child(part, "tcTxStyle");
      const look = child(part, "tcStyle");
      cell.bold = text?.attrs.b === "on" || (text?.attrs.b === "off" ? false : cell.bold);
      cell.color = theme.color(text) ?? cell.color;
      cell.fill = fillOf(look) ?? cell.fill;
      const outer: Record<Side, boolean> = { left: column || left, right: column || right, top: row || top, bottom: row || bottom, tl2br: true, tr2bl: true };
      for (const side of SIDES) {
        const slot = child(child(look, "tcBdr"), outer[side] ? side : side === "left" || side === "right" ? "insideV" : "insideH");
        const edge = slot && styledLine(slot);
        if (edge !== undefined) cell.edges[side] = edge;
      }
    };
    apply("wholeTbl", true, false, false);
    apply((r - (firstRow ? 1 : 0)) % 2 ? "band2H" : "band1H", bandRow && !inTop && !inBottom, false, true);
    apply((c - (firstCol ? 1 : 0)) % 2 ? "band2V" : "band1V", bandCol && !inLeft && !inRight, true, false);
    apply("firstCol", inLeft, true, false);
    apply("lastCol", inRight, true, false);
    apply("firstRow", inTop, false, true);
    apply("lastRow", inBottom, false, true);
    apply("nwCell", inTop && inLeft, true, true);
    apply("neCell", inTop && inRight, true, true);
    apply("swCell", inBottom && inLeft, true, true);
    apply("seCell", inBottom && inRight, true, true);

    const tcPr = child(tc, "tcPr");
    cell.fill = fillOf(tcPr) ?? cell.fill;
    for (const side of SIDES) {
      const line = child(tcPr, LINES[side]);
      if (line) cell.edges[side] = lineOf(line, true);
    }
    const attrs = Object.fromEntries(Object.entries(MARGINS).flatMap(([from, to]) => (tcPr?.attrs[from] === undefined ? [] : [[to, tcPr.attrs[from]]])));
    const body = child(tc, "txBody");
    if (body) cell.text = { body, styles, bodyProperties: [{ name: "bodyPr", attrs, children: [], text: "" }], defaultColor: cell.color, forceBold: cell.bold };
    return cell;
  };

  const grid: (Cell | undefined)[][] = raw.map(() => []);
  const cells: Cell[] = [];
  raw.forEach((row, r) =>
    row.slice(0, nC).forEach((tc, c) => {
      if (grid[r]![c] || flag(tc, "hMerge") || flag(tc, "vMerge")) return;
      const cell = read(r, c, tc);
      cells.push(cell);
      for (const line of grid.slice(r, r + cell.rows)) for (let i = 0; i < cell.cols; i++) line[c + i] = cell;
    }),
  );
  for (const { r, c, rows, cols, text } of cells) {
    if (!text || /vert/i.test(text.bodyProperties[0]!.attrs.vert ?? "")) continue;
    const need = drawText(scope, { ...text, box: { x: 0, y: 0, w: xs[c + cols]! - xs[c]!, h: 0 } }, true).height;
    heights[r + rows - 1]! += Math.max(0, need - sums(heights.slice(r, r + rows)).at(-1)!);
  }

  const ys = sums(heights);
  const area = (r: number, c: number, rows: number, cols: number): Rect => {
    const w = xs[c + cols]! - xs[c]!;
    return { x: box.x + (rtl ? width - xs[c]! - w : xs[c]!), y: box.y + ys[r]!, w, h: ys[r + rows]! - ys[r]! };
  };
  const paint = (cover: Rect, make: Cell["fill"]): void => {
    const found = make?.(cover);
    if (found) page.fill(outline(cover), found);
  };
  paint(area(0, 0, nR, nC), fillOf(props) ?? fillOf(child(style, "tblBg")));
  for (const cell of cells) paint(area(cell.r, cell.c, cell.rows, cell.cols), cell.fill);

  const edge = (r: number, c: number, side: Side): Edge | null => {
    const own = child(child(raw[r]?.[c], "tcPr"), LINES[side]);
    return grid[r]?.[c] ? (own ? lineOf(own, true) : grid[r][c].edges[side] ?? null) : null;
  };
  const stroke = (line: Edge | null | undefined, x1: number, y1: number, x2: number, y2: number): void => {
    if (line) page.stroke([["M", x1, y1], ["L", x2, y2]], line.paint, line.style);
  };
  const [before, after]: Side[] = rtl ? ["left", "right"] : ["right", "left"];
  for (let r = 0; r <= nR; r++) {
    for (let c = 0; c < nC; c++) {
      const { x, y, w } = area(r, c, 0, 1);
      if (grid[r - 1]?.[c] !== grid[r]?.[c]) stroke(stronger(edge(r - 1, c, "bottom"), edge(r, c, "top")), x, y, x + w, y);
    }
  }
  for (let c = 0; c <= nC; c++) {
    for (let r = 0; r < nR; r++) {
      const { x, y, h } = area(r, c, 1, 0);
      if (grid[r]![c - 1] !== grid[r]![c]) stroke(stronger(edge(r, c - 1, before!), edge(r, c, after!)), x, y, x, y + h);
    }
  }
  for (const cell of cells) {
    const { x, y, w, h } = area(cell.r, cell.c, cell.rows, cell.cols);
    stroke(cell.edges.tl2br, x, y, x + w, y + h);
    stroke(cell.edges.tr2bl, x + w, y, x, y + h);
    if (cell.text) drawText(scope, { ...cell.text, box: { x, y, w, h } });
  }
};
