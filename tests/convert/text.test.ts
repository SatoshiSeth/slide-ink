import { describe, expect, it } from "vitest";
import { drawText } from "../../src/convert/text";
import type {
  ConvertHost,
  DrawScope,
  FontFace,
  Matrix,
  Paint,
  Path,
  PdfImage,
  Rect,
  Rgba,
  StrokeStyle,
  XmlNode,
} from "../../src/convert/types";
import { parseXml } from "../../src/convert/xml";

interface TextOp { text: string; x: number; y: number; size: number; face: string; color: Rgba; spacing?: number }

const COLORS: Record<string, Rgba> = {
  red: { r: 1, g: 0, b: 0, a: 1 },
  blue: { r: 0, g: 0, b: 1, a: 1 },
  hlink: { r: 0, g: 0.5, b: 1, a: 1 },
};
const colorOf = (node: XmlNode | undefined): Rgba | null => COLORS[(node?.name === "schemeClr" ? node : node?.children[0])?.attrs.val ?? ""] ?? null;

const faces = new Map<string, FontFace>();
const faceNames = new Map<FontFace, string>();
const face = (family: string, bold: boolean, italic: boolean): FontFace => {
  const name = family + (bold ? " bold" : "") + (italic ? " italic" : "");
  let made = faces.get(name);
  if (!made) {
    made = {
      ascent: 0.9,
      descent: -0.2,
      lineGap: 0,
      has: (code) => (code >= 32 && code < 0x250) || (code >= 0x590 && code < 0x600) || code === 0x2022 || code === 0x2264,
      advance: () => 0.5,
    };
    faces.set(name, made);
    faceNames.set(made, name);
  }
  return made;
};

interface Options {
  box?: Rect;
  styles?: string[];
  properties?: string;
  host?: ConvertHost;
  measure?: boolean;
  color?: Rgba;
  bold?: boolean;
  bytes?: Uint8Array;
}

function draw(body: string, options: Options = {}) {
  const texts: TextOp[] = [];
  const fills: { path: Path; paint: Paint }[] = [];
  const strokes: { path: Path; style: StrokeStyle }[] = [];
  const images: { image: PdfImage; box: Rect }[] = [];
  const links: { box: Rect; url: string }[] = [];
  const transforms: Matrix[] = [];
  const warnings: string[] = [];
  const root = parseXml(`<txBody>${body}</txBody>`);
  const scope: DrawScope = {
    page: {
      depth: 0,
      save: () => undefined,
      restore: () => undefined,
      clip: () => undefined,
      transform: (matrix) => void transforms.push(matrix),
      fill: (path, paint) => void fills.push({ path, paint }),
      stroke: (path, _paint, style) => void strokes.push({ path, style }),
      text: (used, size, x, y, text, color, spacing) => void texts.push({ text, x, y, size, face: faceNames.get(used)!, color, spacing }),
      image: (image, box) => void images.push({ image, box }),
      link: (box, url) => void links.push({ box, url }),
    },
    pdf: {
      addPage: () => { throw new Error("unused"); },
      addImage: () => ({ width: 20, height: 10 }),
      addPixels: (_rgba, width, height) => ({ width, height }),
      finish: () => new Uint8Array(),
    },
    fonts: { face },
    host: options.host ?? {},
    pack: { part: () => null, bytes: () => options.bytes ?? null },
    part: { path: "slide", root, target: (id) => (id === "web" ? "https://example.com/" : id === "pic" ? "media/a.png" : null), targetOfType: () => null },
    theme: { format: { fills: [], lines: [], effects: [], backgrounds: [] }, color: colorOf, fontFamily: (name) => (name.startsWith("+") ? "Arial" : name) },
    slideNumber: 7,
    paint: () => null,
    line: () => null,
    warn: (message) => void warnings.push(message),
  };
  const { height } = drawText(
    scope,
    {
      body: root,
      box: options.box ?? { x: 0, y: 0, w: 200, h: 100 },
      styles: (options.styles ?? []).map(parseXml),
      bodyProperties: [parseXml(options.properties ?? "<bodyPr/>")],
      defaultColor: options.color,
      forceBold: options.bold,
    },
    options.measure,
  );
  return { texts, fills, strokes, images, links, transforms, warnings, height, words: texts.map((op) => op.text) };
}

const FLAT = '<bodyPr lIns="0" tIns="0" rIns="0" bIns="0"/>';
const run = (text: string, attrs = 'sz="1000"', inner = ""): string => `<r><rPr ${attrs}>${inner}</rPr><t>${text}</t></r>`;
const para = (runs: string, pPr = ""): string => `<p>${pPr}${runs}</p>`;
const flat = (body: string, options: Options = {}) => draw(body, { properties: FLAT, ...options });
const raster: ConvertHost = {
  textAdvance: (text, _family, size) => [...text].length * size,
  rasterText: (text, _family, size) => ({ rgba: new Uint8ClampedArray(4), width: [...text].length * size, height: size, advance: [...text].length * size, ascent: size, scale: 1 }),
};

describe("line pitch", () => {
  it("places lines 1.2 font sizes apart with the baseline one size below the top", () => {
    const { texts, height } = flat(para(`${run("one")}<br/>${run("two")}`));
    expect(texts.map((op) => op.y)).toEqual([10, 22]);
    expect(height).toBe(24);
  });

  it("shrinks the descent together with a line height under 100 percent", () => {
    const { texts } = flat(para(`${run("one")}<br/>${run("two")}`, '<pPr><lnSpc><spcPct val="50000"/></lnSpc></pPr>'));
    expect(texts[0]!.y).toBeCloseTo(4.8);
    expect(texts[1]!.y).toBeCloseTo(10.8);
  });

  it("uses exact line heights as written", () => {
    const { texts } = flat(para(`${run("one")}<br/>${run("two")}`, '<pPr><lnSpc><spcPts val="3000"/></lnSpc></pPr>'));
    expect(texts[1]!.y - texts[0]!.y).toBe(30);
  });

  it("applies stored autofit values to sizes, lines and paragraph gaps", () => {
    const properties = '<bodyPr lIns="0" tIns="0" rIns="0" bIns="0"><normAutofit fontScale="75000" lnSpcReduction="10000"/></bodyPr>';
    const gap = '<pPr><spcBef><spcPct val="50000"/></spcBef></pPr>';
    const { texts } = draw(para(run("one", 'sz="2000"')) + para(run("two", 'sz="2000"'), gap), { properties });
    expect(texts[0]!.size).toBe(15);
    expect(texts[1]!.y - texts[0]!.y).toBeCloseTo(15 * 1.2 * 0.9 + 20 * 0.5 * 0.9);
  });

  it("keeps the full height of empty paragraphs when autofit cuts line spacing", () => {
    const properties = '<bodyPr lIns="0" tIns="0" rIns="0" bIns="0"><normAutofit lnSpcReduction="20000"/></bodyPr>';
    const { texts } = draw('<p><endParaRPr sz="2000"/></p>'.repeat(3) + para(run("under a picture", 'sz="2000"')), { properties });
    const alone = draw(para(run("under a picture", 'sz="2000"')), { properties }).texts[0]!.y;
    expect(texts[0]!.y - alone).toBeCloseTo(3 * 20 * 1.2);
  });

  it("ignores space before the first paragraph unless the body asks for it", () => {
    const body = para(run("one"), '<pPr><spcBef><spcPts val="500"/></spcBef></pPr>');
    expect(flat(body).texts[0]!.y).toBe(10);
    expect(flat(body, { properties: '<bodyPr tIns="0" spcFirstLastPara="1"/>' }).texts[0]!.y).toBe(15);
  });

  it("gives an empty paragraph the height of its end mark", () => {
    expect(flat('<p><endParaRPr sz="2000"/></p>').height).toBe(24);
  });

  it("measures without drawing", () => {
    const { texts, height } = flat(para(run("one")), { measure: true });
    expect(texts).toEqual([]);
    expect(height).toBe(12);
  });
});

describe("line breaking", () => {
  const box = { x: 0, y: 0, w: 50, h: 100 };

  it("wraps at spaces and drops the space at the end of the line", () => {
    expect(flat(para(run("aaaa bbbb cccc")), { box }).words).toEqual(["aaaa bbbb", "cccc"]);
  });

  it("never breaks a word where two runs meet", () => {
    const { texts } = flat(para(run("aaaaaa bb") + run("cccc", 'sz="1000" b="1"')), { box });
    expect(texts.map((op) => [op.text, op.y])).toEqual([["aaaaaa", 10], ["bb", 22], ["cccc", 22]]);
  });

  it("splits a word only when it is wider than a line", () => {
    expect(flat(para(run("aaaaaaaaaaaa")), { box }).words).toEqual(["aaaaaaaaaa", "aa"]);
  });

  it("breaks after a hyphen", () => {
    expect(flat(para(run("aaaaaa-bbbbbb")), { box }).words).toEqual(["aaaaaa-", "bbbbbb"]);
  });

  it("keeps everything on one line without wrapping", () => {
    expect(flat(para(run("aaaa bbbb cccc")), { box, properties: '<bodyPr wrap="none"/>' }).words).toEqual(["aaaa bbbb cccc"]);
  });

  it("keeps closing marks with the Japanese character before them", () => {
    const { images } = flat(para(run("\u65e5\u672c\u8a9e\u3002\u65e5")), { box: { x: 0, y: 0, w: 30, h: 100 }, host: raster });
    expect(images.map(({ box: at }) => [at.w, at.y])).toEqual([[20, 0], [30, 12]]);
  });

  it("tightens fonts with the widths of Calibri", () => {
    const calibri = flat(para(run("aaaa", 'sz="1000"', '<latin typeface="Calibri"/>'))).texts[0]!;
    expect(calibri.spacing).toBeCloseTo(-0.024);
    expect(flat(para(run("aaaa"))).texts[0]!.spacing).toBeUndefined();
  });
});

describe("alignment", () => {
  const box = { x: 10, y: 0, w: 100, h: 100 };
  const at = (algn: string, extra = ""): number[] => flat(para(run("aa bb"), `<pPr algn="${algn}" ${extra}/>`), { box }).texts.map((op) => op.x);

  it("aligns lines inside the box", () => {
    expect(at("l")).toEqual([10]);
    expect(at("ctr")).toEqual([47.5]);
    expect(at("r")).toEqual([85]);
  });

  it("stretches spaces in every justified line but the last", () => {
    const { texts } = flat(para(run("aaaa bbbb cccc"), '<pPr algn="just"/>'), { box: { x: 0, y: 0, w: 55, h: 100 } });
    const second = texts.find((op) => op.text === "bbbb")!;
    expect(second.x + 20).toBeCloseTo(55);
    expect(texts.at(-1)).toMatchObject({ text: "cccc", x: 0 });
  });

  it("anchors the text block", () => {
    const y = (anchor: string): number => flat(para(run("a")), { properties: `<bodyPr tIns="0" bIns="0" anchor="${anchor}"/>` }).texts[0]!.y;
    expect([y("t"), y("ctr"), y("b")]).toEqual([10, 54, 98]);
  });

  it("follows tab stops", () => {
    const tabs = '<pPr><tabLst><tab pos="635000" algn="l"/><tab pos="1270000" algn="r"/></tabLst></pPr>';
    expect(flat(para(run("a\tb\tcc"), tabs)).texts.map((op) => op.x)).toEqual([0, 50, 90]);
  });

  it("splits text over columns", () => {
    const { texts } = draw(para(run("a")) + para(run("b")), { box: { x: 0, y: 0, w: 100, h: 12 }, properties: '<bodyPr lIns="0" tIns="0" rIns="0" bIns="0" numCol="2"/>' });
    expect(texts.map((op) => [op.x, op.y])).toEqual([[0, 10], [50, 10]]);
  });

  it("turns vertical text", () => {
    const box = { x: 10, y: 20, w: 30, h: 80 };
    expect(draw(para(run("a")), { box, properties: '<bodyPr vert="vert"/>' }).transforms).toEqual([[0, 1, -1, 0, 40, 20]]);
    expect(draw(para(run("a")), { box, properties: '<bodyPr vert="vert270"/>' }).transforms).toEqual([[0, -1, 1, 0, 10, 100]]);
  });
});

describe("style cascade", () => {
  const style = (name: string, attrs: string): string => `<${name}><lvl1pPr><defRPr ${attrs}/></lvl1pPr></${name}>`;

  it("lets the nearest level win and accepts an explicit off", () => {
    const styles = [style("bodyStyle", 'i="1" b="1" sz="1000"'), style("lstStyle", 'i="0"')];
    expect(flat(para(run("a", "")), { styles }).texts[0]).toMatchObject({ face: "Arial bold", size: 10 });
    expect(flat(para(run("a", 'b="0"')), { styles }).texts[0]!.face).toBe("Arial");
  });

  it("skips the default text style in title and body placeholders", () => {
    const base = style("defaultTextStyle", 'i="1"');
    expect(flat(para(run("a", "")), { styles: [base] }).texts[0]!.face).toBe("Arial italic");
    expect(flat(para(run("a", "")), { styles: [base, style("titleStyle", 'sz="1000"')] }).texts[0]!.face).toBe("Arial");
  });

  it("uses the colour and weight of a table cell unless a run sets its own", () => {
    const red = '<solidFill><schemeClr val="red"/></solidFill>';
    const { texts } = flat(para(run("a") + run("b", 'b="0"', red)), { color: COLORS.blue, bold: true });
    expect(texts.map((op) => [op.face, op.color])).toEqual([["Arial bold", COLORS.blue], ["Arial", COLORS.red]]);
  });

  it("draws capitals, small capitals and raised text", () => {
    expect(flat(para(run("ab", 'sz="1000" cap="all"'))).words).toEqual(["AB"]);
    expect(flat(para(run("Ab", 'sz="1000" cap="small"'))).texts.map((op) => [op.text, op.size])).toEqual([["A", 10], ["B", 8]]);
    const raised = flat(para(run("a", 'sz="1000" baseline="30000"'))).texts[0]!;
    expect(raised.size).toBeCloseTo(6.6);
    expect(raised.y).toBe(7);
  });

  it("underlines and links hyperlinks", () => {
    const { texts, links, strokes } = flat(para(run("site", 'sz="1000"', '<hlinkClick r:id="web"/>')));
    expect(texts[0]!.color).toEqual(COLORS.hlink);
    expect(links).toEqual([{ url: "https://example.com/", box: { x: 0, y: 0, w: 20, h: 12 } }]);
    expect(strokes).toHaveLength(1);
  });

  it("fills in the slide number", () => {
    expect(flat('<p><fld type="slidenum"><t>1</t></fld></p>').words).toEqual(["7"]);
  });
});

describe("symbol fonts", () => {
  const symbol = '<latin typeface="Symbol"/>';

  it("maps every character of a run set in Symbol", () => {
    expect(flat(para(run("\u00a3", 'sz="1000"', symbol))).words).toEqual(["\u2264"]);
  });

  it("maps only symbol codes of a run with a separate symbol font", () => {
    const { words } = flat(para(run("x \uf0a3 y", 'sz="1000"', '<sym typeface="Symbol"/>')));
    expect(words.join("")).toBe("x \u2264 y");
  });

  it("leaves normal text alone", () => {
    expect(flat(para(run("x = y + 1"))).words).toEqual(["x = y + 1"]);
  });

  it("draws marks that no font has as shapes", () => {
    const { fills, warnings } = flat(para(run("\uf0fc", 'sz="1000"', '<latin typeface="Wingdings"/>')));
    expect(fills).toHaveLength(1);
    expect(warnings).toEqual([]);
  });
});

describe("right-to-left text", () => {
  const rtl = '<pPr rtl="1"/>';
  const box = { x: 0, y: 0, w: 100, h: 100 };
  const inOrder = (texts: TextOp[]): string => [...texts].sort((a, b) => a.x - b.x).map((op) => op.text).join("|");

  it("keeps Latin words and numbers in reading order", () => {
    const { texts } = flat(para(run("Math 101"), rtl), { box });
    expect(inOrder(texts).replace(/\|/g, "")).toBe("Math 101");
    expect(Math.max(...texts.map((op) => op.x + op.text.length * 5))).toBe(100);
  });

  it("orders Hebrew runs around Latin words", () => {
    const { texts } = flat(para(run("\u05d0\u05d1 abc \u05d2"), rtl), { box });
    const flatText = inOrder(texts).replace(/\|/g, "");
    expect(flatText.indexOf("\u05d2")).toBeLessThan(flatText.indexOf("abc"));
    expect(flatText.indexOf("abc")).toBeLessThan(flatText.indexOf("\u05d0"));
  });

  it("mirrors brackets around right-to-left words only", () => {
    expect(inOrder(flat(para(run("(\u05d0)"), rtl), { box }).texts).replace(/\|/g, "")).toBe("(\u05d0)");
    expect(inOrder(flat(para(run("(a)"), rtl), { box }).texts).replace(/\|/g, "")).toBe("(a)");
  });

  it("puts the bullet on the right", () => {
    const pPr = '<pPr rtl="1" marL="254000" indent="-254000"><buChar char="*"/></pPr>';
    const { texts } = flat(para(run("abc"), pPr), { box });
    expect(texts.map((op) => [op.text, op.x])).toEqual([["*", 95], ["abc", 65]]);
  });
});

describe("bullets", () => {
  const auto = (type: string, more = ""): string => `<pPr marL="254000" indent="-254000"><buAutoNum type="${type}" ${more}/></pPr>`;
  const marks = (type: string, more = ""): string[] => flat(para(run("a"), auto(type, more)) + para(run("a"), auto(type, more))).words.filter((text) => text !== "a");

  it("hangs the bullet before the text", () => {
    const { texts } = flat(para(run("a"), '<pPr marL="254000" indent="-127000"><buChar char="*"/></pPr>'));
    expect(texts.map((op) => op.x)).toEqual([10, 20]);
  });

  it("numbers paragraphs in every common scheme", () => {
    expect(marks("arabicPeriod")).toEqual(["1.", "2."]);
    expect(marks("alphaLcParenR", 'startAt="26"')).toEqual(["z)", "aa)"]);
    expect(marks("romanUcParenBoth", 'startAt="4"')).toEqual(["(IV)", "(V)"]);
    expect(marks("arabicPlain")).toEqual(["1", "2"]);
  });

  it("restarts nested numbers but continues the outer ones", () => {
    const nested = '<pPr lvl="1"><buAutoNum type="arabicPeriod"/></pPr>';
    const outer = auto("arabicPeriod");
    const body = [outer, nested, nested, outer, nested].map((pPr) => para(run("a"), pPr)).join("");
    expect(flat(body, { box: { x: 0, y: 0, w: 200, h: 200 } }).words.filter((text) => text !== "a")).toEqual(["1.", "1.", "2.", "2.", "1."]);
  });

  it("shows no bullet for an empty paragraph", () => {
    expect(flat(para("", '<pPr><buChar char="*"/></pPr>')).words).toEqual([]);
  });

  it("draws picture bullets at the height of the text", () => {
    const pPr = '<pPr marL="254000" indent="-254000"><buBlip><blip r:embed="pic"/></buBlip></pPr>';
    const { images, words } = flat(para(run("a"), pPr), { bytes: new Uint8Array(1) });
    expect(words).toEqual(["a"]);
    expect(images[0]!.box).toEqual({ x: 0, y: 1, w: 20, h: 10 });
  });
});

describe("characters no font has", () => {
  it("lets the host draw them once and reuses the picture", () => {
    const { images, warnings } = flat(para(run("\u65e5")) + para(run("\u65e5")), { host: raster });
    expect(images).toHaveLength(2);
    expect(images[0]!.image).toBe(images[1]!.image);
    expect(warnings).toEqual([]);
  });

  it("skips them with a warning without a host", () => {
    const { words, warnings } = flat(para(run("a\u65e5b")));
    expect(words).toEqual(["ab"]);
    expect(warnings).toHaveLength(1);
  });
});
