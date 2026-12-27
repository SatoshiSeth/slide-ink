import { PptxExportError } from "../deck/exportPptxPackage";
import { drawBlipFill, LINK, type PictureCache } from "./blip";
import { pathEnds, rectPath, shapePaths, trimPathEnds, type ShapeGeometry, type SubPath } from "./geometry";
import { openPackage } from "./package";
import { arrowHead, EMU_PER_PT, findFill, resolveLine, resolvePaint, shadePaint, styleFill, type Line } from "./paint";
import { createTheme, parsePercent, type ThemeData } from "./theme";
import type {
  ConvertHost,
  ConvertResult,
  DeckPackage,
  DrawChart,
  DrawScope,
  DrawTable,
  DrawText,
  FontBook,
  Paint,
  Part,
  PdfBuilder,
  Rect,
  Rgba,
  XmlNode,
} from "./types";
import { all, child, flag, num, path } from "./xml";

const FULL_TURN = 21600000;
const PAUSE_INTERVAL_MS = 12;
const LEAST_POINTS = 3;
const MOST_POINTS = 14400;
const WHITE: Paint = { kind: "solid", color: { r: 1, g: 1, b: 1, a: 1 } };
const DRAWABLE = /^(sp|pic|grpSp|cxnSp|graphicFrame|tbl|chart|relIds)$/;
const PARENT_TYPES: Readonly<Record<string, string>> = {
  ctrTitle: "title",
  ...Object.fromEntries("subTitle obj pic tbl chart dgm media clipArt".split(" ").map((type) => [type, "body"])),
};
const CONNECTOR: XmlNode = {
  name: "spPr",
  attrs: {},
  children: [{ name: "prstGeom", attrs: { prst: "straightConnector1" }, children: [], text: "" }],
  text: "",
};

export interface SlideRenderers {
  readonly drawText: DrawText;
  readonly drawTable: DrawTable;
  readonly drawChart: DrawChart;
}

export interface ConvertDeps extends SlideRenderers {
  readonly createPdf: () => PdfBuilder;
  readonly createFontBook: () => FontBook;
}

interface SlideContext extends Omit<DrawScope, "part" | "paint" | "line"> {
  readonly theme: ThemeData;
  readonly presentation: Part;
  readonly slide: Part;
  readonly layout: Part | null;
  readonly master: Part | null;
  readonly themePart: Part | null;
  readonly images: PictureCache;
  readonly renderers: SlideRenderers;
}

interface Placement extends Rect {
  readonly rot: number;
  readonly flipH: boolean;
  readonly flipV: boolean;
  readonly inner: Rect;
}

interface Frame {
  readonly x: number;
  readonly y: number;
  readonly sx: number;
  readonly sy: number;
}

interface Tree {
  readonly part: Part;
  readonly placeholders: "inherit" | "skip" | "none";
  readonly groupFill?: XmlNode;
  readonly flipH: boolean;
  readonly flipV: boolean;
  readonly frame: Frame;
}

interface Level {
  readonly node: XmlNode | undefined;
  readonly spPr: XmlNode | undefined;
  readonly style: XmlNode | undefined;
  readonly part: Part;
}

interface Fill {
  readonly paint: Paint | null;
  readonly blip?: XmlNode;
  readonly part: Part;
  readonly color?: Rgba;
}

const present = <T>(values: readonly (T | undefined)[]): T[] => values.filter((value): value is T => value !== undefined);

function findDeep(node: XmlNode | undefined, name: string): XmlNode | undefined {
  for (const entry of node?.children ?? []) {
    const found = entry.name === name ? entry : findDeep(entry, name);
    if (found) return found;
  }
  return undefined;
}

const openPart = (pack: DeckPackage, target: string | null | undefined): Part | null => (target ? pack.part(target) : null);

const nonVisual = (shape: XmlNode | undefined): XmlNode | undefined =>
  shape?.children.find(({ name }) => /^nv\w+Pr$/.test(name));
const placeholderOf = (shape: XmlNode | undefined): XmlNode | undefined => path(nonVisual(shape), "nvPr", "ph");
const typeOf = (placeholder: XmlNode | undefined): string => placeholder?.attrs.type ?? "obj";
const parentType = (type: string): string => PARENT_TYPES[type] ?? type;
const shapeTree = (part: Part | null): XmlNode | undefined => path(part?.root, "cSld", "spTree");

function alternative(node: XmlNode): XmlNode | undefined {
  const supported = ({ name, children }: XmlNode): boolean =>
    name === "oleObj" ? children.some((entry) => entry.name === "pic") : DRAWABLE.test(name);
  return (
    all(node, "Choice").find(({ attrs, children }) => attrs.Requires !== "v" && children.some(supported)) ??
    child(node, "Fallback")
  );
}

const shapesIn = (container: XmlNode | undefined): readonly XmlNode[] =>
  container?.children.flatMap((node) => (node.name === "AlternateContent" ? shapesIn(alternative(node)) : [node])) ?? [];

const placeholderCache = new WeakMap<XmlNode, readonly XmlNode[]>();

function placeholdersIn(container: XmlNode | undefined): readonly XmlNode[] {
  if (!container) return [];
  let found = placeholderCache.get(container);
  if (!found) {
    found = shapesIn(container).flatMap((node) =>
      node.name === "grpSp" ? placeholdersIn(node) : placeholderOf(node) ? [node] : [],
    );
    placeholderCache.set(container, found);
  }
  return found;
}

function matchPlaceholder(part: Part | null, wanted: XmlNode, byIndex: boolean): XmlNode | undefined {
  const shapes = placeholdersIn(shapeTree(part));
  const type = typeOf(wanted);
  const { idx } = wanted.attrs;
  const ofType = (name: string): XmlNode | undefined => shapes.find((shape) => typeOf(placeholderOf(shape)) === name);
  const sameIndex = byIndex && idx ? shapes.find((shape) => placeholderOf(shape)!.attrs.idx === idx) : undefined;
  return sameIndex ?? ofType(type) ?? ofType(parentType(type));
}

function readLevels({ layout, master }: SlideContext, tree: Tree, shape: XmlNode): readonly Level[] {
  const level = (node: XmlNode | undefined, part: Part | null): Level => ({
    node,
    spPr: child(node, "spPr"),
    style: child(node, "style"),
    part: part ?? tree.part,
  });
  const wanted = tree.placeholders === "inherit" ? placeholderOf(shape) : undefined;
  const own = level(shape, tree.part);
  if (!wanted) return [own];
  const onLayout = matchPlaceholder(layout, wanted, true);
  const onMaster = matchPlaceholder(master, placeholderOf(onLayout) ?? wanted, false);
  return [own, level(onLayout, layout), level(onMaster, master)];
}

function place(frame: Frame, candidates: readonly (XmlNode | undefined)[]): Placement | null {
  const having = (name: string): XmlNode | undefined => candidates.find((entry) => child(entry, name));
  const node = having("off");
  if (!node || !having("ext")) return null;
  const read = (corner: string, size: string): Rect => {
    const [from, extent] = [corner, size].map((name) => child(having(name), name));
    return {
      x: num(from, "x") / EMU_PER_PT,
      y: num(from, "y") / EMU_PER_PT,
      w: num(extent, "cx") / EMU_PER_PT,
      h: num(extent, "cy") / EMU_PER_PT,
    };
  };
  const box = read("off", "ext");
  const rot = num(node, "rot");
  const eighths = Math.floor((((rot / FULL_TURN) % 1) + 1) * 8 + 1) % 4;
  const [across, down] = eighths > 1 ? [frame.sy, frame.sx] : [frame.sx, frame.sy];
  const w = box.w * across;
  const h = box.h * down;
  return {
    x: frame.x + (box.x + box.w / 2) * frame.sx - w / 2,
    y: frame.y + (box.y + box.h / 2) * frame.sy - h / 2,
    w,
    h,
    rot,
    flipH: flag(node, "flipH"),
    flipV: flag(node, "flipV"),
    inner: read("chOff", "chExt"),
  };
}

function turn({ page }: SlideContext, box: Rect, rot: number, flipH: boolean, flipV: boolean): void {
  const angle = (rot / FULL_TURN) * Math.PI * 2;
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  const [a, b] = flipH ? [-cos, -sin] : [cos, sin];
  const [c, d] = flipV ? [sin, -cos] : [-sin, cos];
  const [x, y] = [box.x + box.w / 2, box.y + box.h / 2];
  page.transform([a, b, c, d, x - a * x - c * y, y - b * x - d * y]);
}

async function turned(ctx: SlideContext, at: Placement, draw: () => Promise<void>): Promise<void> {
  if (!at.rot && !at.flipH && !at.flipV) return draw();
  ctx.page.save();
  turn(ctx, at, at.rot, at.flipH, at.flipV);
  await draw();
  ctx.page.restore();
}

function resolveFill(ctx: SlideContext, levels: readonly Level[], box: Rect, reference: string, groupFill?: XmlNode): Fill | null {
  for (const { spPr, style, part } of levels) {
    const own = findFill(spPr);
    const { node, color } = own ? { node: own, color: undefined } : styleFill(child(style, reference), ctx.theme);
    if (node?.name === "blipFill") return { paint: null, blip: node, part: own ? part : (ctx.themePart ?? part), color };
    if (node) return { paint: resolvePaint(node, box, ctx.theme, color, groupFill), part };
  }
  return null;
}

const painted = (fill: Fill | null): fill is Fill => Boolean(fill?.paint || fill?.blip);

async function drawFill(ctx: SlideContext, fill: Fill, paths: readonly SubPath[], box: Rect, clip: boolean): Promise<void> {
  const faces = paths.filter((face) => face.fill !== "none");
  if (fill.blip) {
    const areas = clip ? faces.map((face) => face.path) : undefined;
    await drawBlipFill({ ...ctx, part: fill.part }, fill.blip, box, areas, fill.color);
  } else if (fill.paint) {
    for (const face of faces) ctx.page.fill(face.path, shadePaint(fill.paint, face.fill));
  }
}

function drawLine({ page }: SlideContext, paths: readonly SubPath[], { paint, style, head, tail }: Line): void {
  const strokes = paths.filter(({ stroke }) => stroke).map((face) => face.path);
  const open = head || tail ? [...strokes].reverse().find(pathEnds) : undefined;
  const ends = open && pathEnds(open);
  const heads = ends ? [arrowHead(head, ends[0], style.width), arrowHead(tail, ends[1], style.width)] : [];
  for (const line of strokes) {
    page.stroke(line === open ? trimPathEnds(line, heads[0]?.trim ?? 0, heads[1]?.trim ?? 0) : line, paint, style);
  }
  for (const arrow of heads) {
    if (arrow?.filled) page.fill(arrow.path, paint);
    else if (arrow) page.stroke(arrow.path, paint, { ...style, cap: "round", dash: [] });
  }
}

function drawShadow(ctx: SlideContext, levels: readonly Level[], geometry: XmlNode | undefined, at: Placement, lineWidth = 0): void {
  const { page, theme } = ctx;
  const level = levels.find(({ spPr, style }) => child(spPr, "effectLst") || num(child(style, "effectRef"), "idx"));
  const reference = child(level?.style, "effectRef");
  const effects = child(level?.spPr, "effectLst") ?? child(theme.format.effects[num(reference, "idx") - 1], "effectLst");
  const shadow = child(effects, "outerShdw");
  const color = theme.color(shadow, theme.color(reference) ?? undefined);
  if (!shadow || !color || parsePercent(shadow.attrs.sy, 1) < 0.9) return;
  const angle = (num(shadow, "dir") / FULL_TURN) * Math.PI * 2;
  const distance = num(shadow, "dist") / EMU_PER_PT;
  const blur = num(shadow, "blurRad") / EMU_PER_PT;
  const steps = blur < 0.5 ? [0] : [blur / 3, 0, -blur / 3];
  const paint: Paint = { kind: "solid", color: { ...color, a: 1 - (1 - color.a) ** (1 / steps.length) } };
  const moves = [
    () => page.transform([1, 0, 0, 1, Math.cos(angle) * distance, Math.sin(angle) * distance]),
    () => turn(ctx, at, at.rot, at.flipH, at.flipV),
  ];
  page.save();
  for (const move of flag(shadow, "rotWithShape", true) ? moves.reverse() : moves) move();
  for (const spread of steps) {
    const step = spread + lineWidth / 2;
    const box = { x: at.x - step, y: at.y - step, w: at.w + 2 * step, h: at.h + 2 * step };
    if (box.w <= 0 || box.h <= 0) continue;
    for (const { path: outline, fill } of shapePaths(geometry, box).paths) if (fill !== "none") page.fill(outline, paint);
  }
  page.restore();
}

const drawScope = (ctx: SlideContext, part: Part, groupFill?: XmlNode): DrawScope => ({
  ...ctx,
  part,
  paint: (parent, box, placeholder) => resolvePaint(parent, box, ctx.theme, placeholder, groupFill),
  line: (node, box, placeholder) => resolveLine(node, box, ctx.theme, placeholder),
});

function drawBody(ctx: SlideContext, tree: Tree, levels: readonly Level[], at: Placement, { textRect }: ShapeGeometry): void {
  const [{ node: shape }, onLayout, onMaster] = levels as [Level, Level?, Level?];
  const body = child(shape, "txBody");
  if (!body) return;
  const own = place(tree.frame, [child(shape, "txXfrm")]);
  const box = own ?? {
    x: at.flipH ? 2 * at.x + at.w - textRect.x - textRect.w : textRect.x,
    y: at.flipV ? 2 * at.y + at.h - textRect.y - textRect.h : textRect.y,
    w: textRect.w,
    h: textRect.h,
  };
  const inherited = [onMaster, onLayout].map((level) => child(level?.node, "txBody"));
  const type = onLayout && parentType(placeholderOf(shape)?.attrs.type ?? typeOf(placeholderOf(onLayout.node)));
  const special = type === "title" || type === "body" ? `${type}Style` : "";
  const masterStyles = child(ctx.master?.root, "txStyles");
  const masterStyle = child(masterStyles, special || "otherStyle");
  const bodyProperties = present([...inherited, body].map((entry) => child(entry, "bodyPr")));
  const rot = bodyProperties.some((entry) => flag(entry, "upright")) ? 0 : (at.rot + (own?.rot ?? 0)) % FULL_TURN;
  const moved = rot || tree.flipH || tree.flipV;
  if (moved) {
    ctx.page.save();
    turn(ctx, box, rot, tree.flipH, tree.flipV);
  }
  ctx.renderers.drawText(drawScope(ctx, tree.part, tree.groupFill), {
    body,
    box: { x: box.x, y: box.y, w: box.w, h: box.h },
    styles: present([
      special && masterStyle ? undefined : child(ctx.presentation.root, "defaultTextStyle"),
      masterStyle,
      ...[...inherited, body].map((entry) => child(entry, "lstStyle")),
    ]),
    bodyProperties,
    defaultColor: ctx.theme.color(present(levels.map(({ style }) => child(style, "fontRef")))[0]) ?? undefined,
  });
  if (moved) ctx.page.restore();
}

async function drawShape(ctx: SlideContext, tree: Tree, shape: XmlNode): Promise<void> {
  const levels = readLevels(ctx, tree, shape);
  const at = place(tree.frame, levels.map(({ spPr }) => child(spPr, "xfrm")));
  if (!at || (!at.w && !at.h)) return;
  const box: Rect = { x: at.x, y: at.y, w: at.w, h: at.h };
  const shaped = levels.find(({ spPr }) => child(spPr, "custGeom") || child(spPr, "prstGeom"))?.spPr;
  const outline = shaped ?? (shape.name === "cxnSp" ? CONNECTOR : undefined);
  const geometry = shapePaths(outline, box);
  const plain = !child(outline, "custGeom") && (child(outline, "prstGeom")?.attrs.prst ?? "rect") === "rect";

  const blip = child(shape, "blipFill");
  const fills = [
    resolveFill(ctx, levels, box, "fillRef", tree.groupFill),
    blip ? { paint: null, blip, part: tree.part } : null,
  ].filter(painted);
  const lined = levels.find(({ spPr, style }) => child(spPr, "ln") || num(child(style, "lnRef"), "idx"));
  const line = resolveLine(child(lined?.spPr, "ln"), box, ctx.theme, undefined, child(lined?.style, "lnRef"));

  if (fills.length) drawShadow(ctx, levels, outline, at, line?.style.width);
  if (fills.length || line) {
    await turned(ctx, at, async () => {
      for (const fill of fills) await drawFill(ctx, fill, geometry.paths, box, !plain);
      if (line) drawLine(ctx, geometry.paths, line);
    });
  }

  const link = child(child(nonVisual(shape), "cNvPr"), "hlinkClick")?.attrs["r:id"];
  const target = link && tree.part.target(link);
  if (target && LINK.test(target)) ctx.page.link(box, target);
  drawBody(ctx, tree, levels, at, geometry);
}

function diagramPart({ pack }: SlideContext, part: Part, ids: XmlNode): Part | null {
  const data = openPart(pack, part.target(ids.attrs["r:dm"] ?? ""));
  const drawing = findDeep(child(data?.root, "extLst"), "dataModelExt")?.attrs.relId;
  return openPart(pack, part.target(drawing ?? "")) ?? openPart(pack, part.targetOfType("diagramDrawing"));
}

function oldPreview({ pack }: SlideContext, part: Part, object: XmlNode | undefined): { blip: XmlNode; part: Part } | null {
  const drawing = object && openPart(pack, part.targetOfType("vmlDrawing"));
  const shape = drawing?.root.children.find(({ attrs }) => (attrs["o:spid"] ?? attrs.id) === object?.attrs.spid);
  const picture = child(shape, "imagedata")?.attrs["o:relid"];
  if (!drawing || !picture) return null;
  const blip: XmlNode = { name: "blip", attrs: { "r:embed": picture }, children: [], text: "" };
  return { blip: { name: "blipFill", attrs: {}, children: [blip], text: "" }, part: drawing };
}

async function drawFrame(ctx: SlideContext, tree: Tree, node: XmlNode): Promise<void> {
  const levels = readLevels(ctx, tree, node);
  const at = place(tree.frame, [child(node, "xfrm"), ...levels.map(({ spPr }) => child(spPr, "xfrm"))]);
  const data = path(node, "graphic", "graphicData");
  if (!at || at.w <= 0 || at.h <= 0 || !data) return;
  const box: Rect = { x: at.x, y: at.y, w: at.w, h: at.h };
  const content = { ...data, children: shapesIn(data) };
  const [table, chart, ids] = ["tbl", "chart", "relIds"].map((name) => child(content, name));
  const { drawTable, drawChart, drawText } = ctx.renderers;
  await turned(ctx, at, async () => {
    if (table) {
      const styles = [
        child(ctx.presentation.root, "defaultTextStyle"),
        path(ctx.master?.root, "txStyles", "otherStyle"),
      ];
      drawTable(drawScope(ctx, tree.part), table, box, present(styles), drawText);
    } else if (chart) {
      const part = openPart(ctx.pack, tree.part.target(chart.attrs["r:id"] ?? ""));
      if (part) drawChart(drawScope(ctx, tree.part), part, box);
    } else if (ids) {
      const part = tree.placeholders === "none" ? null : diagramPart(ctx, tree.part, ids);
      const { sx, sy } = tree.frame;
      const inner: Tree = { part: part ?? tree.part, placeholders: "none", flipH: false, flipV: false, frame: { x: at.x, y: at.y, sx, sy } };
      if (part) await drawTree(ctx, inner, child(part.root, "spTree"));
      else ctx.warn("Skipped SmartArt diagram without pre-laid-out drawing.");
    } else {
      const blip = child(findDeep(content, "pic"), "blipFill");
      const preview = blip ? { blip, part: tree.part } : oldPreview(ctx, tree.part, child(content, "oleObj"));
      if (preview) await drawBlipFill({ ...ctx, part: preview.part }, preview.blip, box);
      else ctx.warn("Skipped an embedded object without a preview picture.");
    }
  });
}

async function drawGroup(ctx: SlideContext, tree: Tree, group: XmlNode): Promise<void> {
  const properties = child(group, "grpSpPr");
  const at = place(tree.frame, [child(properties, "xfrm")]);
  if (!at) return drawTree(ctx, tree, group);
  const { inner } = at;
  const sx = inner.w ? at.w / inner.w : 1;
  const sy = inner.h ? at.h / inner.h : 1;
  const fill = findFill(properties);
  await turned(ctx, at, () =>
    drawTree(
      ctx,
      {
        ...tree,
        groupFill: fill && fill.name !== "grpFill" ? fill : tree.groupFill,
        flipH: tree.flipH !== at.flipH,
        flipV: tree.flipV !== at.flipV,
        frame: { x: at.x - inner.x * sx, y: at.y - inner.y * sy, sx, sy },
      },
      group,
    ),
  );
}

async function attempt({ page, warn }: SlideContext, draw: () => Promise<void>): Promise<void> {
  const { depth } = page;
  try {
    await draw();
  } catch (error) {
    if (error instanceof PptxExportError) throw error;
    page.restore(depth);
    warn("Skipped an object that could not be read.");
  }
}

async function drawTree(ctx: SlideContext, tree: Tree, container: XmlNode | undefined): Promise<void> {
  for (const node of shapesIn(container)) {
    if (tree.placeholders === "skip" && placeholderOf(node)) continue;
    const draw = /^(sp|cxnSp|pic)$/.test(node.name) ? drawShape : node.name === "grpSp" ? drawGroup : node.name === "graphicFrame" ? drawFrame : null;
    if (draw) await attempt(ctx, () => draw(ctx, tree, node));
  }
}

async function drawSlide(ctx: SlideContext, box: Rect): Promise<void> {
  const { slide, layout, master } = ctx;
  const parts = [slide, layout, master].filter((part): part is Part => part !== null);
  const backgrounds = parts.map((part): Level => {
    const node = path(part.root, "cSld", "bg");
    return { node, spPr: child(node, "bgPr"), style: node, part };
  });
  const fill = resolveFill(ctx, backgrounds, box, "bgRef");
  const paths: readonly SubPath[] = [{ path: rectPath(box), fill: "norm", stroke: false }];
  await attempt(ctx, () => drawFill(ctx, painted(fill) ? fill : { paint: WHITE, part: slide }, paths, box, false));

  const covers = parts.findIndex((part) => !flag(part.root, "showMasterSp", true));
  for (const part of (covers < 0 ? parts : parts.slice(0, covers + 1)).reverse()) {
    const placeholders = part === slide ? "inherit" : "skip";
    const tree: Tree = { part, placeholders, flipH: false, flipV: false, frame: { x: 0, y: 0, sx: 1, sy: 1 } };
    await attempt(ctx, () => drawTree(ctx, tree, shapeTree(part)));
  }
}

export async function convertWith(
  bytes: Uint8Array,
  deps: ConvertDeps,
  host: ConvertHost = {},
  onSlide?: (done: number, total: number) => void,
): Promise<ConvertResult> {
  const pack = openPackage(bytes);
  const related = (part: Part | null, type: string): Part | null => openPart(pack, part?.targetOfType(type));
  const presentation = related(pack.part(""), "officeDocument") ?? pack.part("ppt/presentation.xml");
  if (presentation?.root.name !== "presentation") {
    throw new PptxExportError("corrupt", "The PowerPoint file is missing presentation.xml.");
  }
  const { root } = presentation;
  const size = child(root, "sldSz");
  const side = (name: string, usual: number): number => {
    const length = num(size, name) / EMU_PER_PT;
    return length > 0 ? Math.min(MOST_POINTS, Math.max(LEAST_POINTS, length)) : usual;
  };
  const box: Rect = { x: 0, y: 0, w: side("cx", 720), h: side("cy", 540) };
  const listed = all(child(root, "sldIdLst"), "sldId").flatMap(
    ({ attrs }) => openPart(pack, presentation.target(attrs["r:id"] ?? "")) ?? [],
  );
  const slides = [...new Set(listed)]
    .map((slide, i) => ({ slide, slideNumber: num(root, "firstSlideNum", 1) + i }))
    .filter(({ slide }) => flag(slide.root, "show", true));

  const pdf = deps.createPdf();
  const fonts = deps.createFontBook();
  const warnings = new Set<string>();
  const images: PictureCache = new Map();
  const themes = new Map<Part | null, ThemeData>();
  let lastPause = Date.now();

  for (const [i, { slide, slideNumber }] of slides.entries()) {
    const layout = related(slide, "slideLayout");
    const master = related(layout, "slideMaster");
    const themePart = related(master, "theme") ?? related(presentation, "theme");
    let theme = themes.get(master) ?? createTheme(themePart, child(master?.root, "clrMap"));
    themes.set(master, theme);
    for (const part of [layout, slide]) {
      theme = createTheme(related(part, "themeOverride"), child(part?.root, "clrMapOvr"), theme);
    }
    const page = pdf.addPage(box.w, box.h);
    const warn = (message: string): void => void warnings.add(message);
    await drawSlide(
      { page, pdf, fonts, host, pack, presentation, slide, layout, master, themePart, theme, slideNumber, images, renderers: deps, warn },
      box,
    );
    onSlide?.(i + 1, slides.length);
    if (host.pause && i + 1 < slides.length && Date.now() - lastPause > PAUSE_INTERVAL_MS) {
      await host.pause();
      lastPause = Date.now();
    }
  }
  return { pdf: pdf.finish(), slides: slides.length, warnings: [...warnings] };
}
