import { zlibSync } from "fflate";
import { fontData, type EmbeddedFontData } from "./fonts";
import { decodeImage, encodeRgbaPixels, type DecodedImage } from "./images";
import type { GradientStop, Matrix, Page, Paint, Path, PdfBuilder, PdfImage, Rgba, StrokeStyle } from "./types";

type Gradient = Exclude<Paint, { kind: "solid" }>;
type ResourceKind = "ExtGState" | "Pattern" | "XObject" | "Font";

interface UsedFont {
  readonly id: number;
  readonly data: EmbeddedFontData;
  readonly glyphs: Map<number, number>;
  readonly codes: Map<number, string>;
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const CAPS = { butt: 0, round: 1, square: 2 } as const;
const TILE_OVERLAP = 0.2;
const LARGEST = 1e9;
const TIE = 1e-6;
const JOINS = { miter: 0, round: 1, bevel: 2 } as const;
const START_STATE: Readonly<Record<string, string>> = {
  w: "1 w\n",
  J: "0 J\n",
  j: "0 j\n",
  d: "[] 0 d\n",
  Tc: "0 Tc\n",
  ca: "1",
  CA: "1",
};
const encoder = new TextEncoder();
const hex4 = (value: number): string => HEX[(value >> 8) & 255]! + HEX[value & 255]!;

function fmt(value: number, unit = 1000): string {
  if (!Number.isFinite(value)) return "0";
  return String(Math.abs(value) < LARGEST ? Math.round(value * unit + TIE) / unit || 0 : Math.sign(value) * LARGEST);
}

const uriText = (url: string): string =>
  Array.from(encoder.encode(url), (byte) =>
    byte < 33 || byte > 126 ? `%${HEX[byte]!.toUpperCase()}` : `${/[\\()]/.test(String.fromCharCode(byte)) ? "\\" : ""}${String.fromCharCode(byte)}`,
  ).join("");

class ContentWriter {
  private bytes = new Uint8Array(4096);
  private size = 0;

  private reserve(count: number): void {
    if (this.size + count <= this.bytes.length) return;
    const grown = new Uint8Array(Math.max(this.bytes.length * 2, this.size + count));
    grown.set(this.bytes);
    this.bytes = grown;
  }

  text(value: string): void {
    this.reserve(value.length);
    for (let i = 0; i < value.length; i++) this.bytes[this.size++] = value.charCodeAt(i);
  }

  number(value: number, places: number): void {
    let digits = Math.round(Math.abs(value) * 10 ** places + TIE);
    if (!(digits < 1e15)) return this.text(`${fmt(value)} `);
    while (places && digits % 10 === 0) {
      digits /= 10;
      places--;
    }
    this.reserve(24);
    if (value < 0 && digits) this.bytes[this.size++] = 45;
    let count = places;
    for (let rest = Math.floor(digits / 10 ** places); rest > 0; rest = Math.floor(rest / 10)) count++;
    let at = this.size + count + (places ? 1 : 0) + (count ? 0 : 1);
    this.size = at;
    if (!count) this.bytes[at - 1] = 48;
    for (let i = 0; i < count; i++) {
      if (i === places && places) this.bytes[--at] = 46;
      this.bytes[--at] = 48 + (digits % 10);
      digits = Math.floor(digits / 10);
    }
    if (count && count === places) this.bytes[--at] = 46;
    this.bytes[this.size++] = 32;
  }

  finish(): Uint8Array {
    return this.bytes.subarray(0, this.size);
  }
}

const level = (value: number): string => fmt(Math.min(1, Math.max(0, value)));

export function mulMatrix(a: Matrix, b: Matrix): Matrix {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

const matrixText = (matrix: Matrix): string => matrix.map((value, i) => fmt(value, i < 4 ? 1e6 : 1e3)).join(" ");

function sameBytes(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function shadingText(paint: Gradient, stops: readonly GradientStop[], alpha: boolean): string {
  const color = (c: Rgba): string => (alpha ? level(c.a) : `${level(c.r)} ${level(c.g)} ${level(c.b)}`);
  const pieces: string[] = [];
  const bounds: string[] = [];
  for (let i = 0; i + 1 < stops.length; i++) {
    const from = stops[i]!;
    const to = stops[i + 1]!;
    if (to.at <= from.at) continue;
    if (pieces.length) bounds.push(fmt(from.at));
    pieces.push(`<< /FunctionType 2 /Domain [0 1] /C0 [${color(from.color)}] /C1 [${color(to.color)}] /N 1 >>`);
  }
  const ramp =
    pieces.length === 1
      ? pieces[0]!
      : `<< /FunctionType 3 /Domain [0 1] /Functions [${pieces.join(" ")}] /Bounds [${bounds.join(" ")}] /Encode [${pieces.map(() => "0 1").join(" ")}] >>`;
  const linear = paint.kind === "linear";
  const place = linear ? [paint.x1, paint.y1, paint.x2, paint.y2] : [paint.cx, paint.cy, 0, paint.cx, paint.cy, paint.r];
  return `<< /ShadingType ${linear ? 2 : 3} /ColorSpace /Device${alpha ? "Gray" : "RGB"} /Coords [${place.map((v) => fmt(v)).join(" ")}] /Extend [true true] /Function ${ramp} >>`;
}

function boundsText(path: Path, pad: number): string {
  const least = [Infinity, Infinity];
  const most = [-Infinity, -Infinity];
  for (const command of path) {
    for (let i = 1; i < command.length; i++) {
      const axis = (i + 1) & 1;
      const value = command[i] as number;
      least[axis] = Math.min(least[axis]!, value - pad);
      most[axis] = Math.max(most[axis]!, value + pad);
    }
  }
  return [...least, ...most].map((value) => fmt(value)).join(" ");
}

function unicodeMap(glyphs: readonly (readonly [number, number])[]): string {
  const lines = ["/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange"];
  for (let i = 0; i < glyphs.length; i += 100) {
    const some = glyphs.slice(i, i + 100);
    lines.push(`${some.length} beginbfchar`);
    for (const [glyph, point] of some) {
      const text = String.fromCodePoint(point);
      lines.push(`<${hex4(glyph)}> <${Array.from({ length: text.length }, (_, k) => hex4(text.charCodeAt(k))).join("")}>`);
    }
    lines.push("endbfchar");
  }
  lines.push("endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend");
  return lines.join("\n");
}

export function createPdf(sourceComment = ""): PdfBuilder {
  const objects: { text: string; data?: Uint8Array }[] = [];
  const known = new Map<string, number>();
  const pageIds: number[] = [];
  const fonts = new Map<number, UsedFont>();
  const sources = new Map<number, { source: ArrayLike<number>; image: DecodedImage }[]>();
  const imageIds = new Map<PdfImage, number>();
  const pageEnds: (() => void)[] = [];

  const add = (text: string, data?: Uint8Array): number =>
    objects.push({ text: data ? text.replace(/>>$/, `/Length ${data.length} >>`) : text, data });
  const once = (text: string): number => {
    const id = known.get(text) ?? add(text);
    known.set(text, id);
    return id;
  };
  const pack = (dict: string, content: Uint8Array): number =>
    add(`<< ${dict}/Filter /FlateDecode >>`, zlibSync(content, { level: 3 }));
  const catalog = add("<< /Type /Catalog /Pages 2 0 R >>");
  const tree = add("");

  const maskState = (paint: Gradient, stops: readonly GradientStop[], bounds: string): number => {
    const shading = once(shadingText(paint, stops, true));
    const key = `${shading} ${bounds}`;
    const id =
      known.get(key) ??
      add(
        `<< /Type /ExtGState /SMask << /Type /Mask /S /Luminosity /G ${pack(
          `/Type /XObject /Subtype /Form /BBox [${bounds}] /Group << /S /Transparency /CS /DeviceGray >> /Resources << /Shading << /S ${shading} 0 R >> >> `,
          encoder.encode("/S sh"),
        )} 0 R >> >>`,
      );
    known.set(key, id);
    return id;
  };

  const placeImage = (image: DecodedImage): number => {
    const { width, height, palette, decodeParms: parms } = image;
    const base = `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height}`;
    const space = palette
      ? `[/Indexed /DeviceRGB ${Math.floor(palette.length / 3) - 1} <${Array.from(palette, (value) => HEX[value]).join("")}>]`
      : `/${image.colorSpace}`;
    let more = "";
    if (image.mask) more += `/Mask [${image.mask.join(" ")}] `;
    if (image.decode) more += `/Decode [${image.decode.join(" ")}] `;
    if (parms) {
      more += `/DecodeParms << /Predictor ${parms.predictor} /Colors ${parms.colors} /BitsPerComponent ${parms.bitsPerComponent} /Columns ${parms.columns} >> `;
    }
    if (image.smask) {
      more += `/SMask ${add(`${base} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode >>`, image.smask)} 0 R `;
    }
    return add(`${base} /ColorSpace ${space} /BitsPerComponent ${image.bitsPerComponent} /Filter /${image.filter} ${more}>>`, image.data);
  };

  const register = (source: Uint8Array | Uint8ClampedArray, read: () => DecodedImage | null, width = 0): PdfImage | null => {
    const alike = sources.get(source.length) ?? [];
    const found = alike.find((entry) => (!width || entry.image.width === width) && sameBytes(entry.source, source));
    if (found) return found.image;
    const image = read();
    if (!image) return null;
    sources.set(source.length, [...alike, { source, image }]);
    imageIds.set(image, 0);
    return image;
  };

  const addPage = (width: number, height: number): Page => {
    const page = add("");
    pageIds.push(page);
    const resources: Record<ResourceKind, Set<number>> = {
      ExtGState: new Set(),
      Pattern: new Set(),
      XObject: new Set(),
      Font: new Set(),
    };
    const links: number[] = [];
    const stack: { state: Record<string, string>; matrix: Matrix; places: number }[] = [];
    let state: Record<string, string> = { ...START_STATE };
    let matrix: Matrix = [1, 0, 0, -1, 0, height];
    let places = 2;
    const out = new ContentWriter();
    out.text(`${matrixText(matrix)} cm\n`);

    const use = (kind: ResourceKind, id: number): string => {
      resources[kind].add(id);
      return `/R${id}`;
    };
    const set = (key: string, operator: string): void => {
      if (state[key] === operator) return;
      state[key] = operator;
      out.text(operator);
    };
    const setAlpha = (key: "ca" | "CA", value: number): void => {
      const alpha = level(value);
      if (state[key] === alpha) return;
      state[key] = alpha;
      out.text(`${use("ExtGState", once(`<< /Type /ExtGState /${key} ${alpha} >>`))} gs\n`);
    };
    const setColor = (color: Rgba, stroke: boolean): void => {
      set(stroke ? "RG" : "rg", `${level(color.r)} ${level(color.g)} ${level(color.b)} ${stroke ? "RG" : "rg"}\n`);
      setAlpha(stroke ? "CA" : "ca", color.a);
    };
    const setStyle = (style: StrokeStyle): void => {
      set("w", `${fmt(style.width, 10 ** (places + 1))} w\n`);
      set("J", `${CAPS[style.cap]} J\n`);
      set("j", `${JOINS[style.join]} j\n`);
      set("d", `[${style.dash.map((part) => fmt(part, 10 ** places)).join(" ")}] 0 d\n`);
    };
    const trace = (path: Path): void => {
      for (const c of path) {
        for (let i = 1; i < c.length; i++) out.number(c[i] as number, places);
        out.text(c[0] === "Z" ? "h\n" : c[0] === "C" ? "c\n" : c[0] === "M" ? "m\n" : "l\n");
      }
    };
    const save = (): void => {
      stack.push({ state: { ...state }, matrix, places });
      out.text("q\n");
    };
    const restore = (depth = stack.length - 1): void => {
      while (stack.length > Math.max(0, depth)) {
        ({ state, matrix, places } = stack.pop()!);
        out.text("Q\n");
      }
    };
    const draw = (path: Path, paint: Paint, operator: string, style?: StrokeStyle): void => {
      if (!path.some((command) => command[0] !== "Z")) return;
      const stops: GradientStop[] =
        paint.kind === "solid"
          ? [{ at: 0, color: paint.color }]
          : paint.stops.map((stop) => ({ at: Math.min(1, Math.max(0, stop.at)), color: stop.color })).sort((a, b) => a.at - b.at);
      const first = stops[0];
      if (!first || stops.every((stop) => stop.color.a <= 0)) return;
      if (paint.kind === "solid") {
        setColor(first.color, Boolean(style));
        if (style) setStyle(style);
        trace(path);
        out.text(operator);
        return;
      }
      if (first.at > 0) stops.unshift({ at: 0, color: first.color });
      const last = stops[stops.length - 1]!;
      if (last.at < 1) stops.push({ at: 1, color: last.color });
      const even = stops.every((stop) => stop.color.a === first.color.a);
      const pattern = once(
        `<< /Type /Pattern /PatternType 2 /Shading ${once(shadingText(paint, stops, false))} 0 R /Matrix [${matrixText(matrix)}] >>`,
      );
      save();
      if (style) setStyle(style);
      setAlpha(style ? "CA" : "ca", even ? first.color.a : 1);
      if (!even) out.text(`${use("ExtGState", maskState(paint, stops, boundsText(path, 2 + (style?.width ?? 0))))} gs\n`);
      const [space, color] = style ? ["CS", "SCN"] : ["cs", "scn"];
      out.text(`/Pattern ${space} ${use("Pattern", pattern)} ${color}\n`);
      trace(path);
      out.text(operator);
      restore();
    };

    pageEnds.push(() => {
      const lists = Object.entries(resources)
        .filter(([, ids]) => ids.size)
        .map(([kind, ids]) => `/${kind} << ${Array.from(ids, (id) => `/R${id} ${id} 0 R`).join(" ")} >>`);
      const notes = links.length ? ` /Annots [${links.map((id) => `${id} 0 R`).join(" ")}]` : "";
      objects[page - 1]!.text = `<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 ${fmt(width)} ${fmt(height)}] /Resources << ${lists.join(" ")} >> /Contents ${pack("", out.finish())} 0 R${notes} >>`;
    });

    return {
      get depth() {
        return stack.length;
      },
      save,
      restore,
      transform(next) {
        matrix = mulMatrix(matrix, next);
        const scale = Math.max(...matrix.slice(0, 4).map(Math.abs));
        places = Math.min(6, Math.max(2, Math.ceil(Math.log10(scale * 20 || 1) - 1e-9)));
        out.text(`${matrixText(next)} cm\n`);
      },
      clip(path, evenOdd) {
        if (!path.length) return;
        trace(path);
        out.text(evenOdd ? "W* n\n" : "W n\n");
      },
      fill(path, paint, evenOdd) {
        draw(path, paint, evenOdd ? "f*\n" : "f\n");
      },
      stroke(path, paint, style) {
        if (style.width > 0) draw(path, paint, "S\n", style);
      },
      text(face, size, x, baseline, text, color, spacing = 0) {
        const data = fontData(face);
        if (!data || !text || size <= 0 || color.a <= 0) return;
        let font = fonts.get(data.id);
        if (!font) fonts.set(data.id, (font = { id: add(""), data, glyphs: new Map(), codes: new Map() }));
        setColor(color, false);
        out.text("BT\n");
        set("Tf", `${use("Font", font.id)} ${fmt(size)} Tf\n`);
        set("Tc", `${fmt(spacing)} Tc\n`);
        out.text(`1 0 ${fmt(data.slant)} -1 ${fmt(x, 10 ** places)} ${fmt(baseline, 10 ** places)} Tm\n<`);
        for (const letter of text) {
          const point = letter.codePointAt(0)!;
          let code = font.codes.get(point);
          if (!code) {
            const glyph = data.glyphId(point);
            if (glyph && !font.glyphs.has(glyph)) font.glyphs.set(glyph, point);
            font.codes.set(point, (code = hex4(glyph)));
          }
          out.text(code);
        }
        out.text("> Tj\nET\n");
      },
      image(image, box, alpha = 1, repeatOver) {
        let id = imageIds.get(image);
        if (id === undefined || box.w <= 0 || box.h <= 0 || alpha <= 0) return;
        if (!id) imageIds.set(image, (id = placeImage(image as DecodedImage)));
        save();
        setAlpha("ca", alpha);
        if (repeatOver) {
          const { x, y, w, h } = repeatOver;
          const { smask, mask } = image as DecodedImage;
          const seam = alpha < 1 || smask || mask ? 0 : TILE_OVERLAP;
          const [wide, tall] = [box.w, box.h].map((size) => fmt(1 + seam / size, 1e6));
          const place = matrixText(mulMatrix(matrix, [box.w, 0, 0, -box.h, box.x, box.y + box.h]));
          const pattern = pack(
            `/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 ${wide} ${tall}] /XStep 1 /YStep 1 /Matrix [${place}] /Resources << /XObject << /I ${id} 0 R >> >> `,
            encoder.encode(`${wide} 0 0 ${tall} 0 0 cm /I Do`),
          );
          out.text(`/Pattern cs ${use("Pattern", pattern)} scn\n`);
          trace([["M", x, y], ["L", x + w, y], ["L", x + w, y + h], ["L", x, y + h], ["Z"]]);
          out.text("f\n");
        } else out.text(`${matrixText([box.w, 0, 0, -box.h, box.x, box.y + box.h])} cm\n${use("XObject", id)} Do\n`);
        restore();
      },
      link(box, url) {
        if (!url || box.w <= 0 || box.h <= 0) return;
        const [a, b, c, d, e, f] = matrix;
        const xs = [0, a * box.w, c * box.h, a * box.w + c * box.h].map((x) => x + a * box.x + c * box.y + e);
        const ys = [0, b * box.w, d * box.h, b * box.w + d * box.h].map((y) => y + b * box.x + d * box.y + f);
        const area = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map((value) => fmt(value));
        links.push(
          add(
            `<< /Type /Annot /Subtype /Link /Rect [${area.join(" ")}] /Border [0 0 0] /A << /Type /Action /S /URI /URI (${uriText(url)}) >> >>`,
          ),
        );
      },
    };
  };

  const writeFont = ({ id, data, glyphs }: UsedFont): void => {
    const sorted = Array.from(glyphs).sort((a, b) => a[0] - b[0]);
    const usual = data.glyphWidth(0);
    const runs: string[] = [];
    let last = -2;
    for (const [glyph] of sorted) {
      const wide = data.glyphWidth(glyph);
      if (wide === usual) continue;
      if (glyph === last + 1) runs[runs.length - 1] += ` ${wide}`;
      else runs.push(`${glyph} [${wide}`);
      last = glyph;
    }
    const name = `/${data.postScriptName}`;
    const file = add(`<< /Length1 ${data.rawLength} /Filter /FlateDecode >>`, data.zlibBytes);
    const about = add(
      `<< /Type /FontDescriptor /FontName ${name} /Flags ${data.flags} /FontBBox [${data.bbox.join(" ")}] /ItalicAngle ${fmt(data.italicAngle)} /Ascent ${data.ascent} /Descent ${data.descent} /CapHeight ${data.capHeight} /StemV ${data.stemV} /FontFile2 ${file} 0 R >>`,
    );
    const inner = add(
      `<< /Type /Font /Subtype /CIDFontType2 /BaseFont ${name} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${about} 0 R /CIDToGIDMap /Identity /DW ${usual} /W [${runs.map((run) => `${run}]`).join(" ")}] >>`,
    );
    objects[id - 1]!.text = `<< /Type /Font /Subtype /Type0 /BaseFont ${name} /Encoding /Identity-H /DescendantFonts [${inner} 0 R] /ToUnicode ${pack("", encoder.encode(unicodeMap(sorted)))} 0 R >>`;
  };

  return {
    addPage,
    addImage: (bytes) => register(bytes, () => decodeImage(bytes)),
    addPixels: (rgba, width, height) => register(rgba, () => encodeRgbaPixels(rgba, width, height), width)!,
    finish() {
      for (const end of pageEnds.splice(0)) end();
      for (const font of fonts.values()) writeFont(font);
      objects[tree - 1]!.text = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;
      const chunks: Uint8Array[] = [];
      let length = 0;
      const write = (chunk: Uint8Array): void => {
        chunks.push(chunk);
        length += chunk.length;
      };
      write(encoder.encode(`%PDF-1.5\n${sourceComment && `${sourceComment}\n`}%`));
      write(Uint8Array.of(0xe2, 0xe3, 0xcf, 0xd3, 10));
      let table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
      objects.forEach(({ text, data }, i) => {
        table += `${String(length).padStart(10, "0")} 00000 n \n`;
        write(encoder.encode(`${i + 1} 0 obj\n${text}\n${data ? "stream\n" : "endobj\n"}`));
        if (!data) return;
        write(data);
        write(encoder.encode("\nendstream\nendobj\n"));
      });
      write(encoder.encode(`${table}trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${length}\n%%EOF\n`));
      const file = new Uint8Array(length);
      let at = 0;
      for (const chunk of chunks) {
        file.set(chunk, at);
        at += chunk.length;
      }
      return file;
    },
  };
}
