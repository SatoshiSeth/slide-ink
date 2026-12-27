import { gunzipSync } from "fflate";
import { readDib, type DibMode } from "./images";
import { mulMatrix } from "./pdf";
import type { FontBook, Matrix, Page, Path, PathCommand, PdfBuilder, PdfImage, Rect, Rgba, StrokeStyle } from "./types";

interface Pen {
  color: Rgba | null;
  width: number;
  cap: StrokeStyle["cap"];
  join: StrokeStyle["join"];
  dash: readonly number[];
}

interface Font {
  height: number;
  escapement: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  charset: number;
  name: string;
}

interface Clip {
  path: Path;
  evenOdd: boolean;
}

interface State {
  pen: Pen;
  brush: Rgba | null;
  font: Font;
  text: Rgba;
  back: Rgba;
  opaque: boolean;
  align: number;
  evenOdd: boolean;
  hidden: boolean;
  clockwise: boolean;
  mode: number;
  window: readonly number[];
  extent: readonly number[];
  view: readonly number[];
  viewExtent: readonly number[];
  world: Matrix;
  matrix: Matrix;
  clips: readonly Clip[];
  x: number;
  y: number;
}

type Tool = Partial<Pick<State, "pen" | "brush" | "font">>;

const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
const MAX_WORK = 1 << 27;
const SAVE_WORK = 200;
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
const KAPPA = 0.5522847498;
const MILLIMETERS_PER_UNIT = [0, 0, 0.1, 0.01, 0.254, 0.0254, 25.4 / 1440];
const DASHES: readonly (readonly number[])[] = [[], [4, 2], [1, 2], [4, 2, 1, 2], [4, 2, 1, 2, 1, 2]];
const CODE_PAGES: Readonly<Record<number, string>> = {
  128: "shift_jis",
  129: "euc-kr",
  134: "gbk",
  136: "big5",
  161: "windows-1253",
  162: "windows-1254",
  177: "windows-1255",
  178: "windows-1256",
  186: "windows-1257",
  204: "windows-1251",
  238: "windows-1250",
};
const WMF_TO_EMF: Readonly<Record<number, number>> = {
  0x1e: 33,
  0x102: 18,
  0x103: 17,
  0x104: 20,
  0x106: 19,
  0x127: 34,
  0x12c: 75,
  0x12d: 37,
  0x12e: 22,
  0x1f0: 40,
  0x20b: 10,
  0x20c: 9,
  0x213: 54,
  0x214: 27,
  0x415: 29,
  0x416: 30,
  0x418: 42,
  0x41b: 43,
  0x61c: 44,
  0x817: 45,
  0x81a: 47,
  0x830: 46,
};

const gray = (level: number): Rgba => ({ r: level, g: level, b: level, a: 1 });
const makePen = (style: number, width: number, color: Rgba): Pen => ({
  color: (style & 15) === 5 ? null : color,
  width: Math.abs(width),
  cap: style & 0x200 ? "butt" : style & 0x100 ? "square" : "round",
  join: style & 0x2000 ? "miter" : style & 0x1000 ? "bevel" : "round",
  dash: DASHES[style & 15] ?? [],
});
const makeBrush = (style: number, color: Rgba): Rgba | null =>
  style === 1 ? null : style === 2 ? { ...color, a: 0.4 } : color;
const STOCK: readonly Tool[] = [
  ...[1, 0.75, 0.5, 0.25, 0].map((level) => ({ brush: gray(level) })),
  { brush: null },
  { pen: makePen(0, 0, gray(1)) },
  { pen: makePen(0, 0, gray(0)) },
  { pen: makePen(5, 0, gray(0)) },
];

export function drawMetafile(page: Page, pdf: PdfBuilder, fonts: FontBook, source: Uint8Array, box: Rect, recolor = (color: Rgba): Rgba => color): boolean {
  const reference = (value: number): Rgba =>
    recolor({ r: (value & 255) / 255, g: ((value >> 8) & 255) / 255, b: ((value >> 16) & 255) / 255, a: 1 });
  const { depth } = page;
  let drawn = false;
  let work = 0;
  const spend = (amount: number): void => {
    work += amount;
    if (work > MAX_WORK) throw new Error("The drawing is too complex");
  };
  let clipped: readonly Clip[] = [];
  let bytes = source;
  let view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let base: Matrix = [box.w, 0, 0, box.h, box.x, box.y];
  let pixelsPerMillimeter: readonly [number, number] = [1, 1];
  let hairline = 0.5;
  let shape: PathCommand[] | null = null;
  const tools: (Tool | undefined)[] = [];
  const saved: State[] = [];
  let state: State = {
    pen: STOCK[7]!.pen!,
    brush: gray(1),
    font: { height: -12, escapement: 0, bold: false, italic: false, underline: false, charset: 0, name: "Arial" },
    text: gray(0),
    back: gray(1),
    opaque: true,
    align: 0,
    evenOdd: true,
    hidden: false,
    clockwise: false,
    mode: 8,
    window: [0, 0],
    extent: [1, 1],
    view: [0, 0],
    viewExtent: [1, 1],
    world: IDENTITY,
    matrix: IDENTITY,
    clips: clipped,
    x: 0,
    y: 0,
  };

  const i16 = (at: number): number => view.getInt16(at, true);
  const u16 = (at: number): number => view.getUint16(at, true);
  const i32 = (at: number): number => view.getInt32(at, true);
  const u32 = (at: number): number => view.getUint32(at, true);

  const remap = (): void => {
    const { mode, window, extent, viewExtent } = state;
    let sx = 1;
    let sy = 1;
    if (mode > 6) {
      sx = viewExtent[0]! / (extent[0]! || 1);
      sy = viewExtent[1]! / (extent[1]! || 1);
      if (mode === 7) {
        const least = Math.min(Math.abs(sx), Math.abs(sy));
        sx = Math.sign(sx) * least;
        sy = Math.sign(sy) * least;
      }
    } else if (mode > 1) {
      sx = MILLIMETERS_PER_UNIT[mode]! * pixelsPerMillimeter[0];
      sy = -MILLIMETERS_PER_UNIT[mode]! * pixelsPerMillimeter[1];
    }
    const toDevice: Matrix = [sx, 0, 0, sy, state.view[0]! - window[0]! * sx, state.view[1]! - window[1]! * sy];
    state.matrix = mulMatrix(mulMatrix(base, toDevice), state.world);
  };
  const point = (x: number, y: number, m = state.matrix): [number, number] => [
    m[0] * x + m[2] * y + m[4],
    m[1] * x + m[3] * y + m[5],
  ];
  const prepare = (): boolean => {
    if (state.hidden) return false;
    drawn = true;
    if (clipped !== state.clips) {
      let kept = clipped.length;
      if (kept && clipped[kept - 1] !== state.clips[kept - 1]) {
        page.restore();
        kept = 0;
      }
      clipped = state.clips;
      if (clipped.length && !kept) page.save();
      for (const clip of clipped.slice(kept)) {
        spend(clip.path.length);
        page.clip(clip.path, clip.evenOdd);
      }
    }
    return true;
  };
  const paint = (path: Path, fill: boolean, stroke: boolean): void => {
    const { pen, brush, matrix: m } = state;
    if (fill && brush && prepare()) page.fill(path, { kind: "solid", color: brush }, state.evenOdd);
    if (!stroke || !pen.color || !prepare()) return;
    const width = Math.max(pen.width * Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])), hairline);
    page.stroke(
      path,
      { kind: "solid", color: pen.color },
      { width, cap: pen.cap, join: pen.join, dash: pen.dash.map((part) => part * width) },
    );
  };
  const add = (path: PathCommand[], fill: boolean, stroke = true): void => {
    if (shape) for (const command of path) shape.push(command);
    else paint(path, fill, stroke);
  };
  const lines = (points: readonly number[], close: boolean): PathCommand[] => {
    const path: PathCommand[] = [];
    for (let i = 0; i + 1 < points.length; i += 2) {
      const [x, y] = point(points[i]!, points[i + 1]!);
      path.push([i ? "L" : "M", x, y]);
    }
    if (close) path.push(["Z"]);
    return path;
  };
  const curves = (points: readonly number[], from: number): PathCommand[] => {
    const path: PathCommand[] = [];
    for (let i = from; i + 5 < points.length; i += 6) {
      path.push([
        "C",
        ...point(points[i]!, points[i + 1]!),
        ...point(points[i + 2]!, points[i + 3]!),
        ...point(points[i + 4]!, points[i + 5]!),
      ]);
    }
    return path;
  };
  const rectangle = (l: number, t: number, r: number, b: number): PathCommand[] => lines([l, t, r, t, r, b, l, b], true);
  const arc = (l: number, t: number, r: number, b: number, from: number, sweep: number, join: "M" | "L" = "M"): PathCommand[] => {
    const cx = (l + r) / 2;
    const cy = (t + b) / 2;
    const rx = (r - l) / 2;
    const ry = (b - t) / 2;
    const count = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-6));
    const step = sweep / count;
    const pull = (4 / 3) * Math.tan(step / 4);
    const points: number[] = [];
    for (let i = 0; i < count; i++) {
      const a = from + i * step;
      const z = a + step;
      points.push(
        cx + rx * (Math.cos(a) - pull * Math.sin(a)),
        cy + ry * (Math.sin(a) + pull * Math.cos(a)),
        cx + rx * (Math.cos(z) + pull * Math.sin(z)),
        cy + ry * (Math.sin(z) - pull * Math.cos(z)),
        cx + rx * Math.cos(z),
        cy + ry * Math.sin(z),
      );
    }
    return [[join, ...point(cx + rx * Math.cos(from), cy + ry * Math.sin(from))], ...curves(points, 0)];
  };
  const partial = (id: number, a: readonly number[]): void => {
    const [l = 0, t = 0, r = 0, b = 0, xs = 0, ys = 0, xe = 0, ye = 0] = a;
    const cx = (l + r) / 2;
    const cy = (t + b) / 2;
    const angle = (x: number, y: number): number => Math.atan2((y - cy) / (b - t || 1), (x - cx) / (r - l || 1));
    const m = state.matrix;
    const forward = state.clockwise === m[0] * m[3] - m[1] * m[2] > 0;
    const from = angle(xs, ys);
    let sweep = angle(xe, ye) - from;
    if (forward && sweep <= 0) sweep += 2 * Math.PI;
    if (!forward && sweep >= 0) sweep -= 2 * Math.PI;
    const path = arc(l, t, r, b, from, sweep, id === 55 && shape?.length ? "L" : "M");
    if (id === 47) path.push(["L", ...point(cx, cy)]);
    if (id === 46 || id === 47) path.push(["Z"]);
    add(path, id === 46 || id === 47);
    if (id === 55) {
      state.x = cx + ((r - l) / 2) * Math.cos(from + sweep);
      state.y = cy + ((b - t) / 2) * Math.sin(from + sweep);
    }
  };
  const rounded = (l: number, t: number, r: number, b: number, w: number, h: number): PathCommand[] => {
    const x = Math.min(Math.abs(w), Math.abs(r - l)) / 2;
    const y = Math.min(Math.abs(h), Math.abs(b - t)) / 2;
    const q = 1 - KAPPA;
    const corner = (cx: number, cy: number, dx: number, dy: number, ex: number, ey: number): PathCommand[] => [
      ["L", ...point(cx + dx * x, cy + dy * y)],
      ...curves([cx + dx * x * q, cy + dy * y * q, cx + ex * x * q, cy + ey * y * q, cx + ex * x, cy + ey * y], 0),
    ];
    return [
      ["M", ...point(l + x, t)],
      ...corner(r, t, -1, 0, 0, 1),
      ...corner(r, b, 0, -1, -1, 0),
      ...corner(l, b, 1, 0, 0, -1),
      ...corner(l, t, 0, 1, 1, 0),
      ["Z"],
    ];
  };
  const poly = (id: number, points: readonly number[], counts: readonly number[]): void => {
    if (id === 5 || id === 6) {
      const start = shape?.length ? [] : lines([state.x, state.y], false);
      const all = [state.x, state.y, ...points];
      add([...start, ...(id === 5 ? curves(points, 0) : lines(all, false).slice(1))], false);
      state.x = all[all.length - 2]!;
      state.y = all[all.length - 1]!;
      return;
    }
    if (id === 2) {
      add([...lines(points.slice(0, 2), false), ...curves(points, 2)], false);
      return;
    }
    const closed = id === 3 || id === 8;
    const path: PathCommand[] = [];
    let at = 0;
    for (const count of counts) {
      for (const command of lines(points.slice(at, at + count * 2), closed)) path.push(command);
      at += count * 2;
    }
    add(path, closed);
  };

  const readPixels = (dib: number, bits: number, mode: DibMode): ReturnType<typeof readDib> => {
    const pixels = readDib(bytes, dib, bits, mode);
    spend(pixels ? pixels.width * pixels.height : 0);
    return pixels;
  };
  const picture = (dib: number, bits: number, rop: number, to: readonly number[], src: readonly number[], raised = false, alpha = 1): void => {
    const [x = 0, y = 0, w = 0, h = 0] = to;
    if (!dib) {
      const color = rop === 0x42 ? gray(0) : rop === 0xff0062 ? gray(1) : rop === 0xf00021 ? state.brush : null;
      if (color && prepare()) page.fill(rectangle(x, y, x + w, y + h), { kind: "solid", color });
      return;
    }
    const mode: DibMode =
      rop === 0x8800c6 ? "and" : rop === 0xee0086 || rop === 0x660046 ? "or" : rop < 0 ? "alpha" : "copy";
    const packed = u32(dib) >= 40 && u32(dib + 16) > 3;
    const pixels = packed ? null : readPixels(dib, bits, mode);
    if (packed) spend(bytes.length - bits);
    const whole = packed ? pdf.addImage(bytes.subarray(bits)) : pixels;
    if (!whole || !w || !h) return;
    const { width, height } = whole;
    const cols = Math.abs(src[2]!) || width;
    const rows = Math.abs(src[3]!) || height;
    const sx = src[0]!;
    const sy = raised && i32(dib + 8) > 0 ? height - src[1]! - rows : src[1]!;
    const left = Math.max(0, sx);
    const top = Math.max(0, sy);
    const wide = Math.min(width, sx + cols) - left;
    const tall = Math.min(height, sy + rows) - top;
    if (wide <= 0 || tall <= 0 || !prepare()) return;
    let image: PdfImage = whole;
    if (pixels && wide === width && tall === height) image = pdf.addPixels(pixels.rgba, width, height);
    else if (pixels) {
      const cut = new Uint8Array(wide * tall * 4);
      for (let row = 0; row < tall; row++) {
        const from = ((top + row) * width + left) * 4;
        cut.set(pixels.rgba.subarray(from, from + wide * 4), row * wide * 4);
      }
      image = pdf.addPixels(cut, wide, tall);
    }
    page.save();
    page.transform(mulMatrix(state.matrix, [w / cols, 0, 0, h / rows, x, y]));
    page.image(image, { x: left - sx, y: top - sy, w: wide, h: tall }, alpha * reference(0xffffff).a);
    page.restore();
  };
  const patternBrush = (dib: number, bits: number): Rgba => {
    const pixels = readPixels(dib, bits, "copy");
    const sum = [0, 0, 0];
    if (!pixels) return gray(0.5);
    for (let i = 0; i < pixels.rgba.length; i++) if (i % 4 < 3) sum[i % 4]! += pixels.rgba[i]!;
    const [r, g, b] = sum.map((total) => total / (pixels.width * pixels.height * 255));
    return { r: r!, g: g!, b: b!, a: 1 };
  };

  const write = (text: string, atX: number, atY: number, dx: readonly number[] | null, options: number, area: readonly number[]): void => {
    const { font, matrix: m, world, align } = state;
    if (options & 2 && prepare()) {
      page.fill(rectangle(area[0]!, area[1]!, area[2]!, area[3]!), { kind: "solid", color: state.back });
    }
    if (!text || options & 16) return;
    const face = fonts.face(font.name, font.bold, font.italic);
    const across = Math.hypot(m[0], m[1]);
    const down = Math.hypot(m[2], m[3]);
    if (!across || !down) return;
    const size = (font.height > 0 ? font.height / (face.ascent + Math.abs(face.descent)) : -font.height || 12) * down;
    const natural = Array.from(text, (_, i) => face.advance(text.charCodeAt(i)) * size);
    const steps = dx ? natural.map((step, i) => (dx[i] === undefined ? step : dx[i] * down)) : natural;
    const total = steps.reduce((sum, step) => sum + step, 0);
    const current = align & 1;
    const [px, py] = current ? point(state.x, state.y) : point(atX, atY);
    if (current) state.x += total / down;
    const angle = Math.atan2(world[1], world[0]) - (font.escapement * Math.PI) / 1800;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const stretch = across / down;
    const baseline = (align & 24) === 24 ? 0 : align & 8 ? -Math.abs(face.descent) * size : face.ascent * size;
    let x = (align & 6) === 6 ? -total / 2 : align & 2 ? -total : 0;
    const bar = (top: number, height: number, color: Rgba): void =>
      page.fill([["M", x, top], ["L", x + total, top], ["L", x + total, top + height], ["L", x, top + height], ["Z"]], {
        kind: "solid",
        color,
      });
    if (!prepare()) return;
    page.save();
    page.transform([cos * stretch, sin * stretch, -sin, cos, px, py]);
    if (state.opaque) bar(baseline - face.ascent * size, (face.ascent + Math.abs(face.descent)) * size, state.back);
    if (font.underline) bar(baseline + size * 0.1, size * 0.06, state.text);
    for (let i = 0; i < text.length; ) {
      const start = i;
      let wanted = 0;
      let given = 0;
      while (i < text.length && face.has(text.charCodeAt(i)) && (i === start || text[i - 1] !== " ")) {
        wanted += steps[i]!;
        given += natural[i++]!;
      }
      if (i > start) {
        const word = text.slice(start, i);
        if (word.trim()) page.text(face, size, x, baseline, word, state.text, dx ? (wanted - given) / (i - start) : 0);
        x += wanted;
      } else x += steps[i++]!;
    }
    page.restore();
  };
  const decode = (at: number, length: number, wide: boolean): string => {
    spend(Math.min(length, bytes.length));
    const label = wide ? "utf-16le" : (CODE_PAGES[state.font.charset] ?? "windows-1252");
    return new TextDecoder(label).decode(bytes.subarray(at, at + length * (wide ? 2 : 1)));
  };
  const makeFont = (at: number, wide: boolean): Font => {
    const read = wide ? i32 : i16;
    const unit = wide ? 4 : 2;
    const flags = at + unit * 5;
    const length = wide ? 32 : Math.min(32, bytes.length - flags - 8);
    return {
      height: read(at),
      escapement: read(at + unit * 2),
      bold: read(at + unit * 4) >= 600,
      italic: bytes[flags]! > 0,
      underline: bytes[flags + 1]! > 0,
      charset: bytes[flags + 3]!,
      name: new TextDecoder(wide ? "utf-16le" : "windows-1252")
        .decode(bytes.subarray(flags + 8, flags + 8 + length * (wide ? 2 : 1)))
        .split("\0")[0]!,
    };
  };
  const intersect = (path: Path, evenOdd = false): void => {
    spend(state.clips.length);
    state.clips = [...state.clips, { path, evenOdd }];
  };

  const play = (id: number, a: readonly number[]): void => {
    const [p = 0, q = 0, r = 0, s = 0] = a;
    if (id >= 9 && id <= 12) {
      state[(["extent", "window", "viewExtent", "view"] as const)[id - 9]!] = [p, q];
      remap();
    } else if (id === 17) {
      state.mode = p;
      remap();
    } else if (id === 18) state.opaque = p === 2;
    else if (id === 19) state.evenOdd = p !== 2;
    else if (id === 20) state.hidden = p === 11;
    else if (id === 22) state.align = p;
    else if (id === 24) state.text = reference(p);
    else if (id === 25) state.back = reference(p);
    else if (id === 27) {
      state.x = p;
      state.y = q;
      if (shape) add(lines([p, q], false), false);
    } else if (id === 29) {
      const far = 1e5;
      intersect(
        [["M", -far, -far], ["L", far, -far], ["L", far, far], ["L", -far, far], ["Z"], ...rectangle(p, q, r, s)],
        true,
      );
    } else if (id === 30) intersect(rectangle(p, q, r, s));
    else if (id === 33) {
      spend(SAVE_WORK);
      saved.push({ ...state });
    }
    else if (id === 34) {
      const index = p < 0 ? saved.length + p : p - 1;
      const found = saved[index];
      if (found) state = found;
      if (found) saved.length = index;
    } else if (id === 37) Object.assign(state, p < 0 ? STOCK[p & 255] : tools[p]);
    else if (id === 40) tools[p] = undefined;
    else if (id === 42) add([...arc(p, q, r, s, 0, 2 * Math.PI), ["Z"]], true);
    else if (id === 43) add(rectangle(p, q, r, s), true);
    else if (id === 44) add(rounded(p, q, r, s, a[4]!, a[5]!), true);
    else if ((id >= 45 && id <= 47) || id === 55) partial(id, a);
    else if (id === 54) poly(6, [p, q], []);
    else if (id === 57) state.clockwise = p === 2;
    else if (id === 59) shape = [];
    else if (id === 61) shape?.push(["Z"]);
    else if (id === 68) shape = null;
    else if (id === 75) state.clips = [];
  };

  const playWmf = (start: number): void => {
    let at = start;
    while (at + 6 <= bytes.length) {
      const size = u32(at) * 2;
      const code = u16(at + 4);
      const data = at + 6;
      const end = Math.min(at + size, bytes.length);
      if (!code || size < 6) return;
      at += size;
      const id = WMF_TO_EMF[code];
      const args: number[] = [];
      if (code === 0x324 || code === 0x325 || code === 0x538) {
        const total = u16(data);
        const many = code === 0x538;
        const counts = many ? Array.from({ length: Math.min(total, size) }, (_, i) => u16(data + 2 + i * 2)) : [total];
        for (let p = data + 2 + (many ? total * 2 : 0); p + 2 <= end; p += 2) args.push(i16(p));
        poly(many ? 8 : code === 0x324 ? 3 : 4, args, counts);
      } else if (code === 0x201 || code === 0x209) play(code === 0x201 ? 25 : 24, [i32(data)]);
      else if (id) {
        for (let p = end - 2; p >= data; p -= 2) args.push(i16(p));
        play(id, code < 0x200 ? [i16(data)] : args.slice(-(code >> 8)));
      } else if ((code & 255) >= 0xf0 || code === 0x142) {
        let tool: Tool = {};
        if (code === 0x2fa) tool = { pen: makePen(u16(data), i16(data + 2), reference(i32(data + 6))) };
        else if (code === 0x2fc) tool = { brush: makeBrush(u16(data), reference(i32(data + 2))) };
        else if (code === 0x2fb) tool = { font: makeFont(data, false) };
        else if (code === 0x142) tool = { brush: patternBrush(data + 4, 0) };
        let slot = 0;
        while (tools[slot]) slot++;
        spend(slot);
        tools[slot] = tool;
      } else if (code === 0x521) {
        const length = u16(data);
        const after = data + 2 + length + (length & 1);
        if (after + 4 > end) continue;
        write(decode(data + 2, length, false), i16(after + 2), i16(after), null, 0, []);
      } else if (code === 0xa32) {
        const length = u16(data + 4);
        const options = u16(data + 6);
        const area = options & 6 ? [0, 2, 4, 6].map((offset) => i16(data + 8 + offset)) : [];
        const string = data + 8 + area.length * 2;
        if (string + length > end) continue;
        const text = decode(string, length, false);
        const gaps = string + length + (length & 1);
        const dx = gaps + length * 2 <= end && length === text.length ? args.concat(Array.from(text, (_, i) => i16(gaps + i * 2))) : null;
        write(text, i16(data + 2), i16(data), dx, options, area);
      } else if ([0x940, 0xb41, 0xf43, 0xd33, 0x61d, 0x922, 0xb23].includes(code)) {
        const device = code === 0xd33;
        const count = code >> 8;
        const holds = size > (count + 3) * 2;
        let p = data + (device ? 6 : code === 0xf43 ? 6 : 4);
        const next = (): number => i16((p += 2) - 2);
        const scaled = code === 0xb41 || code === 0xf43;
        const sh = scaled ? next() : 0;
        const sw = scaled ? next() : 0;
        const sy = code === 0x61d ? 0 : next();
        const sx = code === 0x61d ? 0 : next();
        if (code === 0x940 && !holds) p += 2;
        const h = next();
        const w = next();
        const y = next();
        const x = next();
        picture(holds ? p : 0, 0, device ? 0xcc0020 : u32(data), [x, y, w, h], scaled ? [sx, sy, sw, sh] : [sx, sy, w, h], code !== 0xb41 && code !== 0x940);
      }
    }
  };

  const playEmf = (): void => {
    let at = 0;
    while (at + 8 <= bytes.length) {
      let id = u32(at);
      const size = u32(at + 4);
      const o = at;
      if (id === 14 || size < 8 || at + size > bytes.length) return;
      at += size;
      const small = id >= 85 && id <= 91;
      if (small) id -= 83;
      if (id >= 2 && id <= 8) {
        const many = id > 6;
        const groups = many ? u32(o + 24) : 0;
        const total = u32(o + (many ? 28 : 24));
        const first = o + (many ? 32 + groups * 4 : 28);
        if (first + total * (small ? 4 : 8) > at) continue;
        const counts = many ? Array.from({ length: groups }, (_, i) => u32(o + 32 + i * 4)) : [total];
        const read = small ? i16 : i32;
        poly(id, Array.from({ length: total * 2 }, (_, i) => read(first + i * (small ? 2 : 4))), counts);
      } else if (id === 35 || id === 36) {
        const next = [0, 1, 2, 3, 4, 5].map((i) => view.getFloat32(o + 8 + i * 4, true)) as unknown as Matrix;
        const how = id === 35 ? 4 : u32(o + 32);
        const { world } = state;
        state.world = how === 1 ? IDENTITY : how === 2 ? mulMatrix(world, next) : how === 3 ? mulMatrix(next, world) : next;
        remap();
      } else if (id === 38) tools[u32(o + 8)] = { pen: makePen(u32(o + 12), i32(o + 16), reference(i32(o + 24))) };
      else if (id === 95) {
        const style = u32(o + 28);
        const pen = makePen(style, style & 0x10000 ? u32(o + 32) : 0, reference(i32(o + 40)));
        if (u32(o + 36) === 1) pen.color = null;
        if ((style & 15) === 7 && pen.width) {
          pen.dash = Array.from({ length: Math.min(16, u32(o + 48)) }, (_, i) => u32(o + 52 + i * 4) / pen.width);
        }
        tools[u32(o + 8)] = { pen };
      } else if (id === 39) tools[u32(o + 8)] = { brush: makeBrush(u32(o + 12), reference(i32(o + 16))) };
      else if (id === 93 || id === 94) tools[u32(o + 8)] = { brush: patternBrush(o + u32(o + 16), o + u32(o + 24)) };
      else if (id === 82) tools[u32(o + 8)] = { font: makeFont(o + 12, true) };
      else if (id === 49) tools[u32(o + 8)] = {};
      else if (id >= 62 && id <= 64) {
        const path = shape;
        shape = null;
        if (path?.length) paint(path, id !== 64, id !== 62);
      } else if (id === 67 || id === 75) {
        const mode = u32(o + (id === 67 ? 8 : 12));
        let path: Path | null = shape;
        if (id === 75) {
          const count = u32(o + 8) ? u32(o + 24) : 0;
          const old = state.matrix;
          state.matrix = base;
          path = Array.from({ length: Math.min(count, size >> 4) }, (_, i) => o + 48 + i * 16).flatMap((p) =>
            rectangle(i32(p), i32(p + 4), i32(p + 8), i32(p + 12)),
          );
          state.matrix = old;
        } else shape = null;
        if (mode === 5) state.clips = [];
        if (path?.length) intersect(path, id === 67 && state.evenOdd);
      } else if (id === 83 || id === 84) {
        const length = u32(o + 44);
        const wide = id === 84;
        const string = o + u32(o + 48);
        const gaps = o + u32(o + 72);
        if (string + length * (wide ? 2 : 1) > at) continue;
        const dx = gaps > o && gaps + length * 4 <= at ? Array.from({ length }, (_, i) => i32(gaps + i * 4)) : null;
        write(decode(string, length, wide), i32(o + 36), i32(o + 40), dx, u32(o + 52), [56, 60, 64, 68].map((p) => i32(o + p)));
      } else if (id === 108) {
        const options = u32(o + 20);
        const string = o + (options & 0x100 ? 36 : 52);
        const length = u32(o + 16);
        if (string + length * (options & 0x200 ? 1 : 2) > at) continue;
        write(decode(string, length, !(options & 0x200)), i32(o + 8), i32(o + 12), null, options & ~2, []);
      } else if (id === 80 || id === 81) {
        const from = [32, 36, 40, 44].map((p) => i32(o + p));
        const size = id === 80 ? from.slice(2) : [i32(o + 72), i32(o + 76)];
        const rop = id === 80 ? 0xcc0020 : u32(o + 68);
        picture(u32(o + 52) && o + u32(o + 48), o + u32(o + 56), rop, [i32(o + 24), i32(o + 28), ...size], from, true);
      } else if ((id >= 76 && id <= 78) || id === 114) {
        const to = [24, 28, 32, 36].map((p) => i32(o + p));
        const from = [i32(o + 44), i32(o + 48), ...(id === 77 || id === 114 ? [i32(o + 100), i32(o + 104)] : to.slice(2))];
        const blend = id === 114;
        const rop = blend ? (bytes[o + 43]! ? -1 : 0xcc0020) : u32(o + 40);
        picture(u32(o + 88) && o + u32(o + 84), o + u32(o + 92), rop, to, from, false, blend ? bytes[o + 42]! / 255 : 1);
      } else {
        const args: number[] = [];
        for (let p = o + 8; p + 4 <= at && args.length < 8; p += 4) args.push(i32(p));
        play(id, args);
      }
    }
  };

  try {
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
      if (new DataView(bytes.buffer, bytes.byteOffset + bytes.length - 4, 4).getUint32(0, true) > MAX_UNPACKED_BYTES) return false;
      bytes = gunzipSync(bytes);
      view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    if (u32(0) === 1 && u32(40) === 0x464d4520) {
      pixelsPerMillimeter = [u32(72) / (u32(80) || 1), u32(76) / (u32(84) || 1)];
      const frame = [24, 28, 32, 36].map((p, i) => (i32(p) / 100) * pixelsPerMillimeter[i & 1]!);
      const bounds = [8, 12, 16, 20].map(i32);
      const [l, t, r, b] = frame[2]! > frame[0]! && frame[3]! > frame[1]! ? frame : bounds;
      const sx = box.w / (r! - l! || 1);
      const sy = box.h / (b! - t! || 1);
      base = [sx, 0, 0, sy, box.x - l! * sx, box.y - t! * sy];
      hairline = Math.max(0.25, Math.min(1, Math.sqrt(Math.abs(sx * sy))));
      state.mode = 1;
      remap();
      playEmf();
    } else {
      const placeable = u32(0) === 0x9ac6cdd7;
      const start = placeable ? 22 : 0;
      if ((u16(start) !== 1 && u16(start) !== 2) || u16(start + 2) !== 9) return false;
      if (placeable) {
        state.window = [i16(6), i16(8)];
        state.extent = [i16(10) - i16(6), i16(12) - i16(8)];
      }
      remap();
      playWmf(start + 18);
    }
  } catch {
    shape = null;
  }
  page.restore(depth);
  return drawn;
}
