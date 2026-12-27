import type { DrawScope, DrawText, FontFace, Matrix, Path, PathCommand, PdfBuilder, PdfImage, Rect, Rgba, ThemeScope, XmlNode } from "./types";
import { all, child, flag, num } from "./xml";

const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 };
const HLINK: XmlNode = { name: "solidFill", attrs: {}, text: "", children: [{ name: "schemeClr", attrs: { val: "hlink" }, children: [], text: "" }] };
const HLINK_FALLBACK: Rgba = { r: 5 / 255, g: 99 / 255, b: 193 / 255, a: 1 };
const LINE = 1.2;
const DROP = 0.2;
const KERNING = -0.0024;
const NO_START = new Set(".,;:!?)]}\u3001\u3002\u3009\u300b\u300d\u300f\u3011\u3015\u3017\u3019\u30fb\u30fc\u3005\u3041\u3043\u3045\u3047\u3049\u3063\u3083\u3085\u3087\u30a1\u30a3\u30a5\u30a7\u30a9\u30c3\u30e3\u30e5\u30e7\uff01\uff09\uff0c\uff0e\uff1a\uff1b\uff1f\uff3d\uff5d");
const NO_END = new Set("([{\u3008\u300a\u300c\u300e\u3010\u3014\u3016\u3018\uff08\uff3b\uff5b");
const SPACE = /^[ \u2000-\u200a\u3000]/;
const HYPHEN = /^[-\xad\u2010\u2013\u2014]/;
const CJK = /^[\u2e80-\u2fdf\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/;
const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;
const BIDI = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]+|(?:(?![\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc])[\p{L}\p{M}])+|\p{N}+(?:[.,:/]\p{N}+)*|[()[\]{}]|[^\p{L}\p{M}\p{N}()[\]{}]+/gu;

const pairs = (list: string): Map<string, string> => new Map(list.match(/../gu)?.map((pair) => [pair[0]!, pair.slice(1)]));
const SYMBOLS: Record<string, Map<string, string>> = {
  symbol: pairs("-\u2013A\u0391B\u0392C\u03a7D\u0394E\u0395F\u03a6G\u0393H\u0397I\u0399K\u039aL\u039bM\u039cN\u039dO\u039fP\u03a0Q\u0398R\u03a1S\u03a3T\u03a4U\u03a5W\u03a9X\u039eY\u03a8Z\u0396a\u03b1b\u03b2c\u03c7d\u03b4e\u03b5f\u03c6g\u03b3h\u03b7i\u03b9k\u03bal\u03bbm\u03bcn\u03bdo\u03bfp\u03c0q\u03b8r\u03c1s\u03c3t\u03c4u\u03c5w\u03c9x\u03bey\u03c8z\u03b6\xa3\u2264\xa5\u221e\xa7\u2663\xa8\u2666\xa9\u2665\xaa\u2660\xab\u2194\xac\u2190\xad\u2191\xae\u2192\xaf\u2193\xb0\xb0\xb1\xb1\xb3\u2265\xb4\xd7\xb7\u2022\xb8\xf7\xb9\u2260\xbb\u2248\xd6\u221a\xdc\u21d0\xde\u21d2"),
  wingdings: pairs("!\u270f\"\u2702J\u263aL\u2639l\u25cfm\u25cbn\u25a0o\u25a1p\u25a1q\u2751r\u2751s\u25c6t\u25c6u\u25c6v\u2756w\u25c6\x9f\u2022\xa1\u25cb\xa2\u25cf\xa7\u25aa\xa8\u25a1\xab\u2605\xb7\u2022\xd8\u27a2\xdf\u2190\xe0\u2192\xe1\u2191\xe2\u2193\xe3\u2196\xe4\u2197\xe5\u2199\xe6\u2198\xe8\u2192\xf0\u2192\xfa\u25aa\xfb\u2717\xfc\u2713\xfd\u2612\xfe\u2611"),
  "wingdings 2": pairs("P\u2713Q\u2717\x96\u25cb\x97\u25cf\x98\u25cf\x9b\u25cf\xa0\u25a1\xa1\u25a0\xa2\u25aa\xa3\u25aa\xae\u25c6\xc9\u2022\xce\u2022\xd0\u25aa\xd2\u2022\xd7\u2022"),
  "wingdings 3": pairs("p\u25b2q\u25bct\u25c0u\u25b6}\u25b8\xad\u25b8"),
  webdings: pairs("3\u25c04\u25b65\u25b26\u25bca\u2713c\u25a1g\u25a0n\u25cfr\u2717"),
};
SYMBOLS.starsymbol = SYMBOLS.symbol!;
const SHAPES = new Map("\u27a2880866823608063036 175966383338|\u2756824172555841442758 5954734059264540 4136552241082722 2354374023260940|\u2751800868606860160816 1363556355211321 646270627006160616126412|\u271380083416403024667272683206|\u271774106216683644586864624337641258063630160610122937|\u2605844272504776475532630742222107293208473447|\u25b858106248361010|\u25b680087072360802|\u25c080727008367202|\u25c6824172773641000536|\u21d2980448664872430443 0430723066250425 586492365809541380365460".split("|").map((shape) => [shape[0]!, shape.slice(1)]));

interface Spacing { points: boolean; value: number }
interface TabStop { at: number; align: string }
interface Run {
  sz: number; b: boolean; i: boolean; u: string; strike: string; cap: string; base: number; spc: number;
  color: Rgba | null; mark: Rgba | null; latin?: string; ea?: string; cs?: string; sym?: string; url?: string; link?: boolean;
}
interface Para {
  algn?: string; marL: number; marR: number; indent: number; tab: number; rtl: boolean;
  line?: Spacing; before?: Spacing; after?: Spacing; tabs: TabStop[]; run: Run;
  bullet: string; mark: string; blip?: XmlNode; start: number; buFont?: string; buPct: number; buPts: number; buColor: Rgba | null;
}
interface Look { run: Run; face: FontFace; family: string; source: "font" | "shape" | "host"; sz: number; line: number; shift: number; track: number; color: Rgba }
interface Piece { t: string; w: number; space: boolean; look: Look; picture?: Drawn }
interface Group { ps: Piece[]; w: number; kind: "word" | "space" | "tab" | "break"; sz: number }
interface Line {
  ps: Piece[]; x: number; avail: number; w: number; para: Para; justify: boolean; bullet: Piece[]; bulletX: number;
  asc: number; desc: number; h: number; sz: number; before: number; after: number;
}
interface Drawn { adv: number; w: number; h: number; asc: number; image: PdfImage | null }

const UNITS: Record<string, number> = { pt: 1, in: 72, pc: 12, pi: 12, cm: 72 / 2.54, mm: 72 / 25.4 };
const length = (node: XmlNode | undefined, attribute: string, fallback: number, per = 12700): number => {
  const raw = node?.attrs[attribute];
  if (raw === undefined) return fallback;
  const plain = Number(raw);
  const value = Number.isFinite(plain) ? plain / per : Number(raw.slice(0, -2)) * (UNITS[raw.slice(-2)] ?? NaN);
  return Number.isFinite(value) ? value : fallback;
};
const percent = (node: XmlNode | undefined, attribute: string, fallback: number): number => {
  const raw = node?.attrs[attribute];
  const value = raw?.endsWith("%") ? Number(raw.slice(0, -1)) / 100 : Number(raw) / 100000;
  return Number.isFinite(value) ? value : fallback;
};
const spacing = (node: XmlNode): Spacing => {
  const points = child(node, "spcPts");
  return points ? { points: true, value: length(points, "val", 0, 100) } : { points: false, value: percent(child(node, "spcPct"), "val", 1) };
};

const applyRun = (run: Run, node: XmlNode | undefined, theme: ThemeScope, part?: DrawScope["part"]): Run => {
  if (!node) return run;
  const a = node.attrs;
  run.sz = length(node, "sz", run.sz, 100);
  run.b = flag(node, "b", run.b);
  run.i = flag(node, "i", run.i);
  run.u = a.u ?? run.u;
  run.strike = a.strike ?? run.strike;
  run.cap = a.cap ?? run.cap;
  run.base = percent(node, "baseline", run.base);
  run.spc = length(node, "spc", run.spc, 100);
  let filled = false;
  let edge: Rgba | null = null;
  for (const entry of node.children) {
    const { name, attrs } = entry;
    if (name === "latin" || name === "ea" || name === "cs" || name === "sym") run[name] = attrs.typeface || run[name];
    else if (name === "ln") edge = theme.color(child(entry, "solidFill"));
    else if (name === "noFill") run.color = edge ?? { ...BLACK, a: 0 };
    else if (name === "solidFill") run.color = theme.color(entry) ?? run.color;
    else if (name === "gradFill") {
      const first = all(child(entry, "gsLst"), "gs").sort((x, y) => percent(x, "pos", 0) - percent(y, "pos", 0))[0];
      run.color = (first && theme.color(first)) ?? run.color;
    } else if (name === "highlight") run.mark = theme.color(entry) ?? run.mark;
    else if (name === "hlinkClick") {
      run.link = true;
      if (!a.u) run.u = "sng";
      const id = attrs["r:id"];
      const url = part && id && !attrs.action?.startsWith("ppaction://") ? part.target(id) : null;
      if (url && /^(?:https?|mailto|ftp):/i.test(url)) run.url = url;
    }
    filled ||= name.endsWith("Fill");
  }
  if (run.link && !filled) run.color = theme.color(HLINK) ?? HLINK_FALLBACK;
  return run;
};

const applyPara = (base: Para, node: XmlNode | undefined, theme: ThemeScope): Para => {
  if (!node) return base;
  const p = { ...base };
  p.algn = node.attrs.algn ?? p.algn;
  p.marL = length(node, "marL", p.marL);
  p.marR = length(node, "marR", p.marR);
  p.indent = length(node, "indent", p.indent);
  p.tab = length(node, "defTabSz", p.tab);
  p.rtl = flag(node, "rtl", p.rtl);
  for (const entry of node.children) {
    const { name, attrs } = entry;
    if (name === "lnSpc") p.line = spacing(entry);
    else if (name === "spcBef") p.before = spacing(entry);
    else if (name === "spcAft") p.after = spacing(entry);
    else if (name === "tabLst") p.tabs = all(entry, "tab").map((tab) => ({ at: length(tab, "pos", 0), align: tab.attrs.algn ?? "l" })).sort((x, y) => x.at - y.at);
    else if (name === "buNone" || name === "buChar" || name === "buAutoNum" || name === "buBlip") {
      p.bullet = name;
      p.mark = attrs.char ?? attrs.type ?? "";
      p.blip = child(entry, "blip");
      p.start = Math.max(1, Math.floor(num(entry, "startAt", 1)));
    } else if (name === "buFont" || name === "buFontTx") p.buFont = attrs.typeface;
    else if (name === "buSzPct" || name === "buSzPts" || name === "buSzTx") {
      p.buPct = name === "buSzPct" ? percent(entry, "val", 1) : 1;
      p.buPts = name === "buSzPts" ? length(entry, "val", 0, 100) : 0;
    } else if (name === "buClr") p.buColor = theme.color(entry) ?? p.buColor;
    else if (name === "buClrTx") p.buColor = null;
    else if (name === "defRPr") p.run = applyRun({ ...p.run }, entry, theme);
  }
  return p;
};

const roots = new WeakMap<ThemeScope, Para>();
const derived = new WeakMap<Para, WeakMap<XmlNode, (Para | undefined)[]>>();
const rootPara = (theme: ThemeScope): Para => {
  let root = roots.get(theme);
  if (!root) {
    root = {
      marL: 0, marR: 0, indent: 0, tab: 72, rtl: false, tabs: [], bullet: "buNone", mark: "", start: 1, buPct: 1, buPts: 0, buColor: null,
      run: { sz: 18, b: false, i: false, u: "none", strike: "noStrike", cap: "none", base: 0, spc: 0, color: null, mark: null },
    };
    roots.set(theme, root);
  }
  return root;
};
const derive = (base: Para, list: XmlNode, level: number, theme: ThemeScope): Para => {
  let byList = derived.get(base);
  if (!byList) derived.set(base, (byList = new WeakMap<XmlNode, (Para | undefined)[]>()));
  let levels = byList.get(list);
  if (!levels) byList.set(list, (levels = []));
  return (levels[level] ??= applyPara(applyPara(base, child(list, "defPPr"), theme), child(list, `lvl${level + 1}pPr`), theme));
};

const readBody = (nodes: readonly (XmlNode | undefined)[]) => {
  const body = { l: 7.2, r: 7.2, t: 3.6, b: 3.6, anchor: "t", center: false, wrap: true, vert: "horz", cols: 1, gap: 0, scale: 1, cut: 0, edges: false };
  for (const node of nodes) {
    if (!node) continue;
    const a = node.attrs;
    body.l = length(node, "lIns", body.l);
    body.r = length(node, "rIns", body.r);
    body.t = length(node, "tIns", body.t);
    body.b = length(node, "bIns", body.b);
    body.anchor = a.anchor ?? body.anchor;
    body.center = flag(node, "anchorCtr", body.center);
    if (a.wrap) body.wrap = a.wrap !== "none";
    body.vert = a.vert ?? body.vert;
    body.cols = Math.max(1, Math.min(16, Math.floor(num(node, "numCol", body.cols))));
    body.gap = Math.max(0, length(node, "spcCol", body.gap));
    body.edges = flag(node, "spcFirstLastPara", body.edges);
    for (const entry of node.children) {
      if (!/^(?:no|sp|norm)Auto[fF]it$/.test(entry.name)) continue;
      body.scale = percent(entry, "fontScale", 1);
      body.cut = percent(entry, "lnSpcReduction", 0);
    }
  }
  return body;
};

const symbolTable = (font: string | undefined): Map<string, string> | undefined => SYMBOLS[font?.trim().toLowerCase() ?? ""];
const mapSymbols = (text: string, font: string, symbolFont: string | undefined, bullet: boolean): string => {
  const table = symbolTable(font);
  if (!table && !/[\uf020-\uf0ff]/.test(text)) return text;
  const coded = symbolTable(symbolFont) ?? table;
  return text.replace(/[!-\xff\uf020-\uf0ff]/g, (c) => {
    if (c < "\uf000") return table?.get(c) ?? (table && bullet ? "\u2022" : c);
    const code = String.fromCharCode(c.charCodeAt(0) - 0xf000);
    return (coded ? coded.get(code) : SYMBOLS.wingdings!.get(code) ?? SYMBOLS.symbol!.get(code)) ?? (bullet ? "\u2022" : code === " " ? code : c);
  });
};

const ROMAN: readonly [number, string][] = [[1000, "m"], [900, "cm"], [500, "d"], [400, "cd"], [100, "c"], [90, "xc"], [50, "l"], [40, "xl"], [10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]];
const autoNumber = (n: number, type: string): string => {
  const [, scheme = type, style = "Period"] = /^(.*?)(ParenBoth|ParenR|Period|Plain|Minus)?$/.exec(type) ?? [];
  let v = String(n);
  if (scheme.startsWith("alpha")) v = String.fromCharCode(97 + ((n - 1) % 26)).repeat((Math.floor((n - 1) / 26) % 30) + 1);
  else if (scheme.startsWith("roman") && n < 4000) {
    v = "";
    let rest = n;
    for (const [value, sign] of ROMAN) for (; rest >= value; rest -= value) v += sign;
  } else if (scheme === "arabicDb") v = v.replace(/\d/g, (d) => String.fromCharCode(0xff10 + Number(d)));
  else if (scheme === "circleNumDb" && n <= 20) v = String.fromCharCode(0x245f + n);
  else if (scheme === "circleNumWdBlack") v = String.fromCharCode(0x2776 + ((n - 1) % 10));
  else if (scheme === "circleNumWdWhite") v = String.fromCharCode(0x2780 + ((n - 1) % 10));
  else if (scheme.startsWith("ea1")) v = v.replace(/\d/g, (d) => "\u3007\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u4e03\u516b\u4e5d"[Number(d)]!);
  if (scheme.endsWith("Uc")) v = v.toUpperCase();
  return style === "Plain" ? v : style === "ParenR" ? `${v})` : style === "ParenBoth" ? `(${v})` : style === "Minus" ? `${v}-` : `${v}${/Db$/.test(scheme) && !scheme.startsWith("circle") ? "\uff0e" : "."}`;
};

const canBreak = (before: string, after: string): boolean =>
  !NO_START.has(after) && !NO_END.has(before) && (CJK.test(before) || CJK.test(after) || (HYPHEN.test(before) && !HYPHEN.test(after)));

const drawnTexts = new WeakMap<PdfBuilder, Map<string, Drawn | null>>();
const drawnCache = (pdf: PdfBuilder): Map<string, Drawn | null> => {
  let cache = drawnTexts.get(pdf);
  if (!cache) drawnTexts.set(pdf, (cache = new Map<string, Drawn | null>()));
  return cache;
};
const drawnText = (scope: DrawScope, look: Look, text: string, paint: boolean): Drawn | null => {
  const cache = drawnCache(scope.pdf);
  const { host } = scope;
  const { color, run, family, sz } = look;
  const key = [paint || !host.textAdvance, family, sz, run.b, run.i, color.r, color.g, color.b, text].join("\0");
  let hit = cache.get(key);
  if (hit !== undefined) return hit;
  if (!paint && host.textAdvance) hit = { adv: host.textAdvance(text, family, sz, run.b, run.i), w: 0, h: 0, asc: 0, image: null };
  else {
    const made = host.rasterText?.(text, family, sz, run.b, run.i, { ...color, a: 1 });
    const scale = made?.scale || 1;
    hit = made ? { adv: made.advance, w: made.width / scale, h: made.height / scale, asc: made.ascent, image: scope.pdf.addPixels(made.rgba, made.width, made.height) } : null;
  }
  cache.set(key, hit);
  return hit;
};

const holds = (tree: XmlNode, node: XmlNode): boolean => tree === node || tree.children.some((entry) => holds(entry, node));
const picture = (scope: DrawScope, blip: XmlNode, size: number): Drawn | null => {
  const id = blip.attrs["r:embed"];
  let part: DrawScope["part"] | null = scope.part;
  for (const up of ["slideLayout", "slideMaster", ""]) {
    if (!part || holds(part.root, blip)) break;
    const above: string | null = part.targetOfType(up);
    part = above ? scope.pack.part(above) : null;
  }
  const target = id && part?.target(id);
  if (!target) return null;
  const cache = drawnCache(scope.pdf);
  let hit = cache.get(target);
  if (hit === undefined) {
    const bytes = scope.pack.bytes(target);
    const image = bytes && scope.pdf.addImage(bytes);
    cache.set(target, (hit = image ? { adv: 0, w: image.width / image.height, h: 1, asc: 0, image } : null));
  }
  return hit && { ...hit, w: hit.w * size, h: size, asc: size * 0.9 };
};

const widthOf = (scope: DrawScope, look: Look, text: string): number => {
  let w = 0;
  let count = 0;
  for (const c of text) {
    if (look.source === "font") w += look.face.advance(c.codePointAt(0)!);
    else if (look.source === "shape") w += Number(SHAPES.get(c)!.slice(0, 2)) / 100;
    count++;
  }
  return (look.source === "host" ? drawnText(scope, look, text, false)?.adv ?? 0 : w * look.sz) + look.track * count;
};

const placeTabs = (scope: DrawScope, ps: Piece[], from: number, para: Para): number => {
  let pen = from;
  ps.forEach((tab, at) => {
    if (tab.t === "\t") {
      const hang = para.indent < 0 && para.marL > pen + 0.01 ? para.marL : Infinity;
      const stop = para.tabs.find((entry) => entry.at > pen + 0.01 && entry.at <= hang) ?? {
        at: hang < Infinity ? hang : para.tab > 0 ? (Math.floor((pen + 0.01) / para.tab) + 1) * para.tab : pen,
        align: "l",
      };
      let ahead = 0;
      if (stop.align !== "l") {
        for (let i = at + 1; i < ps.length && ps[i]!.t !== "\t"; i++) {
          const dot = stop.align === "dec" ? ps[i]!.t.indexOf(".") : -1;
          ahead += dot < 0 ? ps[i]!.w : widthOf(scope, ps[i]!.look, ps[i]!.t.slice(0, dot));
          if (dot >= 0) break;
        }
      }
      tab.w = Math.max(0, stop.at - pen - ahead * (stop.align === "ctr" ? 0.5 : 1));
    }
    pen += tab.w;
  });
  return pen - from;
};

const shapePath = (text: string, x: number, y: number, sz: number): Path => {
  const path: PathCommand[] = [];
  let left = x;
  for (const c of text) {
    const [advance, ...points] = SHAPES.get(c)!.match(/ |\d\d/g)!;
    let open = false;
    for (let i = 0; i < points.length; i += 2) {
      if (points[i] === " ") {
        path.push(["Z"]);
        open = false;
        i++;
      }
      path.push([open ? "L" : "M", left + (Number(points[i]) * sz) / 100, y - (Number(points[i + 1]) * sz) / 100]);
      open = true;
    }
    path.push(["Z"]);
    left += (Number(advance) * sz) / 100;
  }
  return path;
};

const quad = (m: Matrix | null, { x, y, w, h }: Rect): Rect => {
  if (!m) return { x, y, w, h };
  const [ax, ay, bx, by] = [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5], m[0] * (x + w) + m[2] * (y + h) + m[4], m[1] * (x + w) + m[3] * (y + h) + m[5]];
  return { x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(bx - ax), h: Math.abs(by - ay) };
};

const MIRROR = "()[]{}<>\u00ab\u00bb";
const visualOrder = (scope: DrawScope, ps: Piece[], rtl: boolean): Piece[] => {
  if (!rtl && !ps.some((piece) => RTL.test(piece.t))) return ps;
  const base = rtl ? 1 : 0;
  let strong = base;
  const parts = ps.flatMap((piece) =>
    (piece.t.match(BIDI) ?? []).map((t) => {
      let level = -1;
      if (RTL.test(t)) level = strong = 1;
      else if (/\p{L}/u.test(t)) level = strong = base * 2;
      else if (/\p{N}/u.test(t)) level = strong === 1 ? 2 : strong;
      return { piece: t === piece.t ? piece : { ...piece, t, w: widthOf(scope, piece.look, t) }, level, side: /\p{N}/u.test(t) && strong === 1 ? 1 : level };
    }),
  );
  const opened: typeof parts = [];
  parts.forEach((part, at) => {
    if (part.level >= 0) return;
    const bracket = "([{)]}".indexOf(part.piece.t);
    const opener = bracket > 2 ? opened.pop() : undefined;
    if (bracket >= 0 && bracket < 3) opened.push(part);
    const before = parts[at - 1]?.side ?? base;
    const after = parts.slice(at + 1).find((entry) => entry.level >= 0)?.side ?? base;
    part.level = part.side = opener?.level ?? (before === after ? before : base);
    if (part.level === 1 && part.piece.look.source === "font") {
      const t = [...part.piece.t].reverse().map((c) => MIRROR[MIRROR.indexOf(c) ^ 1] ?? c).join("");
      part.piece = { ...part.piece, t };
    }
  });
  for (const level of [2, 1]) {
    for (let i = 0; i < parts.length; i++) {
      let end = i;
      while (end < parts.length && parts[end]!.level >= level) end++;
      if (end > i) parts.splice(i, end - i, ...parts.slice(i, end).reverse());
      i = end;
    }
  }
  return parts.map((part) => part.piece);
};

const paintPiece = (scope: DrawScope, { t, w, space, look, picture: drawnPicture }: Piece, x: number, baseline: number, line: Line, turn: Matrix | null): void => {
  const { page } = scope;
  const { run, color, sz } = look;
  const y = baseline + look.shift;
  const box = { x, y: baseline - line.asc, w, h: line.asc + line.desc };
  if (run.mark && run.mark.a > 0) page.fill([["M", x, box.y], ["L", x + w, box.y], ["L", x + w, box.y + box.h], ["L", x, box.y + box.h], ["Z"]], { kind: "solid", color: run.mark });
  if (run.url) page.link(quad(turn, box), run.url);
  if (color.a <= 0) return;
  if (drawnPicture?.image) page.image(drawnPicture.image, { x, y: y - drawnPicture.asc, w, h: drawnPicture.h });
  else if (look.source === "font") page.text(look.face, sz, x, y, t, color, look.track || undefined);
  else if (look.source === "shape") page.fill(shapePath(t, x, y, sz), { kind: "solid", color }, true);
  else if (!space) {
    const drawn = drawnText(scope, look, t, true);
    if (drawn?.image) page.image(drawn.image, { x, y: y - drawn.asc, w: drawn.w, h: drawn.h }, color.a < 1 ? color.a : undefined);
  }
  const rule = (at: number, width: number, dash: number[] = []): void =>
    page.stroke([["M", x, at], ["L", x + w, at]], { kind: "solid", color }, { width, cap: "butt", join: "miter", dash });
  if (run.u !== "none" && !(space && run.u === "words")) {
    const thick = Math.max(0.5, sz * (/heavy/i.test(run.u) ? 0.095 : 0.06));
    const at = y + sz * 0.12;
    const dash = run.u.startsWith("dotted") ? [1, 1.5] : run.u.startsWith("dashLong") ? [5, 2] : run.u.startsWith("dash") ? [3, 2] : run.u.startsWith("dotDash") ? [3, 1.5, 1, 1.5] : [];
    rule(at, thick, dash.map((part) => part * thick));
    if (/dbl/i.test(run.u)) rule(at + thick * 2, thick);
  }
  if (run.strike !== "noStrike") {
    const thick = Math.max(0.5, sz * 0.055);
    const at = y - sz * 0.3;
    for (const off of run.strike === "dblStrike" ? [-1.4, 1.4] : [0]) rule(at + off * thick, thick);
  }
};

export const drawText: DrawText = (scope, request, measureOnly = false) => {
  const { theme, fonts, host } = scope;
  const { box, styles } = request;
  const paras = all(request.body, "p");
  const body = readBody([...request.bodyProperties, child(request.body, "bodyPr")]);
  const stacked = body.vert.startsWith("wordArtVert");
  const turn = body.vert === "vert270" ? 3 : !stacked && /vert/i.test(body.vert) ? 1 : 0;
  const [insL, insT, insR, insB] = turn === 1 ? [body.t, body.r, body.b, body.l] : turn ? [body.b, body.l, body.t, body.r] : [body.l, body.t, body.r, body.b];
  const matrix: Matrix | null = turn === 1 ? [0, 1, -1, 0, box.x + box.w, box.y] : turn ? [0, -1, 1, 0, box.x, box.y + box.h] : null;
  const area = turn ? { x: 0, y: 0, w: box.h, h: box.w } : box;
  const width = Math.max(0, area.w - insL - insR);
  const height = Math.max(0, area.h - insT - insB);
  const left = area.x + (insL + insR > area.w ? (insL + area.w - insR) / 2 : insL);
  const top = area.y + (insT + insB > area.h ? (insT + area.h - insB) / 2 : insT);
  const colW = Math.max(0, (width - body.gap * (body.cols - 1)) / body.cols);
  const fit = (sz: number): number => (body.scale === 1 ? sz : Math.round(sz * body.scale));

  const levels: (Para | undefined)[] = [];
  const levelPara = (level: number): Para => {
    const placeholder = styles.some(({ name }) => name === "titleStyle" || name === "bodyStyle");
    let p = rootPara(theme);
    for (const list of styles) if (!placeholder || list.name !== "defaultTextStyle") p = derive(p, list, level, theme);
    if (request.defaultColor || request.forceBold) p = { ...p, run: { ...p.run, color: request.defaultColor ?? p.run.color, b: request.forceBold ?? p.run.b } };
    const own = child(request.body, "lstStyle");
    return own?.children.length ? derive(p, own, level, theme) : p;
  };

  const kerned = (family: string): boolean => ["Calibri", "Cambria"].some((name) => fonts.face(name, false, false) === fonts.face(family, false, false));
  const lookOf = (run: Run, family: string, sz: number): Look => ({
    track: run.spc + (kerned(family) ? KERNING * sz : 0), run, family, face: fonts.face(family, run.b, run.i), source: "font", sz, line: fit(run.sz), shift: -fit(run.sz) * run.base, color: run.color ?? BLACK,
  });

  const splitLooks = (run: Run, text: string, sz: number, bullet = false): [Look, string][] => {
    const font = run.latin ?? run.ea ?? run.cs ?? "+mn-lt";
    const mapped = mapSymbols(text, font, run.sym, bullet);
    const coded = symbolTable(font);
    const latin = lookOf(run, coded ? (coded === SYMBOLS.symbol ? "Times New Roman" : "Arial") : theme.fontFamily(font), sz);
    const others = new Map<string, Look>();
    const other = (family: string, source: Look["source"]): Look => {
      let look = others.get(family + source);
      if (!look) others.set(family + source, (look = { ...lookOf(run, family, sz), source }));
      return look;
    };
    const pick = (c: string): Look | null => {
      const code = c.codePointAt(0)!;
      if (code < 128 && latin.face.has(code)) return latin;
      const typeface = CJK.test(c) ? run.ea : RTL.test(c) ? run.cs : undefined;
      const family = typeface ? theme.fontFamily(typeface) : latin.family;
      for (const name of [family, "Arial"]) if (fonts.face(name, run.b, run.i).has(code)) return name === latin.family ? latin : other(name, "font");
      return SHAPES.has(c) ? other(family, "shape") : host.rasterText ? other(family, "host") : null;
    };
    const out: [Look, string][] = [];
    for (const c of mapped) {
      const look = pick(c);
      const before = out.at(-1);
      if (!look) scope.warn("Skipped characters missing from font without host rasterizer");
      else if (before?.[0] === look) before[1] += c;
      else out.push([look, c]);
    }
    return out;
  };

  const lines: Line[] = [];
  const counters: ({ key: string; n: number } | undefined)[] = [];

  paras.forEach((node, index) => {
    const pPr = child(node, "pPr");
    const level = Math.max(0, Math.min(8, Math.floor(num(pPr, "lvl", 0))));
    const para = applyPara((levels[level] ??= levelPara(level)), pPr, theme);
    const groups: Group[] = [];
    let word: Group | null = null;
    let last = "";
    let first: Run | undefined;

    const single = (kind: Group["kind"], look: Look): void => {
      groups.push({ ps: kind === "tab" ? [{ t: "\t", w: 0, space: false, look }] : [], w: 0, kind, sz: look.line });
      word = null;
      last = "";
    };
    const addText = (look: Look, text: string): void => {
      let from = 0;
      const cut = (at: number): void => {
        if (at <= from) return;
        const t = text.slice(from, at);
        const space = SPACE.test(t);
        const piece = { t, w: widthOf(scope, look, t), space, look };
        if (!word) groups.push((word = { ps: [], w: 0, kind: space ? "space" : "word", sz: 0 }));
        word.ps.push(piece);
        word.w += piece.w;
        from = at;
      };
      for (let i = 0; i < text.length; ) {
        const c = String.fromCodePoint(text.codePointAt(i)!);
        if (last && (SPACE.test(c) !== SPACE.test(last) || (!SPACE.test(c) && (stacked || canBreak(last, c))))) {
          cut(i);
          word = null;
        }
        last = c;
        i += c.length;
      }
      cut(text.length);
    };
    const addRun = (run: Run, text: string): void => {
      first ??= run;
      const sz = fit(run.sz) * (run.base ? 0.66 : 1);
      text.split("\t").forEach((chunk, i) => {
        if (i) single("tab", lookOf(run, theme.fontFamily(run.latin ?? "+mn-lt"), sz));
        const small = run.cap === "small";
        for (const part of small ? chunk.split(/(\p{Ll}+)/u) : [chunk]) {
          const cased = small || run.cap === "all" ? part.toUpperCase() : part;
          for (const [look, t] of splitLooks(run, cased, small && cased !== part ? sz * 0.8 : sz)) addText(look, t);
        }
      });
    };

    let end = para.run;
    for (const entry of node.children) {
      const run = applyRun({ ...para.run }, child(entry, "rPr"), theme, scope.part);
      if (entry.name === "r" || entry.name === "fld") {
        const text = entry.attrs.type === "slidenum" ? String(scope.slideNumber) : child(entry, "t")?.text;
        if (text) addRun(run, text);
      } else if (entry.name === "br") single("break", lookOf(run, theme.fontFamily("+mn-lt"), run.sz));
      else if (entry.name === "endParaRPr") end = applyRun(run, entry, theme);
    }

    let bullet: Piece[] = [];
    if (first || groups.length) {
      counters.length = Math.min(counters.length, level + 1);
      let mark = para.bullet === "buChar" ? para.mark : para.bullet === "buBlip" ? "\u2022" : "";
      if (para.bullet === "buAutoNum") {
        const key = `${para.mark}:${para.start}`;
        const before = counters[level];
        const n = before?.key === key ? before.n + 1 : para.start;
        counters[level] = { key, n };
        mark = autoNumber(n, para.mark);
      } else counters[level] = undefined;
      if (mark) {
        const like = first ?? para.run;
        const run: Run = { ...like, latin: para.buFont ?? like.latin, sym: undefined, i: false, u: "none", strike: "noStrike", base: 0, spc: 0, mark: null, url: undefined, color: para.buColor ?? (like.link ? para.run.color : like.color) };
        const sz = fit(para.buPts || like.sz) * para.buPct;
        const looks = splitLooks(run, mark, sz, true);
        const drawn = para.blip ? picture(scope, para.blip, sz) : null;
        bullet = (looks.length ? looks : splitLooks(run, "\u2022", sz)).map(([look, t]) => ({ t, w: drawn?.w ?? widthOf(scope, look, t), space: false, look, picture: drawn ?? undefined }));
      }
    }

    const bulletX = para.marL + para.indent;
    const bulletW = bullet.reduce((w, piece) => w + piece.w, 0);
    const textX = bullet.length ? Math.max(para.indent < 0 ? para.marL : 0, bulletX + bulletW + Math.max(2, bullet[0]!.look.sz * 0.25)) : bulletX;
    const algn = para.algn ?? (para.rtl ? "r" : "l");
    const own: Line[] = [];
    let ps: Piece[] = [];
    let used = 0;
    let fallback = groups.length ? fit(first?.sz ?? end.sz) : fit(end.sz);
    const startX = (): number => (own.length ? para.marL : textX);
    const room = (): number => Math.max(0, colW - startX() - para.marR);
    const endLine = (final: boolean): void => {
      const x = startX();
      const avail = room();
      const tabbed = ps.some((piece) => piece.t === "\t");
      let w = tabbed ? placeTabs(scope, ps, x, para) : used;
      const sz = ps.reduce((size, piece) => Math.max(size, piece.look.line), 0) || fallback;
      while (ps.at(-1)?.space) w -= ps.pop()!.w;
      const h = para.line?.points ? para.line.value : LINE * sz * Math.max(0.05, para.line?.value ?? 1) * (first ? 1 - body.cut : 1);
      const desc = DROP * (h < LINE * sz - 0.001 ? h : sz);
      own.push({ ps, x, avail, w, para, justify: /^(?:just|dist|thaiDist)/.test(algn) && !final && !tabbed && w < avail, bullet: own.length ? [] : bullet, bulletX, asc: h - desc, desc, h, sz, before: 0, after: 0 });
      ps = [];
      used = 0;
    };
    const add = (piece: Piece): void => {
      ps.push(piece);
      used += piece.w;
    };
    for (const group of groups) {
      if (group.kind === "break") {
        fallback = group.sz;
        endLine(true);
      } else if (group.kind === "tab") {
        add({ ...group.ps[0]! });
        used = placeTabs(scope, ps, startX(), para);
      } else if (group.kind === "space" || !body.wrap || used + group.w <= room() + 0.001) group.ps.forEach(add);
      else {
        if (ps.length) endLine(false);
        if (group.w <= room() + 0.001 || !room()) group.ps.forEach(add);
        else {
          for (const { t, look } of group.ps) {
            for (const c of t) {
              const w = widthOf(scope, look, c);
              if (ps.length && used + w > room() + 0.001) endLine(false);
              add({ t: c, w, space: false, look });
            }
          }
        }
      }
    }
    if (!own.length || ps.length || groups.at(-1)?.kind === "break") endLine(true);
    const gap = (space: Spacing | undefined, line: Line): number => (space ? (space.points ? 1 : line.sz / body.scale) * space.value * (first ? 1 - body.cut : 1) : 0);
    if (index || body.edges) own[0]!.before = gap(para.before, own[0]!);
    if (index < paras.length - 1 || body.edges) own.at(-1)!.after = gap(para.after, own.at(-1)!);
    lines.push(...own);
  });

  const cols: { lines: Line[]; h: number; w: number }[] = [];
  for (const line of lines) {
    let col = cols.at(-1);
    if (!col || (cols.length < body.cols && height > 0 && col.lines.length && col.h + line.before + line.h + line.after > height + 0.001)) {
      if (col && !body.edges) line.before = 0;
      cols.push((col = { lines: [], h: 0, w: 0 }));
    }
    col.lines.push(line);
    col.h += line.before + line.h + line.after;
    col.w = Math.max(col.w, line.x + line.w);
  }
  const result = { height: cols.reduce((h, col) => Math.max(h, col.h), 0) + insT + insB };
  if (measureOnly) return result;

  if (matrix) {
    scope.page.save();
    scope.page.transform(matrix);
  }
  cols.forEach((col, at) => {
    const inner = body.center ? Math.min(col.w, colW) : colW;
    const from = left + at * (colW + body.gap) + (colW - inner) / 2;
    let y = top + (height - col.h) * (body.anchor === "ctr" ? 0.5 : body.anchor === "b" ? 1 : 0);
    for (const line of col.lines) {
      const { para, bullet } = line;
      const ps = visualOrder(scope, line.ps, para.rtl);
      y += line.before;
      const baseline = y + line.asc;
      const algn = para.algn ?? (para.rtl ? "r" : "l");
      const spare = inner - line.x - para.marR - line.w;
      const move = line.justify ? 0 : spare * (algn === "ctr" ? 0.5 : algn === (para.rtl ? "l" : "r") ? 1 : 0);
      const place = (x: number, w: number): number => from + (para.rtl ? inner - x - move - w : x + move);
      const stretch = line.justify ? (line.avail - line.w) / (ps.reduce((n, piece) => n + (piece.space ? 1 : 0), 0) || Infinity) : 0;
      let markX = place(line.bulletX, bullet.reduce((w, piece) => w + piece.w, 0));
      for (const piece of bullet) {
        paintPiece(scope, piece, markX, baseline, line, matrix);
        markX += piece.w;
      }
      let x = place(line.x, line.justify ? line.avail : line.w);
      for (let i = 0; i < ps.length; ) {
        const piece = { ...ps[i++]! };
        if (piece.space) piece.w += stretch;
        while (i < ps.length && ps[i]!.look === piece.look && piece.t !== "\t" && ps[i]!.t !== "\t" && !stretch && !(piece.look.run.u === "words" && piece.space !== ps[i]!.space)) {
          piece.t += ps[i]!.t;
          piece.w += ps[i]!.w;
          piece.space &&= ps[i]!.space;
          i++;
        }
        if (piece.t !== "\t") paintPiece(scope, piece, x, baseline, line, matrix);
        x += piece.w;
      }
      y += line.h + line.after;
    }
  });
  if (matrix) scope.page.restore();
  return result;
};
