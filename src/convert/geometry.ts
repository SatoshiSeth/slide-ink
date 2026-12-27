import type { Path, PathCommand, Rect, XmlNode } from "./types";
import { all, child, flag, num } from "./xml";
import { EMU_PER_PT } from "./paint";
import { getPreset, PRESET_BUILTIN_COUNT, presetConsts, type PresetFillMode } from "./presets";

const CIRCLE = 21600000;
const TO_RADIANS = (Math.PI * 2) / CIRCLE;
const SIDE_PARTS = [2, 3, 4, 5, 6, 8, 10, 12, 16, 32];
const EDGE_PARTS = [2, 4, 6, 8, 16, 32];
const BUILTIN_NAMES = [
  ..."w h l t r b hc vc".split(" "),
  ...["w", "h"].flatMap((side) => SIDE_PARTS.map((part) => `${side}d${part}`)),
  ...["ss", "ls"].flatMap((side) => [side, ...EDGE_PARTS.map((part) => `${side}d${part}`)]),
  ..."cd2 cd4 cd8 3cd4 3cd8 5cd8 7cd8 cd".split(" "),
];
const OP_NAMES = "val */ +- +/ ?: abs min max pin sqrt mod sin cos tan at2 cat2 sat2".split(" ");
const OPS: readonly ((a: number, b: number, c: number) => number)[] = [
  (a) => a,
  (a, b, c) => (a * b) / c,
  (a, b, c) => a + b - c,
  (a, b, c) => (a + b) / c,
  (a, b, c) => (a > 0 ? b : c),
  (a) => Math.abs(a),
  (a, b) => Math.min(a, b),
  (a, b) => Math.max(a, b),
  (a, b, c) => (b < a ? a : Math.min(b, c)),
  (a) => Math.sqrt(Math.max(0, a)),
  (a, b, c) => Math.hypot(a, b, c),
  (a, b) => a * Math.sin(b * TO_RADIANS),
  (a, b) => a * Math.cos(b * TO_RADIANS),
  (a, b) => a * Math.tan(b * TO_RADIANS),
  (a, b) => Math.atan2(b, a) / TO_RADIANS,
  (a, b, c) => a * Math.cos(Math.atan2(c, b)),
  (a, b, c) => a * Math.sin(Math.atan2(c, b)),
];
const COMMANDS = ["moveTo", "lnTo", "cubicBezTo", "quadBezTo", "arcTo", "close"];
const COMMAND_SIZES = [2, 2, 6, 4, 4, 0];

type Step = readonly [op: number, values: readonly number[]];

export interface SubPath {
  readonly path: Path;
  readonly fill: PresetFillMode;
  readonly stroke: boolean;
}

export interface Endpoint {
  readonly x: number;
  readonly y: number;
  readonly angle: number;
}

export interface ShapeGeometry {
  readonly paths: readonly SubPath[];
  readonly textRect: Rect;
}

export const applyGuideOp = (op: number, a: number, b: number, c: number): number => OPS[op]!(a, b, c);

function builtins(w: number, h: number): number[] {
  const short = Math.min(w, h);
  const long = Math.max(w, h);
  return [
    w, h, 0, 0, w, h, w / 2, h / 2,
    ...SIDE_PARTS.map((part) => w / part),
    ...SIDE_PARTS.map((part) => h / part),
    short, ...EDGE_PARTS.map((part) => short / part),
    long, ...EDGE_PARTS.map((part) => long / part),
    ...[4, 2, 1, 6, 3, 5, 7, 8].map((eighths) => (eighths * CIRCLE) / 8),
  ];
}

export const rectPath = ({ x, y, w, h }: Rect): Path => [
  ["M", x, y],
  ["L", x + w, y],
  ["L", x + w, y + h],
  ["L", x, y + h],
  ["Z"],
];

function arc(
  out: PathCommand[],
  pen: readonly [number, number],
  values: readonly number[],
  sx: number,
  sy: number,
): readonly [number, number] {
  const [wide, high, start, given] = values as [number, number, number, number];
  const sweep = Math.min(CIRCLE, Math.max(-CIRCLE, given));
  const least = Math.max(Math.abs(wide), Math.abs(high)) * 1e-9;
  const onEllipse = (angle: number): number =>
    Math.atan2((wide || least) * Math.sin(angle), (high || least) * Math.cos(angle));
  const turns = Math.trunc(sweep / CIRCLE);
  const from = onEllipse(start * TO_RADIANS);
  let turn = onEllipse((start + sweep - turns * CIRCLE) * TO_RADIANS) - from;
  if (turn * sweep < 0) turn += Math.sign(sweep) * Math.PI * 2;
  turn += turns * Math.PI * 2;
  const rx = wide * sx;
  const ry = high * sy;
  const cx = pen[0] - rx * Math.cos(from);
  const cy = pen[1] - ry * Math.sin(from);
  const count = Math.max(1, Math.ceil(Math.abs(turn) / (Math.PI / 2) - 1e-6));
  const reach = (4 / 3) * Math.tan(turn / count / 4);
  let [x, y] = pen;
  for (let i = 0; i < count; i++) {
    const [a, b] = [from + (turn * i) / count, from + (turn * (i + 1)) / count];
    const [endX, endY] = [cx + rx * Math.cos(b), cy + ry * Math.sin(b)];
    out.push([
      "C",
      x - reach * rx * Math.sin(a),
      y + reach * ry * Math.cos(a),
      endX + reach * rx * Math.sin(b),
      endY - reach * ry * Math.cos(b),
      endX,
      endY,
    ]);
    [x, y] = [endX, endY];
  }
  return [x, y];
}

function trace(steps: readonly Step[], box: Rect, sx: number, sy: number): Path {
  const out: PathCommand[] = [];
  let pen: readonly [number, number] = [box.x, box.y];
  for (const [op, values] of steps) {
    if (values.length !== COMMAND_SIZES[op] || !values.every(Number.isFinite)) return [];
    if (op === 4) {
      pen = arc(out, pen, values, sx, sy);
      continue;
    }
    if (op === 5) {
      out.push(["Z"]);
      continue;
    }
    const x = (i: number): number => box.x + values[i]! * sx;
    const y = (i: number): number => box.y + values[i]! * sy;
    const end = [x(values.length - 2), y(values.length - 1)] as const;
    if (op === 2) out.push(["C", x(0), y(1), x(2), y(3), ...end]);
    else if (op < 2) out.push([op ? "L" : "M", ...end]);
    else {
      const toward = (from: number, to: number): number => from + ((to - from) * 2) / 3;
      out.push(["C", toward(pen[0], x(0)), toward(pen[1], y(1)), toward(end[0], x(0)), toward(end[1], y(1)), ...end]);
    }
    pen = end;
  }
  return out;
}

function textBox(edges: readonly number[], box: Rect, unit: number): Rect {
  if (!edges.every(Number.isFinite)) return box;
  const [l, t, r, b] = edges.map((edge) => edge / unit) as [number, number, number, number];
  return { x: box.x + Math.min(l, r), y: box.y + Math.min(t, b), w: Math.abs(r - l), h: Math.abs(b - t) };
}

const plainShape = (box: Rect): ShapeGeometry => ({
  paths: [{ path: rectPath(box), fill: "norm", stroke: true }],
  textRect: box,
});

const drawn = (paths: SubPath[]): SubPath[] => paths.filter(({ path }) => path.length > 0);

function presetShape(name: string, adjustments: XmlNode | undefined, box: Rect): ShapeGeometry {
  const preset = name === "rect" ? undefined : getPreset(name);
  if (!preset) return plainShape(box);
  const consts = presetConsts();
  const slots = builtins(box.w, box.h).slice(0, PRESET_BUILTIN_COUNT);
  const given = new Map(all(adjustments, "gd").map(({ attrs }) => [attrs.name, Number(attrs.fmla?.replace("val", ""))]));
  for (const [key, usual] of preset.avs) slots.push(given.get(key) ?? usual);
  const read = (code: number): number => (code & 1 ? consts[code >> 1]! : slots[code >> 1]!);
  for (const [op, a = 0, b = 0, c = 0] of preset.gds) slots.push(applyGuideOp(op, read(a), read(b), read(c)));
  return {
    textRect: preset.rect ? textBox(preset.rect.map(read), box, 1) : box,
    paths: drawn(
      preset.paths.map(({ w, h, fill, stroke, cmds }) => ({
        path: trace(cmds.map(([op, ...codes]): Step => [op!, codes.map(read)]), box, w ? box.w / w : 1, h ? box.h / h : 1),
        fill,
        stroke,
      })),
    ),
  };
}

function customShape(geometry: XmlNode, box: Rect): ShapeGeometry {
  const values = builtins(box.w * EMU_PER_PT, box.h * EMU_PER_PT);
  const known = new Map(BUILTIN_NAMES.map((name, i) => [name, values[i]!]));
  const read = (token: string | undefined): number => {
    const value = Number(token || NaN);
    return Number.isNaN(value) ? (known.get(token ?? "") ?? NaN) : value;
  };
  for (const { attrs } of [...all(child(geometry, "avLst"), "gd"), ...all(child(geometry, "gdLst"), "gd")]) {
    const [op, a = "0", b = "0", c = "0"] = (attrs.fmla ?? "").trim().split(/\s+/);
    const at = OP_NAMES.indexOf(op!);
    if (attrs.name && at >= 0) known.set(attrs.name, applyGuideOp(at, read(a), read(b), read(c)));
  }
  const { l = "l", t = "t", r = "r", b = "b" } = child(geometry, "rect")?.attrs ?? {};
  return {
    textRect: textBox([l, t, r, b].map(read), box, EMU_PER_PT),
    paths: drawn(
      all(child(geometry, "pathLst"), "path").map((node) => {
        const [w, h] = [num(node, "w"), num(node, "h")];
        const steps = node.children.map(({ name, attrs, children }): Step => {
          if (name === "arcTo") return [4, [attrs.wR, attrs.hR, attrs.stAng, attrs.swAng].map(read)];
          const values: number[] = [];
          for (const point of children) values.push(read(point.attrs.x), read(point.attrs.y));
          return [COMMANDS.indexOf(name), values];
        });
        return {
          path: trace(steps, box, w > 0 ? box.w / w : 1 / EMU_PER_PT, h > 0 ? box.h / h : 1 / EMU_PER_PT),
          fill: (node.attrs.fill ?? "norm") as PresetFillMode,
          stroke: flag(node, "stroke", true),
        };
      }),
    ),
  };
}

export function shapePaths(spPr: XmlNode | undefined, box: Rect): ShapeGeometry {
  const custom = child(spPr, "custGeom");
  if (custom) return customShape(custom, box);
  const preset = child(spPr, "prstGeom");
  return preset ? presetShape(preset.attrs.prst ?? "rect", child(preset, "avLst"), box) : plainShape(box);
}

const isOpen = (path: Path): boolean => path.length > 1 && path[path.length - 1]![0] !== "Z";

export function pathEnds(path: Path): readonly [Endpoint, Endpoint] | null {
  if (!isOpen(path)) return null;
  const points: [number, number][] = [];
  for (const [, ...values] of path) {
    for (let i = 0; i < values.length; i += 2) points.push([values[i] as number, values[i + 1] as number]);
  }
  const end = (list: readonly [number, number][]): Endpoint | null => {
    const [x, y] = list[0]!;
    const next = list.find(([px, py]) => Math.hypot(px - x, py - y) > 1e-6);
    return next ? { x, y, angle: Math.atan2(y - next[1], x - next[0]) } : null;
  };
  const start = end(points);
  const finish = end(points.reverse());
  return start && finish && [start, finish];
}

export function trimPathEnds(path: Path, atStart: number, atEnd: number): Path {
  const ends = pathEnds(path);
  if (!ends) return path;
  const out = path.map((command) => [...command]) as [string, ...number[]][];
  const pull = (command: [string, ...number[]], { x, y, angle }: Endpoint, by: number): void => {
    command.splice(-2, 2, x - Math.cos(angle) * by, y - Math.sin(angle) * by);
  };
  const [start, finish] = ends;
  const room = Math.hypot(finish.x - start.x, finish.y - start.y) || Infinity;
  const share = Math.min(1, room / (atStart + atEnd || 1));
  pull(out[0]!, start, atStart * share);
  pull(out[out.length - 1]!, finish, atEnd * share);
  return out as unknown as Path;
}
