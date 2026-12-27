import { inflateSync } from "node:zlib";
import { strToU8, zipSync } from "fflate";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFString } from "pdf-lib";
import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import { describe, expect, it } from "vitest";
import { convertPptx } from "../../src/convert/convert";
import { deck, EMPTY_TREE, FRAME, GROUP_FRAME, NS, shape, text } from "./deckBuilder";

const arc = (sweep: string): string =>
  shape(
    `<a:custGeom><a:pathLst><a:path w="100" h="100"><a:moveTo><a:pt x="0" y="0"/></a:moveTo>` +
      `<a:arcTo wR="50" hR="50" stAng="0" swAng="${sweep}"/></a:path></a:pathLst></a:custGeom>`,
  );

function chartDeck(pointCount: string, formatCode = "General"): Uint8Array {
  const points = '<c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt>';
  return deck({
    shapes:
      `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="c"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
      `<p:xfrm><a:off x="0" y="0"/><a:ext cx="5000000" cy="3000000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="rId9"/></a:graphicData></a:graphic></p:graphicFrame>`,
    slideRels: [["rId9", "chart", "../charts/chart1.xml"]],
    files: {
      "ppt/charts/chart1.xml":
        `<c:chartSpace ${NS}><c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:ser><c:idx val="0"/><c:order val="0"/>` +
        `<c:dLbls><c:numFmt formatCode="${formatCode}" sourceLinked="0"/><c:showVal val="1"/></c:dLbls>` +
        `<c:cat><c:strRef><c:strCache><c:ptCount val="${pointCount}"/>${points}</c:strCache></c:strRef></c:cat>` +
        `<c:val><c:numRef><c:numCache><c:formatCode>${formatCode}</c:formatCode><c:ptCount val="${pointCount}"/>${points}</c:numCache></c:numRef></c:val></c:ser>` +
        `<c:axId val="1"/><c:axId val="2"/></c:barChart><c:catAx><c:axId val="1"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:crossAx val="1"/></c:valAx></c:plotArea></c:chart></c:chartSpace>`,
    },
  });
}

async function convertChecked(bytes: Uint8Array): Promise<{ doc: PDFDocument; source: string; slides: number }> {
  const { pdf, slides } = await convertPptx(bytes);
  const doc = await PDFDocument.load(pdf, { throwOnInvalidObject: true, updateMetadata: false });
  const buffer = Buffer.from(pdf);
  let source = buffer.toString("latin1");
  for (const match of source.matchAll(/\/Length (\d+)[^\n]*>>\nstream\n/g)) {
    const start = match.index + match[0].length;
    if (!match[0].includes("FlateDecode") && !source.slice(match.index - 200, match.index).includes("FlateDecode")) continue;
    try {
      source += inflateSync(buffer.subarray(start, start + Number(match[1]))).toString("latin1");
    } catch {
      continue;
    }
  }
  return { doc, source, slides };
}

const expectConverted = async (bytes: Uint8Array) => {
  const result = await convertChecked(bytes);
  expect(result.slides).toBe(1);
  expect(result.source).not.toMatch(/(?:^|[\s[])(?:NaN|-?Infinity|undefined|-?[\d.]+e[+-]?\d+)(?=[\s\]])/m);
  return result;
};

describe("hostile and broken decks", () => {
  it("rejects files that are not decks with a clear error", async () => {
    const whole = deck({});
    const broken: Uint8Array[] = [
      new Uint8Array(0),
      new Uint8Array(1),
      new Uint8Array(100_000),
      strToU8("this is not a zip file, it is only a line of text"),
      whole.subarray(0, whole.byteLength >> 1),
      whole.subarray(0, whole.byteLength - 10),
      zipSync({}),
      deck({ files: { "ppt/presentation.xml": null } }),
      deck({ files: { "ppt/presentation.xml": "" } }),
    ];
    for (const bytes of broken) {
      await expect(convertPptx(bytes)).rejects.toMatchObject({ name: "PptxExportError", code: "corrupt" });
    }
  });

  it("converts decks with missing or looping parts", async () => {
    await expectConverted(deck({ slideRels: [["rId1", "slideLayout", "../slideLayouts/none.xml"]] }));
    await expectConverted(deck({ slideRels: [["rId1", "slideLayout", "../slides/slide1.xml"]] }));
    await expectConverted(deck({ files: { "ppt/slides/_rels/slide1.xml.rels": null } }));
    await expectConverted(deck({ size: 'cx="0" cy="0"' }));
    await expectConverted(deck({ size: 'cx="abc" cy="NaN"' }));
    await expectConverted(deck({ size: 'cx="-9144000" cy="-100"' }));
  });

  it("refuses a slide with millions of nodes before memory runs out", async () => {
    await expect(convertPptx(deck({ shapes: "<x/>".repeat(2_100_000) }))).rejects.toMatchObject({ code: "corrupt" });
  });

  it("converts a slide once when the list repeats it", async () => {
    const entry = '<p:sldId id="256" r:id="rId1"/>';
    const list = `<p:presentation ${NS}><p:sldIdLst>${entry.repeat(50_000)}</p:sldIdLst></p:presentation>`;
    await expectConverted(deck({ files: { "ppt/presentation.xml": list } }));
  });

  it("reports zero slides for hidden and empty decks", async () => {
    const hidden = await convertPptx(deck({ slideAttrs: 'show="0"' }));
    expect(hidden.slides).toBe(0);
    const empty = await convertPptx(deck({ files: { "ppt/_rels/presentation.xml.rels": null } }));
    expect(empty.slides).toBe(0);
  });

  it("converts odd text, geometry and deep nesting", async () => {
    await expectConverted(deck({ shapes: text("a&#xD800;b&#0;&#x110000;c", 'sz="-100"') }));
    await expectConverted(deck({ shapes: shape('<a:prstGeom prst="nosuch"/>') }));
    const plain = await expectConverted(deck({ shapes: shape('<a:prstGeom prst="rect"/>') }));
    expect(plain.source).toMatch(/^1 0 0 rg$/m);
    await expectConverted(deck({ shapes: arc("abc") }));
    await expectConverted(deck({ shapes: "<x>".repeat(100_000) + "</x>".repeat(100_000) }));
    const open = `<p:grpSp>${EMPTY_TREE}`;
    await expectConverted(deck({ shapes: open.repeat(300) + "</p:grpSp>".repeat(300) }));
    await expectConverted(chartDeck("2"));
    await expectConverted(chartDeck("-4"));
  });

  it("survives flipped bytes in every part of the archive", async () => {
    const whole = deck({ shapes: shape('<a:prstGeom prst="rect"/>') });
    let seed = 7;
    const next = (limit: number): number => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    for (let i = 0; i < 150; i++) {
      const bytes = whole.slice();
      for (let k = 0; k < 4; k++) bytes[next(bytes.byteLength)] = next(256);
      try {
        await convertChecked(bytes);
      } catch (error) {
        expect(error).toMatchObject({ name: "PptxExportError" });
      }
    }
  });
});

describe("known converter bugs with hostile decks", () => {
  it("chart.ts readPts limits the point count", async () => {
    await expectConverted(chartDeck("10000000000"));
  });
  it("chart.ts readPts accepts a fractional point count", async () => {
    await expectConverted(chartDeck("4.5"));
  });
  it("package.ts readBigSizes stops at the end of the file", async () => {
    const bytes = deck({}).slice();
    const view = new DataView(bytes.buffer);
    let entry = view.getUint32(bytes.byteLength - 6, true);
    for (let left = view.getUint16(bytes.byteLength - 12, true); left > 1; left--) {
      entry += 46 + view.getUint16(entry + 28, true) + view.getUint16(entry + 30, true) + view.getUint16(entry + 32, true);
    }
    view.setUint16(entry + 30, 60_000, true);
    await expect(convertPptx(bytes)).rejects.toMatchObject({ name: "PptxExportError" });
  });
  it("table.ts sums does not copy the list for every column", async () => {
    const grid = '<a:gridCol w="1"/>'.repeat(60_000);
    const table =
      `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="c"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="5000000" cy="3000000"/></p:xfrm>` +
      `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid>${grid}</a:tblGrid><a:tr h="370840"><a:tc><a:txBody><a:bodyPr/><a:p/></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
    const start = performance.now();
    await expectConverted(deck({ shapes: table }));
    expect(performance.now() - start).toBeLessThan(500);
  });
  it("slide.ts uses a normal size when the slide size is negative", async () => {
    const { doc } = await expectConverted(deck({ size: 'cx="-9144000" cy="-100"' }));
    expect(doc.getPage(0).getWidth()).toBeGreaterThan(0);
  });
  it("chart.ts formatNumber limits the number of decimals", async () => {
    await expectConverted(chartDeck("2", `0.${"0".repeat(120)}`));
  });
  it("geometry.ts arc limits an arc to one turn", async () => {
    const { source } = await expectConverted(deck({ shapes: arc("2160000000") }));
    expect(source.match(/ c$/gm)?.length ?? 0).toBeLessThan(20);
  });
  it("keeps the deck when a dash name comes from Object.prototype", async () => {
    await expectConverted(deck({ shapes: shape('<a:prstGeom prst="rect"/>', '<a:prstDash val="constructor"/>') }));
  });
  it("keeps the deck when a font name comes from Object.prototype", async () => {
    await expectConverted(deck({ shapes: text("Hi", "", '<a:latin typeface="constructor"/>') }));
  });
  it("slide.ts keeps the other shapes when groups are nested too deeply", async () => {
    const open = `<p:grpSp>${EMPTY_TREE.replace("<p:grpSpPr/>", `<p:grpSpPr>${GROUP_FRAME}</p:grpSpPr>`)}`;
    await expectConverted(deck({ shapes: open.repeat(20_000) + "</p:grpSp>".repeat(20_000) }));
  });
  it("stops drawing nested groups at a fixed depth, not where the engine runs out of stack", async () => {
    const rect = shape('<a:prstGeom prst="rect"/>');
    const open = `<p:grpSp>${EMPTY_TREE}${rect}`;
    const nested = (levels: number) => deck({ shapes: open.repeat(levels) + "</p:grpSp>".repeat(levels) + rect });
    const drawn = async (levels: number) => (await expectConverted(nested(levels))).source.match(/(?:^| )f$/gm)?.length;
    expect(await drawn(100)).toBe(102);
    expect(await drawn(3000)).toBe(await drawn(1000));
  });
  it("draws a SmartArt drawing that contains itself only once", async () => {
    const itself =
      `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="d"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
      `<p:xfrm><a:off x="0" y="0"/><a:ext cx="5000000" cy="3000000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram"><dgm:relIds xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" r:dm="rId8"/></a:graphicData></a:graphic></p:graphicFrame>`;
    const relationship = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramDrawing";
    const { source } = await expectConverted(
      deck({
        shapes: itself,
        slideRels: [["rId9", "diagramDrawing", "../diagrams/drawing1.xml"]],
        files: {
          "ppt/diagrams/drawing1.xml": `<dsp:drawing ${NS} xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram"><dsp:spTree>${shape('<a:prstGeom prst="rect"/>')}${itself.repeat(2)}</dsp:spTree></dsp:drawing>`,
          "ppt/diagrams/_rels/drawing1.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId9" Type="${relationship}" Target="drawing1.xml"/></Relationships>`,
        },
      }),
    );
    expect(source.match(/(?:^| )f$/gm)).toHaveLength(2);
  });
  it("slide.ts draws a group that is only one straight line", async () => {
    const line =
      '<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="6" name="l"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="3000000" cy="0"/></a:xfrm>' +
      '<a:prstGeom prst="line"/><a:ln w="12700"><a:solidFill><a:srgbClr val="123456"/></a:solidFill></a:ln></p:spPr></p:cxnSp>';
    const frame =
      '<a:xfrm><a:off x="914400" y="914400"/><a:ext cx="3000000" cy="0"/><a:chOff x="914400" y="914400"/><a:chExt cx="3000000" cy="0"/></a:xfrm>';
    const alone = await expectConverted(deck({ shapes: line }));
    const grouped = await expectConverted(
      deck({ shapes: `<p:grpSp>${EMPTY_TREE.replace("<p:grpSpPr/>", `<p:grpSpPr>${frame}</p:grpSpPr>`)}${line}</p:grpSp>` }),
    );
    const strokes = (source: string) => source.match(/^S$| S$/gm)?.length ?? 0;
    expect(strokes(alone.source)).toBeGreaterThan(0);
    expect(strokes(grouped.source)).toBe(strokes(alone.source));
  });
  it("slide.ts draws the shapes of a group without its own position", async () => {
    const { source } = await expectConverted(
      deck({ shapes: `<p:grpSp>${EMPTY_TREE}${shape('<a:prstGeom prst="rect"/>')}</p:grpSp>` }),
    );
    expect(source).toMatch(/^1 0 0 rg$/m);
  });
  it("pdf.ts fmt never writes exponents", async () => {
    await expectConverted(deck({ shapes: text("Hi there you", 'sz="1e25" u="sng"') }));
  });
  it("slide.ts clamps tiny slide sizes", async () => {
    const { doc } = await expectConverted(deck({ size: 'cx="1" cy="1"' }));
    expect(doc.getPage(0).getWidth()).toBeGreaterThanOrEqual(3);
  });
  it("slide.ts clamps huge slide sizes", async () => {
    const { doc } = await expectConverted(deck({ size: 'cx="2000000000000" cy="9000000000"' }));
    expect(doc.getPage(0).getWidth()).toBeLessThanOrEqual(14_400);
  });
  it("images.ts skips a PNG whose size does not match its data", async () => {
    const png = new Uint8Array(70);
    png.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 127, 255, 255, 255, 127, 255, 255, 255, 8, 6]);
    png.set([0, 0, 0, 11, 73, 68, 65, 84, 120, 156, 99, 0, 0, 0, 1, 0, 1], 33);
    const picture =
      `<p:pic><p:nvPicPr><p:cNvPr id="5" name="p"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId5"/>` +
      `<a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>${FRAME}<a:prstGeom prst="rect"/></p:spPr></p:pic>`;
    await expectConverted(
      deck({ shapes: picture, slideRels: [["rId5", "image", "../media/a.png"]], files: { "ppt/media/a.png": png } }),
    );
  });
  it("pdf.ts writes links with other letters as UTF-8 percent codes", async () => {
    const { doc } = await expectConverted(
      deck({
        shapes: text("Link", "", "", '<a:hlinkClick r:id="rId7"/>'),
        slideRels: [["rId7", "hyperlink", "https://example.com/Ĩ日本", true]],
      }),
    );
    const annotations = doc.getPage(0).node.lookup(PDFName.of("Annots"), PDFArray);
    const action = annotations.lookup(0, PDFDict).lookup(PDFName.of("A"), PDFDict);
    expect(action.lookup(PDFName.of("URI"), PDFString).asString()).toBe(
      "https://example.com/%C4%A8%E6%97%A5%E6%9C%AC",
    );
  });
});

describe("one broken object", () => {
  it("leaves the rest of the slide in place and tells the user", async () => {
    const broken = `<p:grpSp>${EMPTY_TREE.replace("<p:grpSpPr/>", `<p:grpSpPr>${FRAME.replace("<a:xfrm>", '<a:xfrm rot="5400000">').replace("</a:xfrm>", '<a:chOff x="914400" y="914400"/><a:chExt cx="3000000" cy="2000000"/></a:xfrm>')}</p:grpSpPr>`)}${shape(
      '<a:prstGeom prst="rect"/>',
      '<a:prstDash val="constructor"/>',
    )}${text("In the group")}</p:grpSp>`;
    const { pdf, warnings } = await convertPptx(deck({ shapes: broken }));
    expect(warnings).toEqual(["Skipped an object that could not be read."]);
    const doc = await getDocument({ data: pdf.slice(), verbosity: 0 }).promise;
    const page = await doc.getPage(1);
    const items = (await page.getTextContent()).items.flatMap((item) => ("str" in item ? [item] : []));
    expect(items.map((item) => item.str).filter((line) => line.trim())).toEqual(["In the group", "Still here"]);
    expect(items.find((item) => item.str === "Still here")?.transform.slice(0, 4)).toEqual([18, 0, 0, 18]);
    const { fnArray } = await page.getOperatorList();
    expect(fnArray.filter((fn) => fn === OPS.save)).toHaveLength(fnArray.filter((fn) => fn === OPS.restore).length);
  });
});
