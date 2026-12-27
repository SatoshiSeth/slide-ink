import { describe, expect, it } from "vitest";
import { parseXml } from "../../src/convert/xml";
import { createTheme } from "../../src/convert/theme";
import { arrowHead, resolveLine, resolvePaint, shadePaint, styleFill } from "../../src/convert/paint";
import type { Part } from "../../src/convert/types";

const THEME_XML = `
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <a:themeElements>
    <a:clrScheme name="Test">
      <a:dk1><a:sysClr val="windowText" lastClr="112233"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="1F497D"/></a:dk2>
      <a:lt2><a:srgbClr val="EEECE1"/></a:lt2>
      <a:accent1><a:srgbClr val="4F81BD"/></a:accent1>
      <a:accent2><a:srgbClr val="C0504D"/></a:accent2>
      <a:accent3><a:srgbClr val="9BBB59"/></a:accent3>
      <a:accent4><a:srgbClr val="8064A2"/></a:accent4>
      <a:accent5><a:srgbClr val="4BACC6"/></a:accent5>
      <a:accent6><a:srgbClr val="F79646"/></a:accent6>
      <a:hlink><a:srgbClr val="0000FF"/></a:hlink>
      <a:folHlink><a:srgbClr val="800080"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="TestFonts">
      <a:majorFont><a:latin typeface="Cambria"/><a:ea typeface="MS Mincho"/><a:cs typeface="Arial"/></a:majorFont>
      <a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="MS Gothic"/><a:cs typeface="Times New Roman"/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="TestFmt">
      <a:fillStyleLst>
        <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>
        <a:gradFill>
          <a:gsLst>
            <a:gs pos="0"><a:schemeClr val="phClr"><a:tint val="50000"/></a:schemeClr></a:gs>
            <a:gs pos="100000"><a:schemeClr val="phClr"><a:shade val="50000"/></a:schemeClr></a:gs>
          </a:gsLst>
          <a:lin ang="5400000" scaled="1"/>
        </a:gradFill>
      </a:fillStyleLst>
      <a:lnStyleLst>
        <a:ln w="25400" cap="rnd">
          <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>
          <a:prstDash val="dash"/>
          <a:round/>
        </a:ln>
      </a:lnStyleLst>
      <a:effectStyleLst/>
      <a:bgFillStyleLst>
        <a:solidFill><a:schemeClr val="phClr"><a:lumMod val="90000"/></a:schemeClr></a:solidFill>
      </a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>`;

function makeThemePart(): Part {
  return {
    path: "ppt/theme/theme1.xml",
    root: parseXml(THEME_XML),
    target: () => null,
    targetOfType: () => null,
  };
}

describe("theme", () => {
  it("resolves all color types, clrMap overrides, and font references", () => {
    const theme = createTheme(makeThemePart());
    const tx1 = theme.color(parseXml('<a:schemeClr val="tx1"/>'))!;
    expect(Math.round(tx1.r * 255)).toBe(0x11);
    expect(Math.round(tx1.g * 255)).toBe(0x22);
    expect(Math.round(tx1.b * 255)).toBe(0x33);

    const swapped = createTheme(
      null,
      parseXml('<p:clrMapOvr><a:overrideClrMapping tx1="lt1" bg1="dk1"/></p:clrMapOvr>'),
      theme,
    );
    expect(createTheme(null, parseXml("<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>"), theme)).toBe(theme);
    const swappedTx1 = swapped.color(parseXml('<a:schemeClr val="tx1"/>'))!;
    expect(swappedTx1).toEqual({ r: 1, g: 1, b: 1, a: 1 });

    const prst = theme.color(parseXml('<a:prstClr val="crimson"/>'))!;
    expect(Math.round(prst.r * 255)).toBe(0xdc);
    expect(Math.round(prst.g * 255)).toBe(0x14);
    expect(Math.round(prst.b * 255)).toBe(0x3c);

    const hsl = theme.color(parseXml('<a:hslClr hue="0" sat="100%" lum="50%"/>'))!;
    expect(hsl.r).toBeCloseTo(1, 3);
    expect(hsl.g).toBeCloseTo(0, 3);
    expect(hsl.b).toBeCloseTo(0, 3);

    const scrgb = theme.color(parseXml('<a:scrgbClr r="50000" g="0" b="100000"/>'))!;
    expect(scrgb.r).toBeGreaterThan(0.7);
    expect(scrgb.b).toBeCloseTo(1, 3);

    expect(theme.fontFamily("+mj-lt")).toBe("Cambria");
    expect(theme.fontFamily("+mn-lt")).toBe("Calibri");
    expect(theme.fontFamily("+mj-ea")).toBe("MS Mincho");
    expect(theme.fontFamily("+mn-ea")).toBe("MS Gothic");
    expect(theme.fontFamily("Helvetica")).toBe("Helvetica");
  });

  it("matches PowerPoint linear-RGB tint/shade and HSL modifiers", () => {
    const theme = createTheme(makeThemePart());
    const tinted = theme.color(parseXml('<a:srgbClr val="000000"><a:tint val="50000"/></a:srgbClr>'))!;
    expect(Math.round(tinted.r * 255)).toBe(188);

    const shaded = theme.color(parseXml('<a:srgbClr val="FFFFFF"><a:shade val="50%"/></a:srgbClr>'))!;
    expect(Math.round(shaded.r * 255)).toBe(188);

    const lum = theme.color(parseXml('<a:srgbClr val="4F81BD"><a:lumMod val="60000"/><a:lumOff val="40000"/></a:srgbClr>'))!;
    expect(lum.r).toBeGreaterThan(0.5);

    const alpha = theme.color(parseXml('<a:srgbClr val="FF0000"><a:alpha val="50%"/><a:alphaMod val="50000"/></a:srgbClr>'))!;
    expect(alpha.a).toBeCloseTo(0.25, 3);

    const gray = theme.color(parseXml('<a:srgbClr val="FF0000"><a:gray/></a:srgbClr>'))!;
    expect(gray.r).toBeCloseTo(0.299, 3);
    expect(gray.g).toBeCloseTo(0.299, 3);

    const comp = theme.color(parseXml('<a:srgbClr val="FF0000"><a:comp/></a:srgbClr>'))!;
    expect(comp.r).toBeCloseTo(0, 3);
    expect(comp.g).toBeCloseTo(1, 3);
    expect(comp.b).toBeCloseTo(1, 3);

    const inv = theme.color(parseXml('<a:srgbClr val="336699"><a:inv/></a:srgbClr>'))!;
    expect(Math.round(inv.r * 255)).toBe(0xcc);
    expect(Math.round(inv.g * 255)).toBe(0x99);
    expect(Math.round(inv.b * 255)).toBe(0x66);
  });
});

describe("paint", () => {
  it("resolves gradients (scaled linear & radial), patterns, style refs, lines, and arrows", () => {
    const theme = createTheme(makeThemePart());
    const box = { x: 0, y: 0, w: 200, h: 50 };

    const scaled = resolvePaint(
      parseXml(
        '<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100%"><a:srgbClr val="0000FF"/></a:gs></a:gsLst><a:lin ang="2700000" scaled="1"/></a:gradFill>',
      ),
      box,
      theme,
    );
    expect(scaled?.kind).toBe("linear");
    if (scaled?.kind === "linear") {
      expect(Math.abs(scaled.y2 - scaled.y1)).toBeGreaterThan(Math.abs(scaled.x2 - scaled.x1));
    }

    const radial = resolvePaint(
      parseXml(
        '<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="FFFFFF"/></a:gs><a:gs pos="100000"><a:srgbClr val="000000"/></a:gs></a:gsLst><a:path path="circle"><a:fillToRect l="50000" t="50000" r="50000" b="50000"/></a:path></a:gradFill>',
      ),
      box,
      theme,
    );
    expect(radial?.kind).toBe("radial");
    if (radial?.kind === "radial") {
      expect(radial.cx).toBeCloseTo(100, 3);
      expect(radial.cy).toBeCloseTo(25, 3);
    }

    const patt = resolvePaint(
      parseXml('<a:pattFill prst="pct20"><a:fgClr><a:srgbClr val="000000"/></a:fgClr><a:bgClr><a:srgbClr val="FFFFFF"/></a:bgClr></a:pattFill>'),
      box,
      theme,
    );
    expect(patt?.kind).toBe("solid");
    if (patt?.kind === "solid") expect(patt.color.r).toBeCloseTo(0.8, 2);

    const fillRef = styleFill(parseXml('<a:fillRef idx="2"><a:schemeClr val="accent1"/></a:fillRef>'), theme);
    expect(resolvePaint(fillRef.node, box, theme, fillRef.color)?.kind).toBe("linear");

    const bgRef = styleFill(parseXml('<a:bgRef idx="1001"><a:schemeClr val="lt1"/></a:bgRef>'), theme);
    expect(resolvePaint(bgRef.node, box, theme, bgRef.color)?.kind).toBe("solid");

    const line = resolveLine(
      parseXml('<a:ln><a:tailEnd type="triangle" w="med" len="lg"/><a:headEnd type="arrow" w="sm" len="sm"/></a:ln>'),
      box,
      theme,
      undefined,
      parseXml('<a:lnRef idx="1"><a:schemeClr val="accent2"/></a:lnRef>'),
    );
    expect(line).not.toBeNull();
    expect(line!.style.width).toBeCloseTo(2, 3);
    expect(line!.style.cap).toBe("round");
    expect(line!.style.join).toBe("round");
    expect(line!.style.dash.length).toBe(2);
    expect(line!.tail?.attrs.type).toBe("triangle");
    expect(line!.head?.attrs.type).toBe("arrow");

    const head = arrowHead(line!.head, { x: 10, y: 10, angle: 0 }, line!.style.width)!;
    expect(head.filled).toBe(false);
    const tail = arrowHead(line!.tail, { x: 50, y: 10, angle: 0 }, line!.style.width)!;
    expect(tail.filled).toBe(true);
    expect(tail.trim).toBeGreaterThan(0);
    expect(arrowHead(parseXml('<a:tailEnd type="none"/>'), { x: 0, y: 0, angle: 0 }, 1)).toBeNull();

    const light = shadePaint({ kind: "solid", color: { r: 0.2, g: 0.4, b: 0.8, a: 1 } }, "lighten");
    expect(light.kind).toBe("solid");
    if (light.kind === "solid") expect(light.color.r).toBeGreaterThan(0.2);
  });
});
