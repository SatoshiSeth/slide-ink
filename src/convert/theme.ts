import type { Part, Rgba, ThemeScope, XmlNode } from "./types";
import { child, path } from "./xml";

const PRESET_COLORS =
  "aliceblueF0F8FFantiquewhiteFAEBD7aqua00FFFFaquamarine7FFFD4azureF0FFFFbeigeF5F5DCbisqueFFE4C4black000000" +
  "blanchedalmondFFEBCDblue0000FFblueviolet8A2BE2brownA52A2AburlywoodDEB887cadetblue5F9EA0chartreuse7FFF00" +
  "chocolateD2691EcoralFF7F50cornflowerblue6495EDcornsilkFFF8DCcrimsonDC143Ccyan00FFFFdarkblue00008B" +
  "darkcyan008B8BdarkgoldenrodB8860BdarkgrayA9A9A9darkgreen006400darkkhakiBDB76Bdarkmagenta8B008B" +
  "darkolivegreen556B2FdarkorangeFF8C00darkorchid9932CCdarkred8B0000darksalmonE9967Adarkseagreen8FBC8F" +
  "darkslateblue483D8Bdarkslategray2F4F4Fdarkturquoise00CED1darkviolet9400D3deeppinkFF1493deepskyblue00BFFF" +
  "dimgray696969dodgerblue1E90FFfirebrickB22222floralwhiteFFFAF0forestgreen228B22fuchsiaFF00FFgainsboroDCDCDC" +
  "ghostwhiteF8F8FFgoldFFD700goldenrodDAA520gray808080green008000greenyellowADFF2FhoneydewF0FFF0hotpinkFF69B4" +
  "indianredCD5C5Cindigo4B0082ivoryFFFFF0khakiF0E68ClavenderE6E6FAlavenderblushFFF0F5lawngreen7CFC00" +
  "lemonchiffonFFFACDlightblueADD8E6lightcoralF08080lightcyanE0FFFFlightgoldenrodyellowFAFAD2lightgrayD3D3D3" +
  "lightgreen90EE90lightpinkFFB6C1lightsalmonFFA07Alightseagreen20B2AAlightskyblue87CEFAlightslategray778899" +
  "lightsteelblueB0C4DElightyellowFFFFE0lime00FF00limegreen32CD32linenFAF0E6magentaFF00FFmaroon800000" +
  "medaquamarine66CDAAmedblue0000CDmedorchidBA55D3medpurple9370DBmedseagreen3CB371medslateblue7B68EE" +
  "medspringgreen00FA9Amedturquoise48D1CCmedvioletredC71585midnightblue191970mintcreamF5FFFAmistyroseFFE4E1" +
  "moccasinFFE4B5navajowhiteFFDEADnavy000080oldlaceFDF5E6olive808000olivedrab6B8E23orangeFFA500orangeredFF4500" +
  "orchidDA70D6palegoldenrodEEE8AApalegreen98FB98paleturquoiseAFEEEEpalevioletredDB7093papayawhipFFEFD5" +
  "peachpuffFFDAB9peruCD853FpinkFFC0CBplumDDA0DDpowderblueB0E0E6purple800080redFF0000rosybrownBC8F8F" +
  "royalblue4169E1saddlebrown8B4513salmonFA8072sandybrownF4A460seagreen2E8B57seashellFFF5EEsiennaA0522D" +
  "silverC0C0C0skyblue87CEEBslateblue6A5ACDslategray708090snowFFFAFAspringgreen00FF7Fsteelblue4682B4tanD2B48C" +
  "teal008080thistleD8BFD8tomatoFF6347turquoise40E0D0violetEE82EEwheatF5DEB3whiteFFFFFFwhitesmokeF5F5F5" +
  "yellowFFFF00yellowgreen9ACD32";

const COLOR_MAP: Readonly<Record<string, string>> = { bg1: "lt1", tx1: "dk1", bg2: "lt2", tx2: "dk2" };
const FULL_TURN = 21600000;
const LUMA = [0.299, 0.587, 0.114] as const;

type Triple = [number, number, number];

export interface ThemeData extends ThemeScope {
  readonly schemes: Readonly<Record<string, XmlNode | undefined>>;
  readonly map: Readonly<Record<string, string>>;
}

export const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);

export function parsePercent(raw: string | undefined, fallback = 0): number {
  const value = raw?.trim() ? (raw.includes("%") ? parseFloat(raw) / 100 : Number(raw) / 100000) : fallback;
  return Number.isFinite(value) ? value : fallback;
}

const toLinear = (value: number): number => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
const toSrgb = (value: number): number =>
  value <= 0.0031308 ? Math.max(0, value * 12.92) : Math.min(1, 1.055 * value ** (1 / 2.4) - 0.055);

export const luminance = (r: number, g: number, b: number): number => r * LUMA[0] + g * LUMA[1] + b * LUMA[2];

const mapColor = ({ r, g, b, a }: Rgba, change: (value: number) => number): Rgba => ({
  r: clamp01(change(r)),
  g: clamp01(change(g)),
  b: clamp01(change(b)),
  a,
});

export const tintColor = (color: Rgba, keep: number): Rgba =>
  mapColor(color, (value) => toSrgb(keep * toLinear(value) + 1 - keep));
export const shadeColor = (color: Rgba, keep: number): Rgba =>
  mapColor(color, (value) => toSrgb(keep * toLinear(value)));

function toHsl({ r, g, b }: Rgba): Triple {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, d / (l > 0.5 ? 2 - max - min : max + min), l];
}

function fromHsl([h, s, l]: Triple, a: number): Rgba {
  const reach = s * Math.min(l, 1 - l);
  const channel = (offset: number): number => {
    const k = (offset + h * 12) % 12;
    return clamp01(l - reach * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  };
  return { r: channel(0), g: channel(8), b: channel(4), a };
}

function parseHex(hex: string | undefined): Rgba | null {
  const value = /^#?[\da-f]{6}/i.test(hex ?? "") ? parseInt(hex!.replace("#", "").slice(0, 6), 16) : NaN;
  if (Number.isNaN(value)) return null;
  return { r: (value >> 16) / 255, g: ((value >> 8) & 255) / 255, b: (value & 255) / 255, a: 1 };
}

function parsePreset(name = ""): Rgba | null {
  const key = name
    .toLowerCase()
    .replace(/^dk/, "dark")
    .replace(/^lt/, "light")
    .replace("medium", "med")
    .replace("grey", "gray");
  return parseHex(new RegExp(`(?:^|[\\dA-F])${key}([\\dA-F]{6})`).exec(PRESET_COLORS)?.[1]);
}

const SPECIAL: Readonly<Record<string, (color: Rgba, amount: number) => Rgba>> = {
  tint: tintColor,
  shade: shadeColor,
  gray: (color) => mapColor(color, () => luminance(color.r, color.g, color.b)),
  inv: (color) => mapColor(color, (value) => 1 - value),
  gamma: (color) => mapColor(color, toSrgb),
  invGamma: (color) => mapColor(color, toLinear),
  comp: (color) => {
    const [h, s, l] = toHsl(color);
    return fromHsl([(h + 0.5) % 1, s, l], color.a);
  },
};

function modify(color: Rgba, { name, attrs }: XmlNode): Rgba {
  const amount = parsePercent(attrs.val, 1);
  const special = SPECIAL[name];
  if (special) return special(color, amount);
  const [, kind, how] = /^(hue|sat|lum|alpha)(Mod|Off)?$/.exec(name) ?? [];
  if (!kind) return color;
  const channel = ["hue", "sat", "lum", "alpha"].indexOf(kind);
  const parts = [...toHsl(color), color.a];
  const step = kind === "hue" && how !== "Mod" ? Number(attrs.val ?? 0) / FULL_TURN : amount;
  const value = how === "Mod" ? parts[channel]! * step : how === "Off" ? parts[channel]! + step : step;
  if (kind === "alpha") return { ...color, a: clamp01(value) };
  parts[channel] = kind === "hue" ? ((value % 1) + 1) % 1 : kind === "sat" ? Math.max(0, value) : clamp01(value);
  return fromHsl(parts as unknown as Triple, color.a);
}

function directColor({ name, attrs }: XmlNode): Rgba | null {
  switch (name) {
    case "srgbClr":
      return parseHex(attrs.val);
    case "sysClr":
      return parseHex(attrs.lastClr) ?? parseHex(attrs.val === "window" ? "FFFFFF" : "000000");
    case "prstClr":
      return parsePreset(attrs.val);
    case "hslClr":
      return fromHsl([Number(attrs.hue ?? 0) / FULL_TURN, parsePercent(attrs.sat), parsePercent(attrs.lum)], 1);
    case "scrgbClr": {
      const [r, g, b] = [attrs.r, attrs.g, attrs.b].map((value) => toSrgb(parsePercent(value))) as Triple;
      return { r, g, b, a: 1 };
    }
    default:
      return null;
  }
}

const isColor = ({ name }: XmlNode): boolean => /^(srgb|scheme|sys|prst|hsl|scrgb)Clr$/.test(name);

export function createTheme(part: Part | null, colorMap?: XmlNode, base?: ThemeData): ThemeData {
  const override = colorMap?.name === "clrMapOvr" ? child(colorMap, "overrideClrMapping") : colorMap;
  if (base && !part && !override) return base;
  const elements = path(part?.root, "themeElements") ?? part?.root;
  const schemes = Object.fromEntries(
    ["clrScheme", "fontScheme", "fmtScheme"].map((name) => [name, child(elements, name) ?? base?.schemes[name]]),
  );
  const map = { ...(base?.map ?? COLOR_MAP), ...override?.attrs };
  const slots = new Map<string, Rgba | null>();

  const color = (node: XmlNode | undefined, placeholder?: Rgba): Rgba | null => {
    const source = node && isColor(node) ? node : node?.children.find(isColor);
    if (!source) return null;
    let found = directColor(source);
    if (source.name === "schemeClr") {
      const name = source.attrs.val ?? "";
      const slot = map[name] ?? name;
      if (!slots.has(slot)) slots.set(slot, color(child(schemes.clrScheme, slot)));
      found = name === "phClr" ? (placeholder ?? null) : slots.get(slot)!;
    }
    return found && source.children.reduce(modify, found);
  };

  const list = (name: string): readonly XmlNode[] => child(schemes.fmtScheme, name)?.children ?? [];
  return {
    schemes,
    map,
    color,
    format: {
      fills: list("fillStyleLst"),
      lines: list("lnStyleLst"),
      effects: list("effectStyleLst"),
      backgrounds: list("bgFillStyleLst"),
    },
    fontFamily: (typeface) => {
      const [, kind, script] = /^\+(mj|mn)-(lt|ea|cs)$/.exec(typeface) ?? [];
      if (!kind) return typeface;
      const fonts = child(schemes.fontScheme, kind === "mj" ? "majorFont" : "minorFont");
      const face = (name: string): string | undefined => child(fonts, name)?.attrs.typeface;
      return (script !== "lt" && face(script!)) || face("latin") || (kind === "mj" ? "Calibri Light" : "Calibri");
    },
  };
}
