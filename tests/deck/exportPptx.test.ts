import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import type { SlideInk, Stroke } from "../../src/contracts";
import {
  EMU_PER_PT,
  MAX_EXPORT_CANVAS_PIXELS,
  PptxExportError,
  SLIDE_INK_SHAPE_NAME_PREFIX,
  annotatePptxWithInk,
  buildSlideInkShapeSpecs,
  buildStrokeShapeSpec,
  computeFittedSlideBox,
  computeRenderScaleAndSize,
  exportDeckToPptx,
  exportPdfPicturesToPptx,
  exportedPptxPath,
  hasSlideInkExportMarkerInCustomProps,
  isSimplePolygon,
  splitDisksIntoSimpleOutlines,
} from "../../src/deck/exportPptx";
import { createNsEl, parseXmlStrict, sanitizeXmlText, serializeXmlDocument } from "../../src/deck/exportPptxPackage";
import { averagePencilCoverage, resolveStrokeOpacity } from "../../src/ink/strokeShape";
import { TEXT_BOX_PAD_X, TEXT_BOX_PAD_Y } from "../../src/ink/textLayout";
import {
  TINY_PNG,
  makeFigure8Points,
  makeImageObj,
  makeLayer,
  makePdf,
  makeSlideInk,
  makeStroke,
  makeTextBox,
  withPdfJs,
} from "../helpers/builders";
import { installXmldom, makePptx, makeRenderPages } from "../helpers/pptxFixture";

installXmldom(true);

const pptxStroke = (overrides: Partial<Stroke> & { id: string; points: number[] }): Stroke =>
  makeStroke({ color: "#dc2626", width: 4, pressure: false, ...overrides });

const xmlOf = (entries: Record<string, Uint8Array>, part: string): string => strFromU8(entries[part]!);

function expectOrder(xml: string, tokens: string[]) {
  let prev = -1;
  for (const token of tokens) {
    const idx = xml.indexOf(token);
    expect(idx).toBeGreaterThan(prev);
    prev = idx;
  }
}

describe("exportedPptxPath naming", () => {
  it.each([
    ["Lectures/Deck.pptx.pdf", "Lectures/Deck (ink).pptx"],
    ["Lectures/Deck.PPTX.PDF", "Lectures/Deck (ink).pptx"],
    ["Lectures/Deck.ppt.pdf", "Lectures/Deck (ink).pptx"],
    ["Lectures/Deck.odp.pdf", "Lectures/Deck (ink).pptx"],
    ["Lectures/Deck.key.pdf", "Lectures/Deck (ink).pptx"],
    ["Lectures/Deck.pdf", "Lectures/Deck (ink).pptx"],
    [`Folder/Lecture '1' "Quotes".pptx.pdf`, `Folder/Lecture '1' "Quotes" (ink).pptx`],
    ["講義フォルダ/講義スライド 2026.pdf", "講義フォルダ/講義スライド 2026 (ink).pptx"],
    ["folder/Deck.v2.notes.pdf", "folder/Deck.v2.notes (ink).pptx"],
  ])("formats %s -> %s", (input, expected) => {
    expect(exportedPptxPath(input)).toBe(expected);
  });
});

describe("XML elements for exported parts", () => {
  it("keeps the prefix with a namespace and leaves it out without one", () => {
    const serialize = (ns: string, prefix: string | null) => {
      const doc = parseXmlStrict('<r xmlns:vt="urn:vt"/>', "part.xml");
      doc.documentElement.appendChild(createNsEl(doc, ns, prefix, "lpstr", undefined, "a"));
      return serializeXmlDocument(doc);
    };
    expect(serialize("urn:vt", "vt")).toContain("<vt:lpstr>a</vt:lpstr>");
    expect(serialize("", null)).toContain("<lpstr>a</lpstr>");
    expect(serialize("", "vt")).toContain("<lpstr>a</lpstr>");
  });
});

describe("Annotated original PPTX export", () => {
  it("follows presentation.xml order, skips hidden slides, inserts ungrouped shapes before extLst, keeps untouched parts byte-identical, preserves mc:AlternateContent, and assigns unique ids", async () => {
    const media = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 255, 0, 128]);
    const fixture = makePptx({
      slides: [
        {
          fileName: "slide3.xml",
          rId: "rId10",
          sldId: 256,
          title: "First visible (slide3.xml)",
          existingIds: [2, 15, 99],
          includeAlternateContent: true,
          includeExtLst: true,
        },
        { fileName: "slide1.xml", rId: "rId11", sldId: 257, hidden: true, title: "Hidden slide (slide1.xml)" },
        { fileName: "slide2.xml", rId: "rId12", sldId: 258, title: "Second visible (slide2.xml)", existingIds: [2, 7] },
        { fileName: "slide4.xml", rId: "rId13", sldId: 259, title: "Third visible untouched (slide4.xml)" },
      ],
      extraMediaBytes: media,
    });

    const originalCopy = new Uint8Array(fixture.bytes);
    const slide3Pencil = pptxStroke({
      id: "000000003-pencil111",
      tool: "pencil",
      color: "#0f766e",
      opacity: 0.6,
      points: [80, 200, 0.5, 0, 260, 210, 0.5, 20],
    });
    const inkMap = new Map<number, SlideInk>([
      [
        1,
        makeSlideInk(1, [
          pptxStroke({ id: "000000001-pen111111", color: "#1d4ed8", width: 3, points: [40, 50, 0.5, 0, 180, 90, 0.5, 16] }),
          pptxStroke({
            id: "000000002-hl1111111",
            tool: "highlighter",
            color: "#facc15",
            width: 16,
            points: [60, 120, 0.5, 0, 240, 120, 0.5, 20],
          }),
          slide3Pencil,
        ]),
      ],
      [2, makeSlideInk(2, [pptxStroke({ id: "000000004-dot222222", pressure: true, points: [200, 150, 0.8, 0] })])],
    ]);

    const res = await annotatePptxWithInk(fixture.bytes, inkMap, { expectedPageCount: 3 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(fixture.bytes).toEqual(originalCopy);
    expect(res).toMatchObject({ slideCount: 3, strokeCount: 4 });

    const outEntries = unzipSync(res.bytes);
    for (const part of [
      "ppt/media/image1.png",
      "ppt/theme/theme1.xml",
      "ppt/slideMasters/slideMaster1.xml",
      "ppt/slideLayouts/slideLayout1.xml",
      "ppt/presentation.xml",
      "ppt/_rels/presentation.xml.rels",
      "ppt/slides/slide1.xml",
      "ppt/slides/slide4.xml",
    ]) {
      expect(outEntries[part]).toEqual(fixture.entries[part]);
    }
    expect(hasSlideInkExportMarkerInCustomProps(xmlOf(outEntries, "docProps/custom.xml"))).toBe(true);

    const slide3Xml = xmlOf(outEntries, "ppt/slides/slide3.xml");
    expect(slide3Xml).not.toContain("<p:grpSp>");
    for (const token of [
      "mc:AlternateContent",
      "mc:Choice",
      "mc:Fallback",
      `name="${SLIDE_INK_SHAPE_NAME_PREFIX} 1"`,
      `name="${SLIDE_INK_SHAPE_NAME_PREFIX} 2"`,
      `name="${SLIDE_INK_SHAPE_NAME_PREFIX} 3"`,
      "First visible (slide3.xml)",
      '<a:alpha val="34000"/>',
      `<a:alpha val="${Math.round(0.6 * averagePencilCoverage(slide3Pencil) * 100000)}"/>`,
    ]) {
      expect(slide3Xml).toContain(token);
    }

    expectOrder(slide3Xml, [`name="${SLIDE_INK_SHAPE_NAME_PREFIX} 3"`, "<p:extLst>"]);
    expectOrder(slide3Xml, ['val="FACC15"', 'val="1D4ED8"', 'val="0F766E"']);
    const idMatches = [...slide3Xml.matchAll(/<p:cNvPr\b[^>]*\bid="(\d+)"/g)].map((m) => Number(m[1]));
    expect(new Set(idMatches).size).toBe(idMatches.length);
    expect(idMatches.filter((id) => id >= 100)).toEqual([100, 101, 102]);

    const slide2Xml = xmlOf(outEntries, "ppt/slides/slide2.xml");
    expect(slide2Xml).not.toContain("<p:grpSp>");
    for (const token of [`name="${SLIDE_INK_SHAPE_NAME_PREFIX} 1"`, 'prst="ellipse"', 'val="DC2626"']) {
      expect(slide2Xml).toContain(token);
    }
  });

  it.each([
    [
      "visible slide count mismatches PDF page count",
      [{ title: "Visible 1" }, { hidden: true, title: "Hidden" }],
      2,
      2000,
      1000,
      ["1 visible", "2 pages"],
    ],
    [
      "source .pptx is newer than the converted PDF",
      [{ title: "Slide 1" }],
      1,
      1000,
      5000,
      ["changed after it was converted"],
    ],
  ])("falls back to pictures with a notice when %s", async (_label, slides, pageCount, pdfMs, srcMs, fragments) => {
    const fixture = makePptx({ slides });
    const result = await exportDeckToPptx({
      pdfBytes: new Uint8Array([1, 2, 3]),
      pdfPageCount: pageCount,
      pdfMtimeMs: pdfMs,
      sourcePptxBytes: fixture.bytes,
      sourcePptxMtimeMs: srcMs,
      inkBySlide: new Map(),
      renderPages: makeRenderPages(pageCount),
    });
    expect(result).toMatchObject({ mode: "pictures", slideCount: pageCount });
    for (const frag of fragments) expect(result.fallbackReason).toContain(frag);
  });

  it("rejects password-protected and broken .pptx files with clear error messages", async () => {
    const ole2Encrypted = new Uint8Array(64);
    ole2Encrypted.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    await expect(annotatePptxWithInk(ole2Encrypted, new Map())).rejects.toThrow(PptxExportError);
    await expect(annotatePptxWithInk(ole2Encrypted, new Map())).rejects.toThrow(/password-protected/i);

    const encryptedFlagZip = new Uint8Array(makePptx({ slides: [{ title: "A" }] }).bytes);
    encryptedFlagZip[6] = (encryptedFlagZip[6] ?? 0) | 0x01;
    for (let i = 0; i < encryptedFlagZip.length - 10; i++) {
      if (
        encryptedFlagZip[i] === 0x50 &&
        encryptedFlagZip[i + 1] === 0x4b &&
        encryptedFlagZip[i + 2] === 0x01 &&
        encryptedFlagZip[i + 3] === 0x02
      ) {
        encryptedFlagZip[i + 8] = (encryptedFlagZip[i + 8] ?? 0) | 0x01;
      }
    }
    await expect(annotatePptxWithInk(encryptedFlagZip, new Map())).rejects.toThrow(/password-protected/i);

    await expect(
      annotatePptxWithInk(strToU8("this is not a zip file at all and has enough bytes"), new Map()),
    ).rejects.toThrow(PptxExportError);

    const badXmlPptx = zipSync({
      "_rels/.rels": strToU8(
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
          `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>` +
          `</Relationships>`,
      ),
      "ppt/presentation.xml": strToU8(`<p:presentation><broken>`),
    });
    await expect(annotatePptxWithInk(badXmlPptx, new Map())).rejects.toThrow(/invalid XML/i);
  });
});

describe("Ink shapes: self-crossing, opacity, pencil, dots, simplification", () => {
  const box = { x: 0, y: 0, cx: 720 * EMU_PER_PT, cy: 405 * EMU_PER_PT };

  it("splits an opaque figure-8 pressure stroke into strictly simple paths in one shape", () => {
    const figure8 = pptxStroke({
      id: "000000001-fig800000",
      color: "#1c1c1e",
      width: 6,
      pressure: true,
      points: makeFigure8Points(),
    });
    const spec = buildStrokeShapeSpec(figure8, box, EMU_PER_PT, EMU_PER_PT);
    expect(spec?.kind).toBe("filled-paths");
    if (spec?.kind !== "filled-paths") return;
    expect(spec.paths.length).toBeGreaterThan(1);
    expect(spec.alpha).toBeNull();
    for (const gridPath of spec.paths) {
      const poly: [number, number][] = gridPath.map((p) => [p.x, p.y]);
      expect(poly.length).toBeGreaterThanOrEqual(3);
      expect(isSimplePolygon(poly)).toBe(true);
    }

    const disks = Array.from({ length: 21 }, (_, i) => {
      const t = (i / 20) * Math.PI * 2;
      return { x: 100 + Math.sin(t) * 40, y: 100 + Math.sin(2 * t) * 30, r: 3 };
    });
    const outlines = splitDisksIntoSimpleOutlines(disks);
    expect(outlines.length).toBeGreaterThan(1);
    for (const poly of outlines) expect(isSimplePolygon(poly)).toBe(true);
  });

  it("writes a see-through self-crossing pressure stroke as one open path at average width to avoid dark overlap patches", () => {
    const translucentFig8 = pptxStroke({
      id: "000000001-tfig80000",
      tool: "pencil",
      color: "#7c3aed",
      width: 8,
      pressure: true,
      opacity: 0.45,
      points: makeFigure8Points(),
    });
    const spec = buildStrokeShapeSpec(translucentFig8, box, EMU_PER_PT, EMU_PER_PT);
    expect(spec?.kind).toBe("open-path");
    if (spec?.kind !== "open-path") return;
    expect(spec.alpha).toBe(Math.round(0.45 * averagePencilCoverage(translucentFig8) * 100000));
    expect(spec.lineWidthEmu).toBeGreaterThan(2 * EMU_PER_PT);
    expect(spec.lineWidthEmu).toBeLessThan(12 * EMU_PER_PT);
    expect(spec.points.length).toBeGreaterThan(10);

    const nonCrossing = pptxStroke({
      id: "000000002-tline0000",
      tool: "pencil",
      color: "#7c3aed",
      width: 8,
      pressure: true,
      opacity: 0.5,
      points: [40, 100, 0.2, 0, 140, 105, 0.8, 16, 240, 110, 0.4, 32],
    });
    const nonCrossSpec = buildStrokeShapeSpec(nonCrossing, box, EMU_PER_PT, EMU_PER_PT);
    expect(nonCrossSpec?.kind).toBe("filled-paths");
    if (nonCrossSpec?.kind === "filled-paths") {
      expect(nonCrossSpec.paths).toHaveLength(1);
      expect(nonCrossSpec.alpha).toBe(Math.round(0.5 * averagePencilCoverage(nonCrossing) * 100000));
    }
  });

  it("clamps stroke opacity to [0.05, 1], defaults highlighter to 0.34, and lightens pencil by its grain", () => {
    for (const [tool, opacity, expected] of [
      ["pen", undefined, 1],
      ["pencil", undefined, 1],
      ["highlighter", undefined, 0.34],
      ["pen", 0.01, 0.05],
      ["highlighter", 0.6, 0.6],
      ["pencil", 2.5, 1],
    ] as const) {
      expect(resolveStrokeOpacity(pptxStroke({ id: "x", tool, opacity, points: [0, 0, 0.5, 0] }))).toBe(expected);
    }

    const pencil = pptxStroke({
      id: "000000001-pencil000",
      tool: "pencil",
      color: "#0f766e",
      opacity: 0.7,
      points: [50, 100, 0.5, 0, 200, 100, 0.5, 20],
    });
    const hl = pptxStroke({
      id: "000000002-hl0000000",
      tool: "highlighter",
      color: "#facc15",
      width: 16,
      points: [50, 100, 0.5, 0, 200, 100, 0.5, 20],
    });
    const future = { id: "000000003-future000", tool: "crayon" } as unknown as Stroke;
    const specs = buildSlideInkShapeSpecs(makeSlideInk(1, [pencil, hl, future]), box);
    expect(specs).toHaveLength(2);
    expect(specs[0]!.alpha).toBe(34000);
    expect(specs[1]!.alpha).toBe(Math.round(0.7 * averagePencilCoverage(pencil) * 100000));
    expect(specs[1]!.alpha).toBeLessThan(70000);
  });

  it("handles single-point and zero-length dots for pen, pencil, pressure pen, and highlighter", () => {
    const penDot = pptxStroke({ id: "dot-pen", color: "#1c1c1e", width: 3, points: [120, 80, 0.5, 0] });
    const pencilDot = pptxStroke({
      id: "dot-pencil",
      tool: "pencil",
      color: "#1d4ed8",
      width: 5,
      pressure: true,
      opacity: 0.75,
      points: [160, 90, 0.9, 0, 160, 90, 0.9, 10],
    });
    const hlDot = pptxStroke({ id: "dot-hl", tool: "highlighter", color: "#facc15", width: 14, points: [200, 100, 0.5, 0] });

    const [pSpec, prSpec, hSpec] = [penDot, pencilDot, hlDot].map((s) =>
      buildStrokeShapeSpec(s, box, EMU_PER_PT, EMU_PER_PT),
    );
    expect([pSpec?.kind, prSpec?.kind, hSpec?.kind]).toEqual(["dot", "dot", "dot"]);
    if (prSpec?.kind === "dot") {
      expect(prSpec.alpha).toBe(Math.round(0.75 * averagePencilCoverage(pencilDot) * 100000));
    }
    if (hSpec?.kind === "dot") {
      expect(hSpec.alpha).toBe(34000);
      expect(hSpec.cx).toBeGreaterThan(0);
      expect(hSpec.cy).toBeGreaterThan(0);
    }
  });

  it("simplifies collinear constant-width points within 0.05 pt", () => {
    const denseLine: number[] = [];
    for (let i = 0; i <= 100; i++) denseLine.push(50 + i * 2, 100 + Math.sin(i) * 0.01, 0.5, i * 4);
    const penSpec = buildStrokeShapeSpec(
      pptxStroke({ id: "000000001-line00000", color: "#1c1c1e", width: 2.5, points: denseLine }),
      box,
      EMU_PER_PT,
      EMU_PER_PT,
    );
    expect(penSpec?.kind).toBe("open-path");
    if (penSpec?.kind === "open-path") expect(penSpec.points.length).toBeLessThanOrEqual(4);
  });
});

describe("Picture version PPTX: rotation, crop boxes, mixed page sizes, canvas budget", () => {
  it("clamps canvas size to at most 16,777,216 pixels and fits mixed rotated/cropped pages onto page 1 size", async () => {
    const extreme = computeRenderScaleAndSize(100, 2000, 1920);
    expect(extreme.widthPx * extreme.heightPx).toBeLessThanOrEqual(MAX_EXPORT_CANVAS_PIXELS);
    expect(computeRenderScaleAndSize(720, 405, 1920)).toMatchObject({ widthPx: 1920, heightPx: 1080 });

    const pdfBytes = await makePdf([
      { width: 720, height: 405, cropBox: [20, 15, 680, 375] },
      { width: 720, height: 405, cropBox: [10, 20, 660, 360], rotate: 90 },
      { width: 500, height: 500, rotate: 270 },
    ]);

    const renderedSizes: Array<{ w: number; h: number }> = [];
    await withPdfJs(pdfBytes, async (loadedDoc) => {
      const inkMap = new Map<number, SlideInk>([
        [
          2,
          makeSlideInk(2, [pptxStroke({ id: "rot-stroke", points: [30, 40, 0.5, 0, 300, 600, 0.5, 20] })], {
            size: { width: 360, height: 660 },
          }),
        ],
      ]);

      const exported = await exportPdfPicturesToPptx(pdfBytes, inkMap, {
        renderPages: async (_bytes, onPage) => {
          for (let i = 1; i <= loadedDoc.numPages; i++) {
            const page = await loadedDoc.getPage(i);
            const vp = page.getViewport({ scale: 1 });
            renderedSizes.push({ w: vp.width, h: vp.height });
            await onPage(
              { pageNumber: i, widthPt: vp.width, heightPt: vp.height, imageBytes: TINY_PNG, mimeType: "image/png" },
              loadedDoc.numPages,
            );
            page.cleanup();
          }
          return loadedDoc.numPages;
        },
      });

      expect(exported).toMatchObject({ slideCount: 3, strokeCount: 1 });
      expect(renderedSizes).toEqual([
        { w: 680, h: 375 },
        { w: 360, h: 660 },
        { w: 500, h: 500 },
      ]);

      const outEntries = unzipSync(exported.bytes);
      const expectedCx = Math.round(680 * EMU_PER_PT);
      const expectedCy = Math.round(375 * EMU_PER_PT);
      expect(xmlOf(outEntries, "ppt/presentation.xml")).toContain(`cx="${expectedCx}" cy="${expectedCy}"`);

      const expectedBox2 = computeFittedSlideBox(360, 660, expectedCx, expectedCy);
      expect(expectedBox2.cy).toBe(expectedCy);
      expect(expectedBox2.x).toBeGreaterThan(0);

      const slide2Xml = xmlOf(outEntries, "ppt/slides/slide2.xml");
      expect(slide2Xml).not.toContain("<p:grpSp>");
      expect(slide2Xml).toContain(
        `<a:off x="${expectedBox2.x}" y="${expectedBox2.y}"/><a:ext cx="${expectedBox2.cx}" cy="${expectedBox2.cy}"/>`,
      );
      expect(slide2Xml).toContain(`name="${SLIDE_INK_SHAPE_NAME_PREFIX} 1"`);
      expect(hasSlideInkExportMarkerInCustomProps(xmlOf(outEntries, "docProps/custom.xml"))).toBe(true);
    });
  });

  describe("PPTX object export: pictures and editable text boxes", () => {
    const layers = [
      makeLayer("layer-1", 0, { name: "One", updatedAt: 1 }),
      makeLayer("layer-2", 1, { name: "Two", updatedAt: 1 }),
      makeLayer("layer-3", 2, { name: "Three", hidden: true, updatedAt: 1 }),
    ];

    const makeObjectInk = (): SlideInk =>
      makeSlideInk(1, [pptxStroke({ id: "000000001-pen000001", points: [40, 40, 0.5, 0, 180, 90, 0.5, 16] })], {
        objects: [
          makeTextBox("000000002-text0001", {
            text: "A & <B>\nSecond\u0001 line\uD800\nこんにちは",
            font: "serif",
            size: 18,
            color: "#dc2626",
            bold: true,
            italic: true,
            underline: true,
            bullets: true,
            align: "right",
            background: "#fef08a",
            x: 100,
            y: 150,
            width: 300,
            height: 50,
            rotation: 30,
            opacity: 0.5,
            z: 2,
            layer: "layer-2",
          }),
          makeImageObj("000000003-img00001", "pic.png", {
            x: 200,
            y: 220,
            width: 100,
            height: 80,
            rotation: 45,
            opacity: 0.6,
            z: 3,
            layer: "layer-2",
          }),
          makeImageObj("000000004-img00002", "pic.png", { x: 320, y: 250, width: 80, height: 60, z: 4, layer: "layer-2" }),
          makeImageObj("000000005-img00003", "hidden.png", { x: 400, y: 300, width: 80, height: 60, layer: "layer-3" }),
        ],
      });

    it("adds real pictures and editable text boxes in shared order to an annotated deck, one media part per picture", async () => {
      const fixture = makePptx({ slides: [{ title: "Base title" }], includePngDefault: true });
      const res = await annotatePptxWithInk(fixture.bytes, new Map([[1, makeObjectInk()]]), {
        expectedPageCount: 1,
        layers,
        readImageBytes: async (file) => (file === "pic.png" ? TINY_PNG : null),
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      const entries = unzipSync(res.bytes);
      expect(entries["ppt/media/image1.png"]).toEqual(TINY_PNG);
      expect(entries["ppt/media/image2.png"]).toBeUndefined();

      const slideXml = xmlOf(entries, "ppt/slides/slide1.xml");
      for (const token of [
        "Base title",
        "<p:pic>",
        '<p:cNvSpPr txBox="1"/>',
        'wrap="square"',
        `lIns="${TEXT_BOX_PAD_X * EMU_PER_PT}"`,
        `tIns="${TEXT_BOX_PAD_Y * EMU_PER_PT}"`,
        'sz="1800"',
        'b="1"',
        'i="1"',
        'u="sng"',
        'algn="r"',
        "<a:buChar",
        'val="FEF08A"',
        "A &amp; &lt;B&gt;",
        "こんにちは",
        'rot="1800000"',
        '<a:alpha val="50000"/>',
      ]) {
        expect(slideXml).toContain(token);
      }
      expect(slideXml).toMatch(/marL="(\d+)" indent="-\1"/);
      for (const absent of ["\u0001", "\uD800", "Slide Ink Picture 3"]) expect(slideXml).not.toContain(absent);

      expectOrder(slideXml, [
        `name="${SLIDE_INK_SHAPE_NAME_PREFIX} 1"`,
        `name="${SLIDE_INK_SHAPE_NAME_PREFIX} Text 1"`,
        `name="${SLIDE_INK_SHAPE_NAME_PREFIX} Picture 1"`,
      ]);

      const relsXml = xmlOf(entries, "ppt/slides/_rels/slide1.xml.rels");
      const embedMatch = /r:embed="([^"]+)"/.exec(slideXml);
      expect(embedMatch).not.toBeNull();
      for (const token of [`Id="${embedMatch![1]}"`, 'Target="../media/image1.png"', "relationships/image"]) {
        expect(relsXml).toContain(token);
      }
    });

    it("writes slides that only have objects and leaves hidden layer objects out", async () => {
      const fixture = makePptx({ slides: [{ title: "Base" }] });
      const ink = makeObjectInk();
      const objectsOnly: SlideInk = {
        ...ink,
        strokes: [],
        objects: [ink.objects![0]!, { ...ink.objects![3]!, layer: "layer-3" }],
      };
      const res = await annotatePptxWithInk(fixture.bytes, new Map([[1, objectsOnly]]), {
        expectedPageCount: 1,
        layers,
        readImageBytes: async () => TINY_PNG,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const entries = unzipSync(res.bytes);
      const slideXml = xmlOf(entries, "ppt/slides/slide1.xml");
      expect(slideXml).toContain(`name="${SLIDE_INK_SHAPE_NAME_PREFIX} Text 1"`);
      expect(slideXml).not.toContain("<p:pic>");
      expect(entries["ppt/media/image1.png"]).toBeUndefined();
    });

    it("adds picture and text objects to picture decks with their own media parts and relationships", async () => {
      const exported = await exportPdfPicturesToPptx(new Uint8Array([1]), new Map([[1, makeObjectInk()]]), {
        layers,
        readImageBytes: async (file) => (file === "pic.png" ? TINY_PNG : null),
        renderPages: makeRenderPages(1),
      });
      const entries = unzipSync(exported.bytes);
      expect(entries["ppt/media/slide1.png"]).toEqual(TINY_PNG);
      expect(entries["ppt/media/object1.png"]).toEqual(TINY_PNG);
      expect(entries["ppt/media/object2.png"]).toBeUndefined();
      expect(xmlOf(entries, "[Content_Types].xml")).toContain('Extension="png"');

      const slideXml = xmlOf(entries, "ppt/slides/slide1.xml");
      for (const token of ["<p:pic>", 'txBox="1"', "A &amp; &lt;B&gt;", 'rot="1800000"']) {
        expect(slideXml).toContain(token);
      }
      expect(slideXml).not.toContain("hidden.png");
      expectOrder(slideXml, [
        `name="${SLIDE_INK_SHAPE_NAME_PREFIX} 1"`,
        'name="Slide Ink Text 1"',
        'name="Slide Ink Picture 1"',
      ]);

      const relsXml = xmlOf(entries, "ppt/slides/_rels/slide1.xml.rels");
      expect(relsXml).toContain('Target="../media/object1.png"');
      expect(relsXml).toContain('Target="../media/slide1.png"');
    });
  });

  describe("sanitizeXmlText equivalence without lookbehind or control-char regexes", () => {
    const legacySanitizeXmlText = (value: string): string =>
      value
        .replace(/\r\n?/g, "\n")
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
        .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, "")
        .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");

    const allControlChars = Array.from({ length: 0x20 }, (_, i) => String.fromCharCode(i)).join("");

    it.each([
      "",
      "Plain ASCII 123 & <tag>",
      "Line 1\r\nLine 2\rLine 3\n\tTabbed",
      `Controls:${allControlChars}end`,
      "BOM-adjacent \uFFFE and \uFFFF and \uFEFF",
      "Valid emoji \uD83D\uDE00 and pair \uD83D\uDE00\uD83D\uDE01",
      "\uD800",
      "\uDC00",
      "a\uD800b\uDC00c",
      "\uDC00\uD800",
      "\uD800\uD800",
      "\uDC00\uDC00",
      "\uD800\uD83D\uDE00",
      "\uD83D\uDE00\uDC00",
      "\uD800\uD83D\uDE00\uDC00",
      "\uD800\u0000\uDC00",
      "\uD83D\u000B\uDE00\u000C\uD800\u001F\uDC00\r\n\uFFFE",
      "日本語 \uD83C\uDF89 \uD800 テスト \uDC00",
    ])("matches legacy regex pipeline on %j", (input) => {
      expect(sanitizeXmlText(input)).toBe(legacySanitizeXmlText(input));
    });
  });
});
