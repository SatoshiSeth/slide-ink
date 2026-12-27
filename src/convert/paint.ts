import type { Paint, Path, Rect, Rgba, StrokeStyle, XmlNode } from "./types";
import type { Endpoint } from "./geometry";
import type { PresetFillMode } from "./presets";
import { clamp01, parsePercent, shadeColor, tintColor, type ThemeData } from "./theme";
import { all, child, flag, num } from "./xml";

export const EMU_PER_PT = 12700;

const DASHES: Readonly<Record<string, readonly number[]>> = {
  dash: [4, 3],
  dot: [1, 3],
  dashDot: [4, 3, 1, 3],
  lgDash: [8, 3],
  lgDashDot: [8, 3, 1, 3],
  lgDashDotDot: [8, 3, 1, 3, 1, 3],
  sysDash: [3, 1],
  sysDot: [1, 1],
  sysDashDot: [3, 1, 1, 1],
  sysDashDotDot: [3, 1, 1, 1, 1, 1],
};
const CAPS: Readonly<Record<string, StrokeStyle["cap"]>> = { rnd: "round", sq: "square", flat: "butt" };
const JOINS = ["round", "bevel", "miter"] as const;
const FILLS = new Set(["noFill", "solidFill", "gradFill", "pattFill", "blipFill", "grpFill"]);
const PATTERN_WEIGHTS = [
  [/^(lt|sm)/, 0.22],
  [/^(dk|lg)/, 0.65],
  [/^wd/, 0.5],
] as const;
const FACES: Readonly<Partial<Record<PresetFillMode, readonly [typeof tintColor, number]>>> = {
  lighten: [tintColor, 0.6],
  lightenLess: [tintColor, 0.8],
  darken: [shadeColor, 0.6],
  darkenLess: [shadeColor, 0.8],
};
const ARROW_SIZES: Readonly<Record<string, number>> = { sm: 2, med: 3, lg: 5 };
const ARROWS: Readonly<Record<string, readonly (readonly [number, number])[]>> = {
  triangle: [[0, 0], [-1, -0.5], [-1, 0.5]],
  stealth: [[0, 0], [-1, -0.5], [-0.65, 0], [-1, 0.5]],
  diamond: [[0.5, 0], [0, -0.5], [-0.5, 0], [0, 0.5]],
  oval: Array.from({ length: 24 }, (_, i) => [Math.cos((i * Math.PI) / 12) / 2, Math.sin((i * Math.PI) / 12) / 2]),
  arrow: [[-1, -0.55], [0, 0], [-1, 0.55]],
};

export type Insets = readonly [left: number, top: number, right: number, bottom: number];

export interface Line {
  readonly paint: Paint;
  readonly style: StrokeStyle;
  readonly head?: XmlNode;
  readonly tail?: XmlNode;
}

export interface StyleFill {
  readonly node?: XmlNode;
  readonly color?: Rgba;
}

export interface ArrowHead {
  readonly path: Path;
  readonly filled: boolean;
  readonly trim: number;
}

export const readInsets = (node: XmlNode | undefined): Insets => [
  parsePercent(node?.attrs.l),
  parsePercent(node?.attrs.t),
  parsePercent(node?.attrs.r),
  parsePercent(node?.attrs.b),
];

export const insetRect = ({ x, y, w, h }: Rect, [l, t, r, b]: Insets): Rect => ({
  x: x + w * l,
  y: y + h * t,
  w: w * (1 - l - r),
  h: h * (1 - t - b),
});

export const findFill = (parent: XmlNode | undefined): XmlNode | undefined =>
  parent && FILLS.has(parent.name) ? parent : parent?.children.find(({ name }) => FILLS.has(name));

function gradient(node: XmlNode, box: Rect, theme: ThemeData, placeholder?: Rgba): Paint | null {
  const stops = all(child(node, "gsLst"), "gs")
    .flatMap((stop) => {
      const color = theme.color(stop, placeholder);
      return color ? [{ at: clamp01(parsePercent(stop.attrs.pos)), color }] : [];
    })
    .sort((a, b) => a.at - b.at);
  if (stops.length < 2) return stops[0] ? { kind: "solid", color: stops[0].color } : null;

  const tile = insetRect(box, readInsets(child(node, "tileRect")));
  const area = Math.abs(tile.w) > 1e-6 && Math.abs(tile.h) > 1e-6 ? tile : box;
  const path = child(node, "path");
  if (path) {
    const focus = insetRect(area, readInsets(child(path, "fillToRect")));
    const cx = focus.x + focus.w / 2;
    const cy = focus.y + focus.h / 2;
    const rx = Math.max(Math.abs(cx - area.x), Math.abs(area.x + area.w - cx));
    const ry = Math.max(Math.abs(cy - area.y), Math.abs(area.y + area.h - cy));
    const r = path.attrs.path === "rect" ? Math.max(rx, ry) : Math.hypot(rx, ry);
    return { kind: "radial", cx, cy, r: Math.max(r, 1e-6), stops };
  }

  const line = child(node, "lin");
  const angle = (num(line, "ang") / 10800000) * Math.PI;
  const scaled = flag(line, "scaled") && area.w > 0 && area.h > 0;
  const [dx, dy] = [Math.cos(angle) / (scaled ? area.w : 1), Math.sin(angle) / (scaled ? area.h : 1)];
  const size = dx * dx + dy * dy;
  const reach = (Math.abs(dx) * area.w + Math.abs(dy) * area.h) / 2 / size;
  const cx = area.x + area.w / 2;
  const cy = area.y + area.h / 2;
  return { kind: "linear", x1: cx - dx * reach, y1: cy - dy * reach, x2: cx + dx * reach, y2: cy + dy * reach, stops };
}

function patternColor(node: XmlNode, theme: ThemeData, placeholder?: Rgba): Rgba | null {
  const front = theme.color(child(node, "fgClr"), placeholder);
  const back = theme.color(child(node, "bgClr"), placeholder);
  if (!front || !back) return front ?? back;
  const name = node.attrs.prst ?? "";
  const percent = /^pct(\d+)/.exec(name);
  const share = percent ? Number(percent[1]) / 100 : (PATTERN_WEIGHTS.find(([test]) => test.test(name))?.[1] ?? 0.35);
  const mix = (a: number, b: number): number => a * share + b * (1 - share);
  return { r: mix(front.r, back.r), g: mix(front.g, back.g), b: mix(front.b, back.b), a: mix(front.a, back.a) };
}

export function resolvePaint(
  parent: XmlNode | undefined,
  box: Rect,
  theme: ThemeData,
  placeholder?: Rgba,
  groupFill?: XmlNode,
): Paint | null {
  const node = findFill(parent);
  if (node?.name === "grpFill") return groupFill ? resolvePaint(groupFill, box, theme, placeholder) : null;
  if (node?.name === "gradFill") return gradient(node, box, theme, placeholder);
  if (node?.name !== "solidFill" && node?.name !== "pattFill") return null;
  const color = node.name === "solidFill" ? theme.color(node, placeholder) : patternColor(node, theme, placeholder);
  return color && { kind: "solid", color };
}

export function styleFill(reference: XmlNode | undefined, theme: ThemeData): StyleFill {
  const { format } = theme;
  const index = num(reference, "idx");
  const node = index > 1000 ? format.backgrounds[index - 1001] : format.fills[index - 1];
  return { node, color: theme.color(reference) ?? undefined };
}

function readDash(line: XmlNode | undefined, width: number, cap: StrokeStyle["cap"]): number[] | undefined {
  const custom = child(line, "custDash");
  if (custom) return all(custom, "ds").flatMap(({ attrs }) => [parsePercent(attrs.d) * width, parsePercent(attrs.sp) * width]);
  const preset = child(line, "prstDash");
  const grow = cap === "butt" ? 0 : 1;
  return preset && (DASHES[preset.attrs.val ?? ""] ?? []).map((part, i) => Math.max(0, i % 2 ? part + grow : part - grow) * width);
}

export function resolveLine(
  own: XmlNode | undefined,
  box: Rect,
  theme: ThemeData,
  placeholder?: Rgba,
  reference?: XmlNode,
): Line | null {
  const base = theme.format.lines[num(reference, "idx") - 1];
  const paint = findFill(own)
    ? resolvePaint(own, box, theme, placeholder)
    : resolvePaint(base, box, theme, theme.color(reference) ?? placeholder);
  if (!paint) return null;
  const pick = <T>(read: (line: XmlNode | undefined) => T | undefined): T | undefined => read(own) ?? read(base);
  const width = Math.max(0.25, num(own, "w", num(base, "w", 9525)) / EMU_PER_PT);
  const cap = pick((line) => CAPS[line?.attrs.cap ?? ""]) ?? "butt";
  const join = pick((line) => JOINS.find((name) => child(line, name))) ?? "miter";
  return {
    paint,
    style: { width, cap, join, dash: pick((line) => readDash(line, width, cap)) ?? [] },
    head: pick((line) => child(line, "headEnd")),
    tail: pick((line) => child(line, "tailEnd")),
  };
}

export function arrowHead(node: XmlNode | undefined, { x, y, angle }: Endpoint, lineWidth: number): ArrowHead | null {
  const type = node?.attrs.type ?? "";
  const shape = ARROWS[type];
  if (!shape) return null;
  const unit = Math.max(lineWidth, 2);
  const length = (ARROW_SIZES[node!.attrs.len ?? ""] ?? 3) * unit;
  const breadth = (ARROW_SIZES[node!.attrs.w ?? ""] ?? 3) * unit;
  const filled = type !== "arrow";
  const point = lineWidth / 2 / Math.sin(Math.atan2(breadth * 0.55, length));
  const trim = { triangle: length - unit / 2, stealth: length * 0.65, arrow: point }[type] ?? 0;
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  const corners = shape.map(([along, across], i) => {
    const dx = along * length - (filled ? 0 : point);
    const dy = across * breadth;
    return [i ? "L" : "M", x + dx * cos - dy * sin, y + dx * sin + dy * cos] as const;
  });
  return { path: filled ? [...corners, ["Z"]] : corners, filled, trim };
}

export function shadePaint(paint: Paint, mode: PresetFillMode): Paint {
  const [change, keep] = FACES[mode] ?? [];
  if (!change) return paint;
  if (paint.kind === "solid") return { kind: "solid", color: change(paint.color, keep!) };
  return { ...paint, stops: paint.stops.map(({ at, color }) => ({ at, color: change(color, keep!) })) };
}
