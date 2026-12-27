import { EMU_PER_PT } from "./paint";
import { shadeColor, tintColor } from "./theme";
import type { DrawChart, DrawScope, Paint, Part, Path, PathCommand, Rect, Rgba, StrokeStyle, XmlNode } from "./types";
import { all, child, flag, num, path } from "./xml";

type Node = XmlNode | undefined;
type Point = { x: number; y: number };
type Values = (number | null)[];
type Line = { paint: Paint; style: StrokeStyle };
type Look = { family: string; size: number; bold: boolean; italic: boolean; color: Rgba; angle: number | null };
type Data = { text: string[]; values: Values; format: string };
type Mark = { at: number; lines: string[] };
type Entry = { name: string; color: Rgba; shape: Node; line: boolean; node?: XmlNode; symbol: string };

interface Series {
  node: XmlNode; index: number; name: string; shape: Node; color: Rgba; symbol: string; points: Map<number, XmlNode>;
  cats: Data; data: Data; sizes: Values; tops: Values; bases: number[]; shares: number[];
}
interface Group {
  node: XmlNode; kind: string; series: Series[]; count: number; axes: Axis[];
  horizontal: boolean; stacked: boolean; percent: boolean; vary: boolean; filled: boolean;
}
interface Axis {
  node: XmlNode; isValue: boolean; cross?: Axis; look: Look; title: string[]; titleLook: Look; names: string[]; format: string;
  vertical: boolean; hidden: boolean; labelled: boolean; reversed: boolean; between: boolean; angle: number;
  min: number; max: number; log: number; ticks: number[]; minor: number[]; marks: Mark[]; from: number; span: number;
}
interface Chart {
  scope: DrawScope; part: Part; box: Rect; look: Look; style: number; border: Rgba | null; total: number;
  blanks: string | undefined; d1904: boolean; later: (() => void)[];
}
const [TAU, DEG] = [Math.PI * 2, Math.PI / 180];
const [PITCH, TICK, GAP] = [1.2, 4.25, 2.85];
const [BLACK, WHITE, GRAY] = [0, 1, 0.525].map((v): Rgba => ({ r: v, g: v, b: v, a: 1 })) as [Rgba, Rgba, Rgba];
const SYMBOLS = ["diamond", "square", "triangle", "x", "star", "circle", "plus", "dot", "dash"];
const OUTLINES: Record<string, number[][]> = {
  diamond: [[0, -1, 1, 0, 0, 1, -1, 0]],
  square: [[-1, -1, 1, -1, 1, 1, -1, 1]],
  triangle: [[0, -1, 1, 1, -1, 1]],
  dash: [[-1, -0.3, 1, -0.3, 1, 0.3, -1, 0.3]],
  dot: [[0, -0.3, 1, -0.3, 1, 0.3, 0, 0.3]],
  x: [[-1, -1, 1, 1], [1, -1, -1, 1]],
  plus: [[-1, 0, 1, 0], [0, -1, 0, 1]],
  star: [[-1, -1, 1, 1], [1, -1, -1, 1], [-1, 0, 1, 0], [0, -1, 0, 1]],
};
const MONTHS = "January February March April May June July August September October November December".split(" ");
const OPPOSITE: Record<string, string> = { t: "b", b: "t", l: "r", r: "l" };
const { abs, ceil, cos, floor, max, min, sin } = Math;
const clamp = (v: number, low: number, high: number): number => max(low, min(high, v));
const isRound = (kind: string): boolean => /pie|doughnut/i.test(kind);
const rect = (x: number, y: number, w: number, h: number): Rect => ({ x, y, w, h });
const inset = ({ x, y, w, h }: Rect, by: number): Rect => rect(x + by, y + by, w - by * 2, h - by * 2);
const segment = (x1: number, y1: number, x2: number, y2: number): PathCommand[] => [["M", x1, y1], ["L", x2, y2]];
const value = (node: Node, name: string): string | undefined => child(node, name)?.attrs.val;
const shapeOf = (node: Node): Node => child(node, "spPr");
const amount = (node: Node, name: string): number | null => {
  const v = num(child(node, name), "val", NaN);
  return Number.isNaN(v) ? null : v;
};
const on = (node: Node, name: string, fallback = false): boolean => flag(child(node, name), "val", fallback || Boolean(child(node, name)));
const schemeColor = ({ scope }: Chart, val: string, fallback = GRAY): Rgba =>
  scope.theme.color({ name: "schemeClr", attrs: { val }, children: [], text: "" }) ?? fallback;

const palette = (c: Chart, i: number, count: number): Rgba => {
  const family = (c.style - 1) % 8;
  const [accent, step, steps] = family > 1 ? [family - 1, i, count] : [(i % 6) + 1, floor(i / 6), ceil(count / 6)];
  const change = floor(-70 + (140 * (step + 1)) / (steps + 1)) / 100;
  return (change < 0 ? shadeColor : tintColor)(schemeColor(c, `accent${accent}`), 1 - abs(change));
};
const colorOf = (paint: Paint): Rgba => (paint.kind === "solid" ? paint.color : paint.stops[0]!.color);
const fillOf = (c: Chart, shape: Node, box: Rect, color: Rgba | null): Paint | null =>
  child(shape, "noFill") ? null : (shape && c.scope.paint(shape, box)) ?? (color && { kind: "solid", color });
const lineOf = (c: Chart, shape: Node, color: Rgba | null, width = 0.75): Line | null => {
  const node = child(shape, "ln");
  if (child(node, "noFill")) return null;
  const line = node && c.scope.line(node, c.box, color ?? undefined);
  if (line || !color) return line ?? null;
  return { paint: { kind: "solid", color }, style: { width: num(node, "w", width * EMU_PER_PT) / EMU_PER_PT, cap: "butt", join: "miter", dash: [] } };
};
const stroke = (c: Chart, shape: Node, outline: Path, color: Rgba | null, width?: number): void => {
  const line = outline.length ? lineOf(c, shape, color, width) : null;
  if (line) c.scope.page.stroke(outline, line.paint, line.style);
};
const drawShape = (c: Chart, shape: Node, outline: Path, box: Rect, fill: Rgba | null = null, edge: Rgba | null = null): void => {
  const paint = outline.length ? fillOf(c, shape, box, fill) : null;
  if (paint) c.scope.page.fill(outline, paint);
  stroke(c, shape, outline, edge);
};
const drawSeriesLine = (c: Chart, shape: Node, outline: Path, color: Rgba): void => {
  const themed = c.scope.line(c.scope.theme.format.lines[0], c.box, color);
  stroke(c, shape, outline, themed ? colorOf(themed.paint) : color, 2.25);
};

const lookOf = ({ scope, box }: Chart, node: Node, base: Look): Look => {
  const angle = num(child(node, "bodyPr"), "rot", 1e9) / 60000;
  const look = { ...base, angle: abs(angle) <= 90 ? angle : base.angle };
  const p = child(node, "p");
  for (const run of [path(p, "pPr", "defRPr"), path(p, "r", "rPr")]) {
    if (!run) continue;
    look.size = num(run, "sz", look.size * 100) / 100;
    [look.bold, look.italic] = [flag(run, "b", look.bold), flag(run, "i", look.italic)];
    const paint = scope.paint(run, box);
    if (paint) look.color = colorOf(paint);
    const typeface = child(run, "latin")?.attrs.typeface;
    if (typeface) look.family = scope.theme.fontFamily(typeface);
  }
  return look;
};

const runText = ({ scope }: Chart, text: string, { family, size, bold, italic, color }: Look, at?: Point): number => {
  const { page, pdf, host } = scope;
  const face = scope.fonts.face(family, bold, italic);
  const has = (letter: string): boolean => !host.rasterText || face.has(letter.codePointAt(0)!);
  const letters = [...text];
  let width = 0;
  for (let i = 0; i < letters.length; ) {
    const known = has(letters[i]!);
    let part = "";
    while (i < letters.length && has(letters[i]!) === known) part += letters[i++]!;
    const picture = !known && at && host.rasterText?.(part, family, size, bold, italic, color);
    if (known) {
      if (at) page.text(face, size, at.x + width, at.y, part, color);
      for (const letter of part) width += face.advance(letter.codePointAt(0)!) * size;
    } else if (picture) {
      const { rgba, width: w, height: h, scale, ascent } = picture;
      page.image(pdf.addPixels(rgba, w, h), { x: at.x + width, y: at.y - ascent, w: w / scale, h: h / scale });
      width += picture.advance;
    } else width += host.textAdvance?.(part, family, size, bold, italic) ?? part.length * size * 0.6;
  }
  return width;
};
const widthOf = (c: Chart, lines: readonly string[], look: Look): number => max(0, ...lines.map((line) => runText(c, line, look)));
const heightOf = (lines: readonly unknown[], { size }: Look): number => size * (1 + PITCH * (lines.length - 1));
const write = (c: Chart, lines: readonly string[], x: number, y: number, look: Look, alignX: number, alignY: number, angle = 0): void => {
  const { page } = c.scope;
  const top = look.size * 0.8 - heightOf(lines, look) * alignY;
  if (angle) {
    page.save();
    page.transform([cos(angle * DEG), sin(angle * DEG), -sin(angle * DEG), cos(angle * DEG), x, y]);
    x = y = 0;
  }
  lines.forEach((line, i) => {
    const left = alignX && runText(c, line, look) * alignX;
    runText(c, line, look, { x: x - left, y: y + top + i * PITCH * look.size });
  });
  if (angle) page.restore();
};
const wrap = (c: Chart, text: string, look: Look, width: number): string[] =>
  text.split("\n").flatMap((paragraph) => {
    const lines = [""];
    for (const word of paragraph.split(/\s+/)) {
      const line = lines[lines.length - 1]!;
      if (line && runText(c, `${line} ${word}`, look) > width) lines.push(word);
      else lines[lines.length - 1] = line ? `${line} ${word}` : word;
    }
    return lines;
  });

const formatDate = (serial: number, code: string, d1904: boolean): string => {
  const days = clamp(floor(serial), 0, 2e6) + (d1904 ? 1462 : serial < 60 ? 1 : 0);
  const date = new Date(Date.UTC(1899, 11, 30) + days * 86400000);
  const [year = "", month, day = ""] = date.toISOString().split(/[-T]/);
  const name = MONTHS[Number(month) - 1]!;
  const parts: Record<string, string> = { yyyy: year, yy: year.slice(-2), mmmm: name, mmm: name.slice(0, 3), m: `${Number(month)}`, d: `${Number(day)}` };
  return code.replace(/yyyy|yy|m+|dd?/gi, (token) => parts[token.toLowerCase()] ?? parts[token[0]!.toLowerCase()]!.padStart(2, "0"));
};
const formatNumber = (v: number, code: string, d1904: boolean): string => {
  const sections = code.split(/;(?=(?:[^"]*"[^"]*")*[^"]*$)/);
  const negative = v < 0 && sections[1] !== undefined;
  const text = ((negative ? sections[1] : v === 0 ? sections[2] : undefined) ?? sections[0]!)
    .replace(/\[\$([^\]-]*)[^\]]*\]|\[[^\]]*\]/g, "$1")
    .replace(/[_*]./g, "")
    .replace(/\\(.)|"([^"]*)"/g, "$1$2")
    .trim();
  if (/general|^@$/i.test(text)) return abs(v) >= 1e11 ? v.toExponential(2).replace("e", "E") : String(Number(v.toPrecision(12)));
  const pattern = /[#0?][#0?,]*(?:\.([0#?]*),*)?(E[+-]0+)?/i.exec(text);
  if (!pattern) return /[ymd]/i.test(text) ? formatDate(v, text, d1904) : text;
  const places = (pattern[1] ?? "").slice(0, 30);
  if (pattern[2]) return v.toExponential(places.length).replace(/e([+-])(\d)$/, "E$10$2");
  const whole = pattern[0].split(".")[0]!;
  const scale = (text.includes("%") ? 100 : 1) / 1000 ** /,*$/.exec(pattern[0])![0].length;
  let digits = abs(v * scale).toFixed(places.length);
  for (let i = places.length; places[i - 1] === "#" && digits.endsWith("0"); i--) digits = digits.slice(0, -1);
  let [integer = "", fraction] = digits.split(".");
  integer = integer.padStart(whole.split("0").length - 1, "0");
  if (/,[#0?]/.test(whole)) integer = integer.replace(/\B(?=(\d{3})+$)/g, ",");
  const shown = text.replace(pattern[0], () => (fraction ? `${integer}.${fraction}` : integer));
  return v < 0 && !negative && Number(digits) ? `-${shown}` : shown;
};
const rectPath = ({ x, y, w, h }: Rect): PathCommand[] => [["M", x, y], ["L", x + w, y], ["L", x + w, y + h], ["L", x, y + h], ["Z"]];
const lineTo = ({ x, y }: Point, i: number): PathCommand => [i ? "L" : "M", x, y];
const linePath = (points: readonly Point[], smooth = false): PathCommand[] =>
  points.map((p, i): PathCommand => {
    if (!i || !smooth || points.length < 3) return lineTo(p, i);
    const last = points[i - 1]!;
    const before = points[i - 2] ?? last;
    const after = points[i + 1] ?? p;
    return ["C", last.x + (p.x - before.x) / 6, last.y + (p.y - before.y) / 6, p.x - (after.x - last.x) / 6, p.y - (after.y - last.y) / 6, p.x, p.y];
  });
const arcPath = (x: number, y: number, rx: number, ry: number, from: number, to: number, start: "M" | "L" = "M"): PathCommand[] => {
  const pieces = max(1, ceil((abs(to - from) * 4) / TAU - 1e-6));
  const step = (to - from) / pieces;
  const pull = (4 / 3) * Math.tan(step / 4);
  const spot = (angle: number, lean = 0): [number, number] => [x + rx * (cos(angle) - lean * sin(angle)), y + ry * (sin(angle) + lean * cos(angle))];
  const ends = Array.from({ length: pieces }, (_, i) => from + (i + 1) * step);
  return [[start, ...spot(from)], ...ends.map((end): PathCommand => ["C", ...spot(end - step, pull), ...spot(end, -pull), ...spot(end)])];
};
const circlePath = (x: number, y: number, r: number): PathCommand[] => [...arcPath(x, y, r, r, 0, TAU), ["Z"]];
const drawSymbol = (c: Chart, shape: Node, symbol: string, x: number, y: number, r: number, color: Rgba): void => {
  const outline = (OUTLINES[symbol] ?? []).flatMap((line) => line.flatMap((dx, i) => (i % 2 ? [] : { x: x + dx * r, y: y + line[i + 1]! * r })).map(lineTo));
  if (/^(x|plus|star)$/.test(symbol)) stroke(c, shape, outline, color);
  else drawShape(c, shape, outline.length ? [...outline, ["Z"]] : circlePath(x, y, r), c.box, color, color);
};
const drawFrame = (c: Chart, shape: Node, box: Rect, fill?: Rgba, edge?: Rgba | null): void => {
  const { page, pack, pdf } = c.scope;
  const node = child(shape, "blipFill");
  const target = node && c.part.target(child(node, "blip")?.attrs["r:embed"] ?? "");
  const bytes = target && pack.bytes(target);
  const image = bytes ? pdf.addImage(bytes) : null;
  if (image) page.image(image, box, num(path(node, "blip", "alphaModFix"), "amt", 100000) / 100000);
  drawShape(c, shape, rectPath(box), box, image ? null : fill, edge);
};

const readData = (node: Node, d1904 = false): Data => {
  const source = node?.children.find((entry) => entry.name.endsWith("Ref")) ?? node;
  const cache = source?.children.find((entry) => /(Cache|Lit)$/.test(entry.name));
  const format = child(cache, "formatCode")?.text || "General";
  const levels = all(cache, "lvl");
  const text: string[] = [];
  const values: Values = [];
  for (const point of levels.length ? levels.flatMap((level) => all(level, "pt")) : all(cache, "pt")) {
    const i = num(point, "idx");
    if (i < 0 || i > 5000) continue;
    const raw = child(point, "v")?.text.trim() ?? "";
    const v = raw && cache!.name.startsWith("num") && Number.isFinite(Number(raw)) ? Number(raw) : null;
    const shown = v === null ? raw : formatNumber(v, point.attrs.formatCode ?? format, d1904);
    text[i] = text[i] === undefined ? shown : `${text[i]}\n${shown}`;
    values[i] = v;
  }
  const length = max(text.length, min(1000, amount(cache, "ptCount") ?? 0));
  return { text: Array.from({ length }, (_, i) => text[i] ?? ""), values: Array.from({ length }, (_, i) => values[i] ?? null), format };
};
const readText = (node: Node): string => {
  const letters = (p: XmlNode): string => p.children.map((run) => (run.name === "br" ? "\n" : child(run, "t")?.text ?? "")).join("");
  return all(child(node, "rich"), "p").map(letters).join("\n") || readData(node).text.join(" ") || (child(node, "v")?.text ?? "");
};
const byIndex = (nodes: readonly XmlNode[]): Map<number, XmlNode> => new Map(nodes.map((node) => [amount(node, "idx") ?? -1, node]));
const symbolOf = (marker: Node, index: number, automatic: boolean): string => {
  const symbol = value(marker, "symbol") ?? (automatic ? "auto" : "none");
  return { none: "", auto: SYMBOLS[index % 9]! }[symbol] ?? symbol;
};
const readSeries = (c: Chart, node: XmlNode, i: number, automatic: boolean): Series => {
  const index = amount(node, "idx") ?? i;
  const shape = shapeOf(node);
  const paint = fillOf(c, shape, c.box, null) ?? lineOf(c, shape, null)?.paint;
  return {
    node, index, shape, tops: [], bases: [], shares: [],
    name: readText(child(node, "tx")) || `Series ${index + 1}`,
    cats: readData(child(node, "cat") ?? child(node, "xVal"), c.d1904),
    data: readData(child(node, "val") ?? child(node, "yVal"), c.d1904),
    sizes: readData(child(node, "bubbleSize")).values,
    color: paint ? colorOf(paint) : palette(c, index, c.total),
    symbol: symbolOf(child(node, "marker"), index, automatic),
    points: byIndex(all(node, "dPt")),
  };
};
const readGroup = (c: Chart, node: XmlNode): Group => {
  const kind = node.name.replace(/(3D)?Chart$/, "");
  const grouping = value(node, "grouping") ?? "";
  const radar = value(node, "radarStyle");
  const automatic = kind === "scatter" || radar === "marker" || (kind === "line" && on(node, "marker"));
  const series = all(node, "ser")
    .sort((a, b) => (amount(a, "order") ?? 0) - (amount(b, "order") ?? 0))
    .map((ser, i) => readSeries(c, ser, i, automatic));
  const count = max(0, ...series.map((s) => max(s.cats.text.length, s.data.values.length)));
  const percent = grouping === "percentStacked";
  const stacked = percent || grouping === "stacked";
  const total = (values: Values): number => values.reduce<number>((sum, v) => sum + abs(v ?? 0), 0) || 1;
  const sums = Array.from({ length: count }, (_, i) => total(series.map((s) => s.data.values[i] ?? 0)));
  const piles = [sums.map(() => 0), sums.map(() => 0)] as const;
  for (const s of series) {
    const whole = isRound(kind) && total(s.data.values);
    s.tops = sums.map((sum, i) => {
      const v = s.data.values[i] ?? (c.blanks === "zero" || kind === "area" ? 0 : null);
      s.shares[i] = abs(v ?? 0) / (whole || sum);
      if (v === null || !stacked) return v;
      const pile = piles[v < 0 && kind === "bar" ? 1 : 0];
      s.bases[i] = pile[i]!;
      return (pile[i]! += percent ? v / sum : v);
    });
  }
  const vary = isRound(kind) ? on(node, "varyColors", true) : kind === "bar" && series.length === 1 && on(node, "varyColors");
  return { node, kind, filled: kind === "area" || radar === "filled", horizontal: value(node, "barDir") === "bar", stacked, percent, vary, series, count, axes: [] };
};
const at = ({ log, min: low, max: high, reversed, from, span }: Axis, v: number): number => {
  const part = log > 1 ? Math.log(max(v, low) / low) / Math.log(high / low) : (v - low) / (high - low);
  return from + span * (reversed ? 1 - part : part);
};
const crossing = ({ node, cross }: Axis): number => {
  if (!cross) return 0;
  const crosses = value(node, "crosses");
  const exact = amount(node, "crossesAt");
  if (crosses === "max") return cross.max;
  if (exact !== null) return clamp(cross.isValue ? exact : exact - (cross.between ? 1.5 : 1), cross.min, cross.max);
  return cross.isValue && crosses !== "min" ? clamp(0, cross.min, cross.max) : cross.min;
};
const isFar = ({ node, cross }: Axis): boolean => {
  const place = value(node, "tickLblPos");
  return place === "high" || (place !== "low" && (value(node, "crosses") === "max") !== cross?.reversed);
};
const steps = (low: number, high: number, step: number): number[] =>
  Array.from({ length: clamp(floor((high - low) / step + 1e-6), 0, 500) + 1 }, (_, i) => Number((low + i * step).toPrecision(12)));
const niceStep = (raw: number): number => {
  const power = 10 ** floor(Math.log10(raw) + 1e-9);
  return ([1, 2, 5].find((n) => n * power >= raw * (1 - 1e-9)) ?? 10) * power;
};
const reach = (end: number, other: number): number => {
  if (end > 0) return end + (end - (other > (end * 5) / 6 ? other : min(other, 0))) * 0.05;
  return end - other > -other / 6 ? 0 : end + (end - other) / 2;
};
const planValues = (c: Chart, axis: Axis, groups: readonly Group[]): void => {
  const { node, look, format, vertical } = axis;
  const own = groups.filter((g) => g.axes.includes(axis));
  const found = own.flatMap((g) =>
    g.series.flatMap(({ tops, bases, cats }) => (g.axes[1] === axis ? [...tops, ...bases] : cats.values.some((v) => v !== null) ? cats.values : [1, tops.length])),
  );
  const [low, high] = found.reduce<[number, number]>(([a, b], v) => [min(a, v ?? a), max(b, v ?? b)], [Infinity, -Infinity]);
  const scaling = child(node, "scaling");
  const [fixedLow, fixedHigh] = [amount(scaling, "min"), amount(scaling, "max")];
  axis.log = amount(scaling, "logBase") ?? 0;
  if (axis.log > 1) {
    const power = (v: number): number => Math.log(v) / Math.log(axis.log);
    const first = floor(power(fixedLow || (low > 0 ? low : 1)) + 1e-9);
    axis.ticks = steps(first, max(first + 1, ceil(power(fixedHigh || max(high, 1e-9)) - 1e-9)), 1).map((n) => axis.log ** n);
    axis.min = axis.ticks[0]!;
    axis.max = axis.ticks[axis.ticks.length - 1]!;
  } else {
    const percent = own.some((g) => g.percent);
    const from = fixedLow ?? (percent ? (low < 0 ? -1 : 0) : low <= high ? -reach(-low, -high) : 0);
    const to = max(fixedHigh ?? (percent || low > high ? 1 : reach(high, low)), from + 1e-9);
    const most = clamp(floor(abs(axis.span) / (look.size * 1.3)), 2, 10);
    const fixed = max(0, amount(node, "majorUnit") ?? 0);
    let step = fixed || niceStep(low === high && !low ? 0.2 : (to - from) / most);
    for (let tries = 0; tries < 6; tries++) {
      axis.min = fixedLow ?? floor(from / step + 1e-9) * step;
      axis.max = max(fixedHigh ?? ceil(to / step - 1e-9) * step, axis.min + step * 1e-3);
      axis.ticks = steps(axis.min, axis.max, step);
      const widest = widthOf(c, axis.ticks.map((v) => formatNumber(v, format, c.d1904)), look);
      if (fixed || (vertical ? axis.ticks.length <= most + 1 : axis.ticks.length * (widest + look.size * 0.35) <= abs(axis.span))) break;
      step = niceStep(step * 1.5);
    }
    axis.minor = steps(axis.min, axis.max, amount(node, "minorUnit") || step / 5);
  }
  axis.marks = axis.ticks.map((v) => ({ at: v, lines: [formatNumber(v, format, c.d1904)] }));
};
const planNames = (c: Chart, axis: Axis): void => {
  const { names, look, node, between, span, vertical } = axis;
  const count = names.length;
  axis.min = between ? -0.5 : 0;
  axis.max = max(between ? count - 0.5 : count - 1, axis.min + 1e-6);
  axis.ticks = steps(axis.min, axis.max, amount(node, "tickMarkSkip") || ceil((count * 3) / abs(span)));
  const slot = abs(span) / max(1, axis.max - axis.min);
  let every = max(1, amount(node, "tickLblSkip") ?? ceil(look.size / slot));
  let lines = names.map((name) => name.split("\n"));
  if (!vertical && look.angle === null) {
    const room = slot * every * 0.95;
    const width = widthOf(c, lines.flat(), look);
    const wrapped = width > room ? names.map((name) => wrap(c, name, look, room)) : lines;
    if (width <= room || (widthOf(c, wrapped.flat(), look) <= room && wrapped.every((entry) => entry.length < 5))) lines = wrapped;
    else if (child(node, "baseTimeUnit") || count > 24) every = max(every, ceil((width * 1.15) / slot));
    else axis.angle = -45;
  }
  axis.marks = lines.flatMap((entry, i) => (i % every ? [] : [{ at: i, lines: entry }]));
};
const planAxes = (c: Chart, axes: readonly Axis[], groups: readonly Group[], plot: Rect): void => {
  for (const axis of axes) {
    [axis.from, axis.span] = axis.vertical ? [plot.y + plot.h, -plot.h] : [plot.x, plot.w];
    axis.angle = axis.look.angle ?? 0;
    if (axis.isValue) planValues(c, axis, groups);
    else planNames(c, axis);
  }
};
const readAxis = (c: Chart, node: XmlNode): Axis => {
  const title = child(node, "title");
  const hidden = on(node, "delete");
  return {
    node, hidden, names: [], min: 0, max: 1, log: 0, ticks: [], minor: [], marks: [], angle: 0, from: 0, span: 1, between: true,
    isValue: node.name === "valAx",
    vertical: /[lr]/.test(value(node, "axPos") ?? ""),
    labelled: !hidden && value(node, "tickLblPos") !== "none",
    reversed: value(child(node, "scaling"), "orientation") === "maxMin",
    look: lookOf(c, child(node, "txPr"), c.look),
    title: title && !hidden ? (readText(child(title, "tx")) || "Axis Title").split("\n") : [],
    titleLook: lookOf(c, path(title, "tx", "rich") ?? child(title, "txPr"), { ...c.look, bold: true }),
    format: child(node, "numFmt")?.attrs.formatCode ?? "General",
  };
};
const linkAxes = (c: Chart, plotArea: XmlNode, groups: readonly Group[]): Axis[] => {
  const axes = plotArea.children.filter((node) => /^(cat|val|date)Ax$/.test(node.name)).map((node) => readAxis(c, node));
  for (const g of groups) {
    let [first, second] = all(g.node, "axId").flatMap((id) => axes.find((axis) => value(axis.node, "axId") === id.attrs.val) ?? []);
    if (!first || !second) continue;
    if (second.isValue && first.isValue ? first.vertical && !second.vertical : first.isValue) [first, second] = [second, first];
    g.axes = [first, second];
    [first.vertical, second.vertical] = [g.horizontal, !g.horizontal];
    first.cross ??= second;
    second.cross ??= first;
    if (second.format === "General") second.format = g.percent ? "0%" : g.series[0]?.data.format ?? "General";
    if (first.isValue) continue;
    if (g.kind !== "bar" && value(second.node, "crossBetween") === "midCat") first.between = false;
    const cats = g.series.find((s) => s.cats.text.length)?.cats;
    const linked = flag(child(first.node, "numFmt"), "sourceLinked", true);
    for (let i = first.names.length; i < g.count; i++) {
      const v = cats?.values[i] ?? null;
      first.names.push(!linked && v !== null ? formatNumber(v, first.format, c.d1904) : cats ? cats.text[i] ?? "" : String(i + 1));
    }
  }
  return axes.filter((axis) => axis.cross);
};
const tickSize = ({ node }: Axis): number => (/^(in|none)$/.test(value(node, "majorTickMark") ?? "") ? 0 : TICK);
const insetPlot = (c: Chart, axes: readonly Axis[], outer: Rect): Rect => {
  const pad = { l: 0, r: 0, t: 0, b: 0 };
  const grow = (side: keyof typeof pad, size: number): number => (pad[side] = max(pad[side], size));
  for (const axis of axes) {
    const { look, marks, title, titleLook, vertical, isValue } = axis;
    let size = title.length && title.length * titleLook.size * PITCH + 4;
    if (axis.labelled && marks.length) {
      const width = widthOf(c, marks.flatMap((mark) => mark.lines), look);
      const height = max(...marks.map((mark) => heightOf(mark.lines, look)));
      const turn = abs(axis.angle) * DEG;
      size += tickSize(axis) + GAP + (vertical ? width : width * sin(turn) + height * cos(turn));
      if (isValue) {
        grow(vertical ? "t" : "r", vertical ? look.size / 2 : runText(c, marks[marks.length - 1]!.lines[0]!, look) / 2);
        grow(vertical ? "b" : "l", look.size / 2);
      }
    }
    grow(vertical ? (isFar(axis) ? "r" : "l") : isFar(axis) ? "t" : "b", size);
  }
  return rect(outer.x + pad.l, outer.y + pad.t, max(20, outer.w - pad.l - pad.r), max(20, outer.h - pad.t - pad.b));
};
const across = (plot: Rect, axis: Axis, places: readonly number[], from?: number, to?: number): PathCommand[] =>
  places.flatMap((v) => {
    const p = at(axis, v);
    return axis.vertical ? segment(from ?? plot.x, p, to ?? plot.x + plot.w, p) : segment(p, from ?? plot.y, p, to ?? plot.y + plot.h);
  });
const drawGrid = (c: Chart, { node }: Axis, name: string, outline: Path): void => {
  const lines = child(node, name);
  if (lines) stroke(c, shapeOf(lines), outline, GRAY);
};
const drawAxis = (c: Chart, axis: Axis, plot: Rect, outer: Rect): void => {
  if (axis.hidden) return;
  const { node, look, vertical, angle, title, titleLook } = axis;
  const far = isFar(axis);
  const sign = far === vertical ? 1 : -1;
  const place = value(node, "tickLblPos");
  const line = at(axis.cross!, crossing(axis));
  const outline = across(plot, axis.cross!, [crossing(axis)]);
  const mark = value(node, "majorTickMark") ?? "out";
  if (mark !== "none") outline.push(...across(plot, axis, axis.ticks, line - (mark === "out" ? 0 : sign * TICK), line + (mark === "in" ? 0 : sign * TICK)));
  stroke(c, shapeOf(node), outline, GRAY);
  if (axis.labelled) {
    const [near, away] = vertical ? [plot.x, plot.x + plot.w] : [plot.y + plot.h, plot.y];
    const edge = (place === "low" ? near : place === "high" ? away : line) + sign * (tickSize(axis) + GAP);
    for (const { at: v, lines } of axis.marks) {
      const p = at(axis, v);
      if (vertical) write(c, lines, edge, p, look, far ? 0 : 1, 0.5);
      else if (angle) write(c, lines, p, edge + sign * look.size * 0.4, look, angle < 0 !== far ? 1 : 0, 0.5, angle);
      else write(c, lines, p, edge, look, 0.5, far ? 1 : 0);
    }
  }
  if (!title.length) return;
  const half = heightOf(title, titleLook) / 2 + 1;
  if (vertical) write(c, title, far ? outer.x + outer.w - half : outer.x + half, plot.y + plot.h / 2, titleLook, 0.5, 0.5, titleLook.angle ?? -90);
  else write(c, title, plot.x + plot.w / 2, far ? outer.y + half : outer.y + outer.h - half, titleLook, 0.5, 0.5, titleLook.angle ?? 0);
};
const drawLabel = (c: Chart, g: Group, s: Series, i: number, usual: string, gap: number, spot: (place: string) => Point & { side: string }): void => {
  c.later.push(() => {
    const labels = child(s.node, "dLbls");
    const single = byIndex(all(labels, "dLbl")).get(i);
    const nodes = [single, labels, child(g.node, "dLbls")];
    const find = (name: string): Node => nodes.reduce<Node>((found, node) => found ?? child(node, name), undefined);
    const shows = (name: string): boolean => flag(find(name), "val", Boolean(find(name)));
    if (!nodes.some(Boolean) || shows("delete")) return;
    const code = find("numFmt");
    const format = code && !flag(code, "sourceLinked") ? code.attrs.formatCode : undefined;
    const v = s.data.values[i] ?? null;
    const parts = [
      shows("showSerName") && s.name,
      shows("showCatName") && s.cats.text[i],
      shows("showVal") && v !== null && formatNumber(v, format ?? s.data.format, c.d1904),
      shows("showPercent") && formatNumber(s.shares[i]!, format?.includes("%") ? format : "0%", c.d1904),
    ].filter(Boolean);
    const text = readText(child(single, "tx")) || parts.join(find("separator")?.text ?? ", ");
    if (!text) return;
    const { x, y, side } = spot(find("dLblPos")?.attrs.val ?? usual);
    const look = lookOf(c, find("txPr"), c.look);
    const lines = text.split("\n");
    const [w, h] = [widthOf(c, lines, look), heightOf(lines, look)];
    const left = x + (side === "r" ? gap : side === "l" ? -gap - w : -w / 2);
    const top = y + (side === "b" ? gap : side === "t" ? -gap - h : -h / 2);
    drawFrame(c, find("spPr"), inset(rect(left, top, w, h), -2));
    write(c, lines, left + w / 2, top, look, 0.5, 0);
  });
};

const drawBars = (c: Chart, g: Group): void => {
  const [names, values] = g.axes as [Axis, Axis];
  const { node, horizontal, stacked, series } = g;
  const step = stacked ? 0 : 1 - clamp(amount(node, "overlap") ?? 0, -100, 100) / 100;
  const size = 1 + (series.length - 1) * step;
  const thick = abs(names.span) / (names.max - names.min) / (size + (amount(node, "gapWidth") ?? 150) / 100);
  const direction = Math.sign(at(names, 1) - at(names, 0));
  series.forEach((s, order) => {
    const usual = palette(c, s.index, c.total);
    s.tops.forEach((top, i) => {
      if (top === null) return;
      const base = at(values, clamp(stacked ? s.bases[i]! : crossing(names), values.min, values.max));
      const end = at(values, clamp(top, values.min, values.max));
      const middle = at(names, i) + direction * thick * (0.5 - size / 2 + order * step);
      const [low, long] = [min(base, end), abs(end - base)];
      const box = horizontal ? rect(low, middle - thick / 2, long, thick) : rect(middle - thick / 2, low, thick, long);
      if (long > 0.01) drawFrame(c, shapeOf(s.points.get(i)) ?? s.shape, box, g.vary ? palette(c, i, g.count) : usual, c.border);
      const positive = top >= (s.bases[i] ?? 0) !== values.reversed;
      const outward = horizontal ? (positive ? "r" : "l") : positive ? "t" : "b";
      drawLabel(c, g, s, i, stacked ? "ctr" : "outEnd", 3, (place) => {
        const along = place === "ctr" ? (base + end) / 2 : place === "inBase" ? base : end;
        const side = place === "ctr" ? place : place === "inEnd" ? OPPOSITE[outward]! : outward;
        return horizontal ? { x: along, y: middle, side } : { x: middle, y: along, side };
      });
    });
  });
};

const drawTraces = (c: Chart, g: Group, plot: Rect, locate: (s: Series, i: number) => Point, base?: number): void => {
  const { page } = c.scope;
  const { kind, node, filled } = g;
  const seen = inset(plot, -4);
  const bubble = kind === "bubble";
  const lined = !filled && !bubble && kind !== "stock" && !/^(none|marker)$/.test(value(node, "scatterStyle") ?? "");
  const biggest = max(1e-9, ...g.series.flatMap((s) => s.sizes.map((size) => size ?? 0)));
  const scale = (min(plot.w, plot.h) * (amount(node, "bubbleScale") ?? 100)) / 800;
  for (const s of g.series) {
    const { color, shape } = s;
    const runs: (Point & { i: number })[][] = [[]];
    s.tops.forEach((top, i) => {
      if (top !== null) runs[runs.length - 1]!.push({ ...locate(s, i), i });
      else if (c.blanks !== "span") runs.push([]);
    });
    const points = runs.flat();
    page.save();
    page.clip(rectPath(seen));
    if (filled) {
      const back = base === undefined ? [] : points.map((p) => ({ x: p.x, y: g.stacked ? at(g.axes[1]!, s.bases[p.i]!) : base })).reverse();
      drawShape(c, shape, [...linePath([...points, ...back]), ["Z"]], plot, color);
    } else if (lined) {
      if (kind === "radar" && points.length === g.count) runs[0]!.push(points[0]!);
      drawSeriesLine(c, shape, runs.flatMap((run) => linePath(run, on(s.node, "smooth"))), color);
    }
    page.restore();
    const marker = child(s.node, "marker");
    for (const { x, y, i } of points) {
      if (x < seen.x || y < seen.y || x > seen.x + seen.w || y > seen.y + seen.h) continue;
      const own = s.points.get(i);
      const mark = child(own, "marker");
      let r = (amount(mark, "size") ?? amount(marker, "size") ?? 5) / 2;
      const symbol = mark ? symbolOf(mark, s.index, Boolean(s.symbol)) : s.symbol;
      if (bubble) {
        r = Math.sqrt(max(0, s.sizes[i] ?? 0) / biggest) * scale;
        drawShape(c, shapeOf(own) ?? shape, circlePath(x, y, r), rect(x - r, y - r, r * 2, r * 2), { ...color, a: 0.75 });
      } else if (symbol && !filled) drawSymbol(c, shapeOf(mark) ?? shapeOf(marker), symbol, x, y, r, color);
      drawLabel(c, g, s, i, filled || bubble ? "ctr" : kind === "radar" ? "t" : "r", r + 2, (side) => ({ x, y, side }));
    }
  }
};

const drawRanges = (c: Chart, g: Group): void => {
  const [names, values] = g.axes as [Axis, Axis];
  const changes = child(g.node, "upDownBars");
  const outlines: Record<string, PathCommand[]> = { hiLowLines: [], upBars: [], downBars: [] };
  const w = abs(names.span) / (names.max - names.min) / (1 + (amount(changes, "gapWidth") ?? 150) / 100);
  for (let i = 0; i < g.count; i++) {
    const tops = g.series.flatMap((s) => s.tops[i] ?? []);
    if (!tops.length) continue;
    const x = at(names, i);
    const [open, close, low, high] = [tops[0]!, tops[tops.length - 1]!, min(...tops), max(...tops)].map((v) => at(values, v)) as [number, number, number, number];
    outlines.hiLowLines!.push(...segment(x, low, x, high));
    outlines[close <= open ? "upBars" : "downBars"]!.push(...rectPath(rect(x - w / 2, min(open, close), w, abs(open - close))));
  }
  for (const [name, outline] of Object.entries(outlines)) {
    const bars = name.endsWith("Bars");
    const node = child(bars ? changes : g.node, name);
    if (node) drawShape(c, shapeOf(node), outline, c.box, bars ? (name === "upBars" ? WHITE : BLACK) : null, BLACK);
  }
};

const drawRound = (c: Chart, g: Group, box: Rect, margin: number, tilt: number): void => {
  const { node, vary } = g;
  const donut = g.kind === "doughnut";
  const [flat, thick] = tilt ? [sin(tilt * DEG), 0.1] : [1, 0];
  const rings = donut ? g.series : g.series.slice(0, 1);
  const outside = [node, rings[0]!.node].some((owner) => value(child(owner, "dLbls"), "dLblPos") === "outEnd");
  const room = min(box.w / 2, box.h / 2 / (flat + thick)) * (tilt ? 0.92 : 1);
  const radius = max(4, room - margin - (outside ? c.look.size * 1.6 : 0));
  const hole = donut ? (radius * (amount(node, "holeSize") ?? 50)) / 100 : 0;
  rings.forEach((s, ring) => {
    const [inner, outer] = [ring, ring + 1].map((n) => hole + ((radius - hole) * n) / rings.length) as [number, number];
    let to = ((amount(node, "firstSliceAng") ?? 0) - 90) * DEG;
    s.shares.forEach((share, i) => {
      if (!share) return;
      const from = to;
      to += share * TAU;
      const [dx, dy] = [cos((from + to) / 2), sin((from + to) / 2)];
      const own = s.points.get(i);
      const burst = min(0.25, (amount(own, "explosion") ?? amount(s.node, "explosion") ?? 0) / 400) * radius;
      const x = box.x + box.w / 2 + dx * burst;
      const y = box.y + box.h / 2 + dy * burst * flat - thick * radius;
      const shape = shapeOf(own) ?? s.shape;
      const color = vary ? palette(c, i, g.count) : palette(c, s.index, c.total);
      const paint = tilt ? fillOf(c, shape, box, color) : null;
      for (const turn of paint ? [0, TAU] : []) {
        const [a, b] = [max(from, turn), min(to, turn + TAU / 2)];
        if (a >= b) continue;
        const side = [...arcPath(x, y, outer, outer * flat, a, b), ...arcPath(x, y + thick * 2 * radius, outer, outer * flat, b, a, "L")];
        c.scope.page.fill([...side, ["Z"]], { kind: "solid", color: shadeColor(colorOf(paint!), 0.5) });
      }
      const back = !inner && share > 0.9999 ? [] : arcPath(x, y, inner, inner * flat, to, from, share > 0.9999 ? "M" : "L");
      drawShape(c, shape, [...arcPath(x, y, outer, outer * flat, from, to), ...back, ["Z"]], box, color, c.border);
      drawLabel(c, g, s, i, donut ? "ctr" : "bestFit", 0, (place) => {
        const out = place === "outEnd" || (place === "bestFit" && share < 0.05);
        const far = out ? outer + c.look.size * 0.5 : place === "ctr" ? (inner + outer) / 2 : inner + (outer - inner) * 0.8;
        const side = !out ? "ctr" : abs(dx) > 0.3 ? (dx > 0 ? "r" : "l") : dy > 0 ? "b" : "t";
        return { x: x + dx * far, y: y + dy * far * flat, side };
      });
    });
  });
};

const drawRadar = (c: Chart, g: Group, box: Rect): void => {
  const [axis, values] = g.axes as [Axis, Axis];
  const { names, look } = axis;
  const [x, y] = [box.x + box.w / 2, box.y + box.h / 2];
  const r = max(10, min(box.h / 2 - look.size * 1.9, box.w / 2 - widthOf(c, names, look) - look.size));
  Object.assign(values, { from: 0, span: r });
  planValues(c, values, [g]);
  const turn = (i: number): Point => ({ x: sin((i * TAU) / g.count), y: -cos((i * TAU) / g.count) });
  const spoke = (i: number, v: number): Point => ({ x: x + turn(i).x * at(values, v), y: y + turn(i).y * at(values, v) });
  const web = values.ticks.flatMap((tick): PathCommand[] => [...linePath(names.map((_, i) => spoke(i, tick))), ["Z"]]);
  drawGrid(c, values, "majorGridlines", web);
  if (!values.hidden) stroke(c, shapeOf(values.node), names.flatMap((_, i) => linePath([{ x, y }, spoke(i, values.max)])), GRAY);
  const far = r + look.size * 0.9;
  names.forEach((name, i) => {
    const { x: dx, y: dy } = turn(i);
    if (axis.labelled) write(c, [name], x + dx * far, y + dy * far, look, abs(dx) < 0.1 ? 0.5 : dx > 0 ? 0 : 1, 0.5 - dy / 2);
  });
  drawTraces(c, g, box, (s, i) => spoke(i, clamp(s.tops[i]!, values.min, values.max)));
  if (values.labelled) for (const mark of values.marks) write(c, mark.lines, x - TICK - GAP, y - at(values, mark.at), values.look, 1, 0.5);
};
const manualBox = (owner: Node, { x, y, w, h }: Rect): Rect | null => {
  const manual = path(owner, "layout", "manualLayout");
  const [left, top, wide, high] = ["x", "y", "w", "h"].map((name) => num(child(manual, name), "val", /[xy]/.test(name) ? NaN : 0)) as [number, number, number, number];
  return Number.isNaN(left + top) ? null : rect(x + left * w, y + top * h, wide * w, high * h);
};
const reserve = (area: Rect, place: string, size: number): void => {
  area[/[tb]/.test(place) ? "h" : "w"] -= size;
  if (place === "t") area.y += size;
  if (place === "l") area.x += size;
};
const legendEntries = (c: Chart, legend: XmlNode, groups: readonly Group[]): Entry[] => {
  const { vary, series, count, kind, stacked, horizontal } = groups[0]!;
  const gone = all(legend, "legendEntry").flatMap((entry) => (on(entry, "delete") ? amount(entry, "idx") : []));
  const { cats, points, shape } = series[0]!;
  const slices = Array.from({ length: vary ? count : 0 }, (_, i): Entry => {
    const name = cats.text[i]?.replace(/\n/g, " ") || String(i + 1);
    return { name, color: palette(c, i, count), shape: shapeOf(points.get(i)) ?? shape, line: false, symbol: "" };
  });
  const lines = groups.flatMap((g) => g.series.map((s): Entry => ({ ...s, line: !g.filled && /line|scatter|radar|stock/.test(g.kind) })));
  const kept = (vary ? slices : lines).filter((_, i) => !gone.includes(i));
  return /^[tb]$/.test(value(legend, "legendPos") ?? "") || kind !== "bar" || stacked === horizontal ? kept : kept.reverse();
};
const planLegend = (c: Chart, node: XmlNode, groups: readonly Group[], area: Rect): void => {
  const entries = legendEntries(c, node, groups);
  const { box } = c;
  const look = lookOf(c, child(node, "txPr"), c.look);
  const { size } = look;
  const corner = value(node, "legendPos") ?? "r";
  const flat = /^[tb]$/.test(corner);
  const place = corner === "tr" ? "r" : corner;
  const swatch = size * (entries.some((entry) => entry.line && lineOf(c, entry.shape, entry.color)) ? 1.26 : 0.6);
  const indent = swatch + max(GAP, size * 0.22);
  const widths = entries.map((entry) => indent + runText(c, entry.name, look));
  const manual = manualBox(node, box);
  const rows: { items: number[]; width: number }[] = [];
  widths.forEach((wide, i) => {
    const row = rows[rows.length - 1];
    if (row && row.width + size * 0.66 + wide <= (manual?.w || (flat ? area.w : 0))) {
      row.items.push(i);
      row.width += size * 0.66 + wide;
    } else rows.push({ items: [i], width: wide });
  });
  const width = max(0, ...rows.map((row) => row.width));
  const height = heightOf(rows, look);
  let x = flat ? area.x + (area.w - width) / 2 : place === "l" ? area.x + size * 0.33 : area.x + area.w - width - size * 0.13;
  let y = /t/.test(corner) ? area.y + 3 : place === "b" ? box.y + box.h - height - 3.2 : box.y + (box.h - height) / 2;
  if (manual) {
    [x, y] = [manual.x + (manual.w ? (manual.w - width) / 2 : size * 0.33), manual.y + (manual.h ? (manual.h - height) / 2 : 3)];
  } else if (rows.length && !on(node, "overlay"))
    reserve(area, place, flat ? height + (place === "b" ? 8.7 : 5.5 + box.h * 0.02) : width + size * 0.46 + box.w * 0.02);
  c.later.push(() => {
    drawFrame(c, shapeOf(node), manual?.w && manual.h ? manual : rect(x - size * 0.33, y - 3, width + size * 0.66, height + 6));
    rows.forEach((row, line) => {
      let left = flat ? x + (width - row.width) / 2 : x;
      const middle = y + size / 2 + line * PITCH * size;
      for (const i of row.items) {
        const { shape, color, node: own, symbol, name, line: lined } = entries[i]!;
        if (lined) drawSeriesLine(c, shape, segment(left, middle, left + swatch, middle), color);
        else drawFrame(c, shape, rect(left + swatch - size * 0.6, middle - size * 0.3, size * 0.6, size * 0.6), color);
        if (lined && symbol) drawSymbol(c, shapeOf(child(own, "marker")), symbol, left + swatch / 2, middle, min(3.5, size / 2), color);
        write(c, [name], left + indent, middle, look, 0, 0.5);
        left += widths[i]! + size * 0.66;
      }
    });
  });
};
const planTitle = (c: Chart, title: Node, text: string, size: number, area: Rect): void => {
  const { box } = c;
  const look = lookOf(c, path(title, "tx", "rich") ?? child(title, "txPr"), { ...c.look, bold: true, size });
  const lines = wrap(c, text, look, box.w * 0.8);
  const manual = manualBox(title, box);
  const [w, h] = [widthOf(c, lines, look), heightOf(lines, look)];
  const [x, y] = manual ? [manual.x + 2, manual.y + 4] : [box.x + (box.w - w) / 2, area.y + 5.6];
  if (!manual && !on(title, "overlay")) reserve(area, "t", h + 11.2 + box.h * 0.02);
  c.later.push(() => {
    drawFrame(c, shapeOf(title), inset(rect(x, y, w, h), -3));
    write(c, lines, x + w / 2, y, look, 0.5, 0, look.angle ?? 0);
  });
};

const drawPlot = (c: Chart, plotArea: XmlNode, groups: readonly Group[], area: Rect, manual: Rect | null): void => {
  const axes = linkAxes(c, plotArea, groups);
  const inner = manual && value(path(plotArea, "layout", "manualLayout"), "layoutTarget") === "inner";
  const outer = manual ?? area;
  if (!inner) planAxes(c, axes, groups, { ...outer, w: outer.w * 0.88, h: outer.h * 0.88 });
  const plot = inner ? manual : insetPlot(c, axes, outer);
  planAxes(c, axes, groups, plot);
  drawFrame(c, shapeOf(plotArea), plot);
  for (const axis of axes) {
    drawGrid(c, axis, "minorGridlines", across(plot, axis, axis.minor));
    drawGrid(c, axis, "majorGridlines", across(plot, axis, axis.ticks));
  }
  const rank = ({ kind }: Group): number => (kind === "area" ? 0 : kind === "bar" ? 1 : 2);
  for (const g of [...groups].sort((a, b) => rank(a) - rank(b))) {
    const [first, second] = g.axes;
    if (!first || !second) continue;
    if (/line|stock/.test(g.kind)) drawRanges(c, g);
    if (g.kind === "bar") drawBars(c, g);
    else drawTraces(c, g, plot, (s, i) => ({ x: at(first, first.isValue ? s.cats.values[i] ?? i + 1 : i), y: at(second, s.tops[i]!) }), at(second, crossing(first)));
  }
  for (const axis of axes) drawAxis(c, axis, plot, inner ? area : outer);
};

export const drawChart: DrawChart = (scope, part, box) => {
  if (box.w <= 1 || box.h <= 1) return;
  const { root } = part;
  const chart = child(root, "chart");
  const plotArea = child(chart, "plotArea");
  const style = num(path(root, "AlternateContent", "Choice", "style") ?? child(root, "style"), "val", 2) % 100;
  const look: Look = { family: scope.theme.fontFamily("+mn-lt"), size: 10, bold: false, italic: false, color: BLACK, angle: null };
  const nodes = plotArea?.children.filter((node) => node.name.endsWith("Chart")) ?? [];
  const total = 1 + max(0, ...nodes.flatMap((node) => all(node, "ser").map((ser) => amount(ser, "idx") ?? 0)));
  const c: Chart = { scope, part, box, style, look, border: null, blanks: value(chart, "dispBlanksAs"), d1904: on(root, "date1904"), total, later: [] };
  if (style > 8 && style < 17) c.border = schemeColor(c, "lt1", WHITE);
  look.color = schemeColor(c, "tx1", BLACK);
  c.look = lookOf(c, child(root, "txPr"), look);
  drawFrame(c, shapeOf(root), box);
  const groups = nodes.filter((node) => !node.name.startsWith("surface")).map((node) => readGroup(c, node)).filter((g) => g.count);
  const series = groups.flatMap((g) => g.series);
  if (groups.length < nodes.length || !nodes.length) scope.warn("Skipped a chart type that is not supported.");
  if (series.some((s) => child(s.node, "trendline") ?? child(s.node, "errBars"))) scope.warn("Skipped trend lines or error bars in a chart.");
  const area = rect(box.x + box.w * 0.02, box.y + box.h * 0.02, box.w * 0.96, box.h * 0.96);
  const title = child(chart, "title");
  const text = readText(child(title, "tx")) || (!on(chart, "autoTitleDeleted") && (series.length === 1 ? series[0]!.name : title && "Chart Title"));
  const sized = path(root, "txPr", "p", "pPr", "defRPr")?.attrs.sz;
  if (text) planTitle(c, title, text, sized ? c.look.size * 1.2 : 18, area);
  const legend = child(chart, "legend");
  const [first] = groups;
  if (legend && first) planLegend(c, legend, groups, area);
  const manual = manualBox(plotArea, box);
  const fixed = manual?.w && manual.h ? manual : null;
  const plot = fixed ?? area;
  if (plotArea && first) {
    if (isRound(first.kind) || first.kind === "radar") {
      drawFrame(c, shapeOf(plotArea), plot);
      linkAxes(c, plotArea, groups);
      const tilt = first.node.name.includes("3D") ? clamp(amount(child(chart, "view3D"), "rotX") ?? 30, 10, 90) : 0;
      if (isRound(first.kind)) drawRound(c, first, plot, fixed ? 0 : 3.5, tilt);
      else if (first.axes.length) drawRadar(c, first, plot);
    } else drawPlot(c, plotArea, groups, area, fixed);
  }
  c.later.forEach((draw) => draw());
};
