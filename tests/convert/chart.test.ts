import { describe, expect, it } from "vitest";
import { drawChart } from "../../src/convert/chart";
import { resolveLine, resolvePaint } from "../../src/convert/paint";
import { createTheme } from "../../src/convert/theme";
import { parseXml } from "../../src/convert/xml";
import type { DrawScope, Part, Path, Rect } from "../../src/convert/types";
import { createFakeFontBook, createRecordingPdf, type PageOp } from "./recordingPdf";

const BOX: Rect = { x: 0, y: 0, w: 600, h: 400 };
const ACCENTS = ["4F81BD", "C0504D", "9BBB59", "8064A2", "4BACC6", "F79646"];
const THEME = `<a:theme xmlns:a="a"><a:themeElements><a:clrScheme name="T">
  <a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
  ${ACCENTS.map((color, i) => `<a:accent${i + 1}><a:srgbClr val="${color}"/></a:accent${i + 1}>`).join("")}
</a:clrScheme><a:fontScheme name="T"><a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 4, 0, 0, 0, 2]);

const points = (values: readonly (string | number)[]): string =>
  values.map((value, i) => `<c:pt idx="${i}"><c:v>${value}</c:v></c:pt>`).join("");
const texts = (tag: string, values: readonly string[]): string =>
  `<c:${tag}><c:strRef><c:strCache><c:ptCount val="${values.length}"/>${points(values)}</c:strCache></c:strRef></c:${tag}>`;
const numbers = (tag: string, values: readonly number[], format = "General"): string =>
  `<c:${tag}><c:numRef><c:numCache><c:formatCode>${format}</c:formatCode><c:ptCount val="${values.length}"/>${points(values)}</c:numCache></c:numRef></c:${tag}>`;
const series = (i: number, name: string, body: string): string =>
  `<c:ser><c:idx val="${i}"/><c:order val="${i}"/>${texts("tx", [name])}${body}</c:ser>`;
const axes = (value = "", valuePlace = "l"): string =>
  `<c:catAx><c:axId val="1"/><c:axPos val="b"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:axPos val="${valuePlace}"/><c:majorGridlines/><c:crossAx val="1"/>${value}</c:valAx>`;
const IDS = '<c:axId val="1"/><c:axId val="2"/>';
const SHOW_VALUES = '<c:dLbls><c:showVal val="1"/></c:dLbls>';
const NAMES = texts("cat", ["North", "South", "West"]);
const bars = (body: string, direction = "col", grouping = "clustered"): string =>
  `<c:barChart><c:barDir val="${direction}"/><c:grouping val="${grouping}"/>${body}${IDS}</c:barChart>`;
const UNTITLED = '<c:autoTitleDeleted val="1"/>';

function draw(plotArea: string, before = UNTITLED, after = "", space = "") {
  const themePart: Part = { path: "theme.xml", root: parseXml(THEME), target: () => null, targetOfType: () => null };
  const theme = createTheme(themePart);
  const part: Part = {
    path: "ppt/charts/chart1.xml",
    root: parseXml(
      `<c:chartSpace xmlns:c="c" xmlns:a="a" xmlns:r="r"><c:chart>${before}<c:plotArea>${plotArea}</c:plotArea>${after}</c:chart>${space}</c:chartSpace>`,
    ),
    target: (id) => (id === "rId1" ? "ppt/media/image1.png" : null),
    targetOfType: () => null,
  };
  const { pdf, pages } = createRecordingPdf();
  const warnings: string[] = [];
  const scope: DrawScope = {
    page: pdf.addPage(BOX.w, BOX.h),
    pdf,
    fonts: createFakeFontBook(),
    host: {} as DrawScope["host"],
    pack: { part: () => null, bytes: (path) => (path === "ppt/media/image1.png" ? PNG : null) },
    part,
    theme,
    slideNumber: 1,
    paint: (node, box, placeholder) => resolvePaint(node, box, theme, placeholder),
    line: (node, box, placeholder) => resolveLine(node, box, theme, placeholder),
    warn: (message) => warnings.push(message),
  };
  drawChart(scope, part, BOX);
  const { ops } = pages[0]!;
  return { ops, warnings, words: ops.flatMap((op) => (op.op === "text" ? [op.text] : [])) };
}

function bounds(path: Path): Rect {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const command of path) {
    const values = command.slice(1) as number[];
    if (values.length) {
      xs.push(values[values.length - 2]!);
      ys.push(values[values.length - 1]!);
    }
  }
  const [x, y] = [Math.min(...xs), Math.min(...ys)];
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

function fills(ops: readonly PageOp[], hex: string): Rect[] {
  return ops.flatMap((op) => {
    if (op.op !== "fill" || op.paint.kind !== "solid") return [];
    const { r, g, b } = op.paint.color;
    const found = [r, g, b].map((part) => Math.round(part * 255).toString(16).padStart(2, "0")).join("");
    return found.toUpperCase() === hex ? [bounds(op.path)] : [];
  });
}

function word(ops: readonly PageOp[], text: string): { x: number; baseline: number } {
  const found = ops.find((op) => op.op === "text" && op.text === text);
  if (found?.op !== "text") throw new Error(`No text "${text}"`);
  return found;
}

describe("drawChart", () => {
  it("draws the picture fill of the chart area behind the bars", () => {
    const fill = '<c:spPr><a:blipFill><a:blip r:embed="rId1"><a:alphaModFix amt="40000"/></a:blip><a:stretch/></a:blipFill></c:spPr>';
    const { ops } = draw(bars(series(0, "A", NAMES + numbers("val", [1, 2, 3]))) + axes(), UNTITLED, "", fill);
    const image = ops.findIndex((op) => op.op === "image");
    expect(ops[image]).toEqual({ op: "image", image: { width: 4, height: 2 }, box: BOX, alpha: 0.4 });
    expect(ops.findIndex((op) => op.op === "fill")).toBeGreaterThan(image);
  });

  it("scales columns to their values from a shared zero line", () => {
    const { ops } = draw(bars(series(0, "A", NAMES + numbers("val", [2, 4, -2]))) + axes());
    const [two, four, below] = fills(ops, ACCENTS[0]!);
    expect(four!.h).toBeCloseTo(two!.h * 2);
    expect(two!.y + two!.h).toBeCloseTo(four!.y + four!.h);
    expect(below!.y).toBeCloseTo(two!.y + two!.h);
    expect(two!.x).toBeLessThan(four!.x);
  });

  it("follows the bar direction when the axis positions contradict it", () => {
    const { ops } = draw(bars(series(0, "A", NAMES + numbers("val", [2, 4, 1])), "bar") + axes("", "l"));
    const [two, four] = fills(ops, ACCENTS[0]!);
    expect(four!.w).toBeCloseTo(two!.w * 2);
    expect(four!.x).toBeCloseTo(two!.x);
    expect(two!.y).toBeGreaterThan(four!.y);
    expect(word(ops, "North").x).toBeLessThan(two!.x);
  });

  it("stacks series up to one hundred percent", () => {
    const body = series(0, "A", NAMES + numbers("val", [1, 3, 5])) + series(1, "B", NAMES + numbers("val", [3, 1, 5]));
    const { ops, words } = draw(bars(body, "col", "percentStacked") + axes());
    const lower = fills(ops, ACCENTS[0]!);
    const upper = fills(ops, ACCENTS[1]!);
    lower.forEach((bar, i) => {
      expect(upper[i]!.y + upper[i]!.h).toBeCloseTo(bar.y);
      expect(upper[i]!.h + bar.h).toBeCloseTo(lower[0]!.h + upper[0]!.h);
    });
    expect(upper[0]!.h).toBeCloseTo(lower[0]!.h * 3);
    expect(words).toContain("100%");
  });

  it("keeps the axis range and step that the file sets", () => {
    const scaling = '<c:scaling><c:max val="9"/><c:min val="3"/></c:scaling><c:majorUnit val="3"/>';
    const { words } = draw(bars(series(0, "A", NAMES + numbers("val", [4, 5, 6]))) + axes(scaling));
    expect(words.filter((text) => /^\d+$/.test(text))).toEqual(["3", "6", "9"]);
  });

  it("turns a pie into shares, with one legend entry per slice even without names", () => {
    const body = series(0, "A", numbers("val", [1, 1, 2]) + '<c:dLbls><c:showPercent val="1"/></c:dLbls>');
    const { ops, words } = draw(`<c:pieChart><c:varyColors val="1"/>${body}</c:pieChart>`, UNTITLED, '<c:legend><c:legendPos val="r"/></c:legend>');
    expect(words).toEqual(["1", "2", "3", "25%", "25%", "50%"]);
    const slices = ACCENTS.slice(0, 3).map((color) => fills(ops, color)[0]!);
    expect(slices[2]!.h).toBeCloseTo(slices[0]!.h * 2);
    expect(slices[2]!.x).toBeLessThan(slices[0]!.x);
    expect(slices[1]!.y).toBeGreaterThan(slices[0]!.y);
  });

  it("draws the rim of a turned 3D pie all the way along its front", () => {
    const body = series(0, "A", numbers("val", [1, 1, 1, 1]));
    const rim = (turn: number): number => {
      const { ops } = draw(`<c:pie3DChart><c:varyColors val="1"/>${body}<c:firstSliceAng val="${turn}"/></c:pie3DChart>`);
      return ops.filter((op) => op.op === "fill").length - 4;
    };
    expect([0, 90, 180, 270].map(rim)).toEqual([2, 2, 2, 2]);
  });

  it("formats labels with the number and date formats of the file", () => {
    const label = (value: number, format: string): string => {
      const { words } = draw(bars(series(0, "A", texts("cat", ["Only"]) + numbers("val", [value], format) + SHOW_VALUES)) + axes('<c:delete val="1"/>'));
      return words[words.length - 1]!;
    };
    expect(label(1234.5, "#,##0.00")).toBe("1,234.50");
    expect(label(0.256, "0.0%")).toBe("25.6%");
    expect(label(-1200, "#,##0;(#,##0)")).toBe("(1,200)");
    expect(label(2500000, "0.0,,&quot;M&quot;")).toBe("2.5M");
    expect(label(45292, "d-mmm-yy")).toBe("1-Jan-24");
    expect(label(1e300, "yyyy")).toMatch(/^\d{4}$/);
  });

  it("breaks a line at a missing value unless the file asks to join it", () => {
    const gap = '<c:val><c:numRef><c:numCache><c:ptCount val="3"/><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="2"><c:v>3</c:v></c:pt></c:numCache></c:numRef></c:val>';
    const line = `<c:lineChart><c:grouping val="standard"/>${series(0, "A", NAMES + gap)}${IDS}</c:lineChart>${axes()}`;
    const drawn = (blanks: string): string[] => {
      const { ops } = draw(line, UNTITLED, `<c:dispBlanksAs val="${blanks}"/>`);
      const found = ops.find((op) => op.op === "stroke" && op.style.width === 2.25);
      return found?.op === "stroke" ? found.path.map(([command]) => command) : [];
    };
    expect(drawn("gap")).toEqual(["M", "M"]);
    expect(drawn("span")).toEqual(["M", "L"]);
    expect(drawn("zero")).toEqual(["M", "L", "L"]);
  });

  it("names a chart after its only series, or with the PowerPoint default", () => {
    const one = series(0, "Sales", NAMES + numbers("val", [1, 2, 3]));
    const two = one + series(1, "Costs", NAMES + numbers("val", [1, 2, 3]));
    expect(draw(bars(one) + axes(), "").words).toContain("Sales");
    expect(draw(bars(two) + axes(), "<c:title/>").words.join(" ")).toContain("Chart Title");
    expect(draw(bars(two) + axes(), "").words).not.toContain("Chart Title");
  });

  it("warns about chart types it cannot draw", () => {
    const { warnings } = draw(`<c:surfaceChart>${series(0, "A", NAMES + numbers("val", [1, 2, 3]))}${IDS}</c:surfaceChart>${axes()}`);
    expect(warnings).toEqual(["Skipped a chart type that is not supported."]);
  });

  it("survives empty and damaged charts", () => {
    const wild = '<c:val><c:numRef><c:numCache><c:ptCount val="4000000000"/><c:pt idx="4000000000"><c:v>1</c:v></c:pt><c:pt idx="-1"><c:v>x</c:v></c:pt></c:numCache></c:numRef></c:val>';
    const types = ["bar", "line", "area", "pie", "doughnut", "scatter", "bubble", "radar", "stock", "ofPie"];
    for (const type of types) {
      for (const body of ["", "<c:ser/>", series(0, "", wild), series(0, "A", numbers("val", [0, 0]))]) {
        for (const scales of ["", axes()]) {
          const { ops } = draw(`<c:${type}Chart>${body}${IDS}</c:${type}Chart>${scales}`, "", "<c:legend/>");
          expect(JSON.stringify(ops)).not.toContain("null");
        }
      }
    }
    expect(draw("", "").warnings).toHaveLength(1);
  });

  it("draws the same operations on every run", () => {
    const chart = bars(series(0, "A", NAMES + numbers("val", [3, 1, 2]) + SHOW_VALUES)) + axes();
    expect(draw(chart).ops).toEqual(draw(chart).ops);
  });
});
