import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { SlideInk } from "../../src/contracts";
import {
  EMU_PER_PT,
  SLIDE_INK_SHAPE_NAME_PREFIX,
  annotatePptxWithInk,
  exportDeckToPptx,
  exportPdfPicturesToPptx,
  hasSlideInkExportMarkerInCustomProps,
} from "../../src/deck/exportPptx";
import {
  findDirectChildByLocalName,
  getRelIdAttribute,
  isSlideHidden,
  parseRelationships,
} from "../../src/deck/exportPptxAnnotated";
import { MAX_SLIDE_ID, MIN_SLIDE_ID, SLIDE_CONTENT_TYPE } from "../../src/deck/exportPptxInsertedSlide";
import {
  A_NS_STRICT,
  P_NS_STRICT,
  R_NS_STRICT,
  findZipEntryKey,
  getAllElements,
  getDirectChildElements,
  normalizeZipEntryPath,
  parseXmlStrict,
  relsPathForPart,
} from "../../src/deck/exportPptxPackage";
import { extractPptxSpeakerNotes } from "../../src/deck/pptxNotes";
import {
  TINY_PNG,
  makeImageObj,
  makeInsertedMeta,
  makeLayer,
  makeSlideInk,
  makeStroke,
  makeTextBox,
} from "../helpers/builders";
import { installXmldom, makePptx, makeRenderPages } from "../helpers/pptxFixture";

installXmldom(true);

const colorStroke = (id: string, color: string, points: number[]) =>
  makeStroke({ id, color, width: 4, pressure: false, points });

const xmlOf = (entries: Record<string, Uint8Array>, part: string): string => strFromU8(entries[part]!);

async function annotateOk(
  bytes: Uint8Array,
  inkMap: Map<number, SlideInk>,
  opts: Parameters<typeof annotatePptxWithInk>[2],
) {
  const res = await annotatePptxWithInk(bytes, inkMap, opts);
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error("expected ok");
  return res;
}

function basePartForRelsPath(relsPath: string): string {
  const norm = normalizeZipEntryPath(relsPath);
  if (norm === "_rels/.rels") return "";
  const idx = norm.lastIndexOf("/_rels/");
  if (idx >= 0 && norm.endsWith(".rels")) return `${norm.slice(0, idx)}/${norm.slice(idx + 7, -5)}`;
  if (norm.startsWith("_rels/") && norm.endsWith(".rels")) return norm.slice(6, -5);
  return "";
}

function assertValidPptxPackage(bytes: Uint8Array) {
  const entries = unzipSync(bytes);
  const ctKey = findZipEntryKey(entries, "[Content_Types].xml")!;
  expect(ctKey).not.toBeNull();
  const defaultExts = new Set<string>();
  const overrideParts = new Map<string, string>();
  for (const el of getDirectChildElements(parseXmlStrict(xmlOf(entries, ctKey), ctKey).documentElement)) {
    if (el.localName === "Default") {
      const ext = (el.getAttribute("Extension") ?? "").toLowerCase();
      expect(ext.length).toBeGreaterThan(0);
      expect((el.getAttribute("ContentType") ?? "").length).toBeGreaterThan(0);
      defaultExts.add(ext);
    } else if (el.localName === "Override") {
      const partName = (el.getAttribute("PartName") ?? "").toLowerCase();
      const ct = el.getAttribute("ContentType") ?? "";
      expect(partName.startsWith("/")).toBe(true);
      expect(ct.length).toBeGreaterThan(0);
      expect(overrideParts.has(partName)).toBe(false);
      overrideParts.set(partName, ct);
    }
  }

  for (const entryPath of Object.keys(entries)) {
    const lower = normalizeZipEntryPath(entryPath).toLowerCase();
    if (lower === "[content_types].xml") continue;
    const ext = lower.includes(".") ? lower.slice(lower.lastIndexOf(".") + 1) : "";
    expect(overrideParts.has(`/${lower}`) || defaultExts.has(ext), `Missing CT for ${entryPath}`).toBe(true);
    if (ext === "xml" || ext === "rels") parseXmlStrict(xmlOf(entries, entryPath), entryPath);
    if (!lower.endsWith(".rels")) continue;
    const seenIds = new Set<string>();
    for (const rel of parseRelationships(entries, entryPath, basePartForRelsPath(entryPath))) {
      expect(seenIds.has(rel.id), `Duplicate rId ${rel.id}`).toBe(false);
      seenIds.add(rel.id);
      if (!rel.external) {
        expect(findZipEntryKey(entries, rel.target), `Missing target ${rel.target}`).not.toBeNull();
      }
    }
  }

  const customKey = findZipEntryKey(entries, "docProps/custom.xml")!;
  expect(customKey).not.toBeNull();
  expect(hasSlideInkExportMarkerInCustomProps(xmlOf(entries, customKey))).toBe(true);

  const presKey = findZipEntryKey(entries, "ppt/presentation.xml")!;
  const presRoot = parseXmlStrict(xmlOf(entries, presKey), presKey).documentElement;
  const relById = new Map(
    parseRelationships(entries, relsPathForPart(presKey), presKey).map((r) => [r.id, r.target]),
  );
  const orderedSlideParts: Array<{ id: number; rId: string; part: string; hidden: boolean }> = [];
  const seenSlideIds = new Set<number>();
  for (const child of getDirectChildElements(findDirectChildByLocalName(presRoot, "sldIdLst")!)) {
    if (child.localName !== "sldId") continue;
    const id = Number.parseInt(child.getAttribute("id") ?? "", 10);
    expect(Number.isInteger(id) && id >= MIN_SLIDE_ID && id <= MAX_SLIDE_ID).toBe(true);
    expect(seenSlideIds.has(id)).toBe(false);
    seenSlideIds.add(id);

    const rId = getRelIdAttribute(child)!;
    const slideKey = findZipEntryKey(entries, relById.get(rId)!)!;
    expect(overrideParts.get(`/${normalizeZipEntryPath(slideKey).toLowerCase()}`)).toBe(SLIDE_CONTENT_TYPE);
    const slideDoc = parseXmlStrict(xmlOf(entries, slideKey), slideKey);
    const cNvPrIds = getAllElements(slideDoc)
      .filter((el) => el.localName === "cNvPr")
      .map((el) => Number.parseInt(el.getAttribute("id") ?? "", 10));
    expect(new Set(cNvPrIds).size).toBe(cNvPrIds.length);
    orderedSlideParts.push({ id, rId, part: slideKey, hidden: isSlideHidden(slideDoc.documentElement) });
  }

  const sections: Array<{ name: string; slideIds: number[] }> = [];
  for (const sectionLst of getAllElements(presRoot).filter((el) => el.localName === "sectionLst")) {
    const flattened: number[] = [];
    for (const sec of getDirectChildElements(sectionLst)) {
      if (sec.localName !== "section") continue;
      const secSldLst = findDirectChildByLocalName(sec, "sldIdLst");
      const ids = secSldLst
        ? getDirectChildElements(secSldLst)
            .filter((el) => el.localName === "sldId")
            .map((el) => Number.parseInt(el.getAttribute("id") ?? "", 10))
        : [];
      flattened.push(...ids);
      sections.push({ name: sec.getAttribute("name") ?? "", slideIds: ids });
    }
    expect(flattened).toEqual(orderedSlideParts.map((s) => s.id));
  }

  const appKey = findZipEntryKey(entries, "docProps/app.xml");
  if (appKey && entries[appKey]) {
    const appRoot = parseXmlStrict(xmlOf(entries, appKey), appKey).documentElement;
    const slidesEl = findDirectChildByLocalName(appRoot, "Slides");
    if (slidesEl) expect(Number.parseInt(slidesEl.textContent ?? "", 10)).toBe(orderedSlideParts.length);
    const hp = findDirectChildByLocalName(appRoot, "HeadingPairs");
    const tp = findDirectChildByLocalName(appRoot, "TitlesOfParts");
    if (hp && tp) {
      const variants = getDirectChildElements(findDirectChildByLocalName(hp, "vector")!).filter(
        (el) => el.localName === "variant",
      );
      let sum = 0;
      for (let i = 1; i < variants.length; i += 2) {
        sum += Number.parseInt(getDirectChildElements(variants[i]!)[0]!.textContent ?? "", 10);
      }
      const tVec = findDirectChildByLocalName(tp, "vector")!;
      const titleEls = getDirectChildElements(tVec);
      expect(Number.parseInt(tVec.getAttribute("size") ?? "", 10)).toBe(titleEls.length);
      expect(sum).toBe(titleEls.length);
    }
  }

  return { entries, orderedSlideParts, sections };
}

describe("PPTX export with inserted slides", () => {
  it("inserts at start, middle, end, and two in a row, preserving layout neighbours, docProps, and source immutability", async () => {
    const fixture = makePptx({
      slides: [
        { title: "Orig 1", layoutFile: "slideLayout1.xml" },
        { title: "Orig 2", layoutFile: "slideLayout2.xml" },
      ],
      includeAppProps: true,
    });
    const sourceSnapshot = new Uint8Array(fixture.bytes);
    const [kStart, kMid1, kMid2, kEnd] = [1_000_000_001, 1_000_000_002, 1_000_000_003, 1_000_000_004];

    const res = await annotateOk(fixture.bytes, new Map(), {
      expectedPageCount: 2,
      pageOrder: [kStart, 1, kMid1, kMid2, 2, kEnd],
      insertedPages: [
        makeInsertedMeta(kStart, 0, "blank"),
        makeInsertedMeta(kMid1, 1, "lined"),
        makeInsertedMeta(kMid2, kMid1, "grid"),
        makeInsertedMeta(kEnd, 2, "blank"),
      ],
    });

    expect(fixture.bytes).toEqual(sourceSnapshot);
    expect(res.slideCount).toBe(6);

    const { entries, orderedSlideParts } = assertValidPptxPackage(res.bytes);
    expect(orderedSlideParts).toHaveLength(6);
    expect([orderedSlideParts[1]!.part, orderedSlideParts[4]!.part]).toEqual([
      "ppt/slides/slide1.xml",
      "ppt/slides/slide2.xml",
    ]);

    for (const [idx, expectedLayout] of [
      [0, "ppt/slideLayouts/slideLayout1.xml"],
      [2, "ppt/slideLayouts/slideLayout1.xml"],
      [3, "ppt/slideLayouts/slideLayout1.xml"],
      [5, "ppt/slideLayouts/slideLayout2.xml"],
    ] as const) {
      const part = orderedSlideParts[idx]!.part;
      const xml = xmlOf(entries, part);
      expect(xml).toContain('showMasterSp="0"');
      expect(xml).toContain('<p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>');
      expect(xml).not.toContain("<p:ph");
      const layoutRel = parseRelationships(entries, relsPathForPart(part), part).find((r) =>
        r.type.toLowerCase().endsWith("/slidelayout"),
      );
      expect(layoutRel?.target).toBe(expectedLayout);
    }

    const appXml = xmlOf(entries, "docProps/app.xml");
    for (const token of [
      "<Slides>6</Slides>",
      "<vt:i4>6</vt:i4>",
      "<vt:lpstr>Orig 1</vt:lpstr>",
      "<vt:lpstr>Orig 2</vt:lpstr>",
    ]) {
      expect(appXml).toContain(token);
    }
  });

  it("keeps hidden slides next to their own neighbours before and after insert points", async () => {
    const fixture = makePptx({
      slides: [
        { title: "H0", hidden: true },
        { title: "V1" },
        { title: "H1", hidden: true },
        { title: "V2" },
        { title: "H2", hidden: true },
        { title: "V3" },
        { title: "H3", hidden: true },
      ],
    });
    const [k0, k1, k2, k3, k4] = [1_000_000_010, 1_000_000_011, 1_000_000_012, 1_000_000_013, 1_000_000_014];
    const res = await annotateOk(fixture.bytes, new Map(), {
      expectedPageCount: 3,
      pageOrder: [k0, 1, k1, k2, 2, k3, 3, k4],
      insertedPages: [
        makeInsertedMeta(k0, 0),
        makeInsertedMeta(k1, 1),
        makeInsertedMeta(k2, k1),
        makeInsertedMeta(k3, 2),
        makeInsertedMeta(k4, 3),
      ],
    });

    const { entries, orderedSlideParts } = assertValidPptxPackage(res.bytes);
    const names = ["H0", "V1", "H1", "V2", "H2", "V3", "H3"];
    const nameByPart = Object.fromEntries(names.map((n, i) => [`ppt/slides/slide${i + 1}.xml`, n]));
    expect(orderedSlideParts.map((s) => nameByPart[s.part] ?? "INS")).toEqual([
      "H0",
      "INS",
      "V1",
      "INS",
      "INS",
      "H1",
      "V2",
      "INS",
      "H2",
      "V3",
      "INS",
      "H3",
    ]);
    for (const hiddenPart of [1, 3, 5, 7]) {
      expect(entries[`ppt/slides/slide${hiddenPart}.xml`]).toEqual(
        fixture.entries[`ppt/slides/slide${hiddenPart}.xml`],
      );
    }
  });

  it("updates p14:sectionLst so inserted slide ids live in their neighbour sections", async () => {
    const fixture = makePptx({
      slides: [
        { title: "H0", hidden: true },
        { title: "V1" },
        { title: "H1", hidden: true },
        { title: "V2" },
        { title: "V3" },
      ],
      sections: [
        { name: "Intro", id: "{00000001-0000-0000-0000-000000000001}", slideIds: [256, 257, 258] },
        { name: "Body", id: "{00000001-0000-0000-0000-000000000002}", slideIds: [259, 260] },
      ],
    });
    const [kStart, kAfter1, kAfter2a, kAfter2b, kEnd] = [
      1_000_000_101, 1_000_000_102, 1_000_000_103, 1_000_000_104, 1_000_000_105,
    ];
    const res = await annotateOk(fixture.bytes, new Map(), {
      expectedPageCount: 3,
      pageOrder: [kStart, 1, kAfter1, 2, kAfter2a, kAfter2b, 3, kEnd],
      insertedPages: [
        makeInsertedMeta(kStart, 0),
        makeInsertedMeta(kAfter1, 1),
        makeInsertedMeta(kAfter2a, 2),
        makeInsertedMeta(kAfter2b, kAfter2a),
        makeInsertedMeta(kEnd, 3),
      ],
    });

    const { orderedSlideParts, sections } = assertValidPptxPackage(res.bytes);
    expect(sections.map((s) => s.name)).toEqual(["Intro", "Body"]);
    expect(sections[0]!.slideIds).toHaveLength(5);
    expect([sections[0]!.slideIds[0], sections[0]!.slideIds[2], sections[0]!.slideIds[4]]).toEqual([
      256, 257, 258,
    ]);
    expect(sections[1]!.slideIds).toHaveLength(5);
    expect([sections[1]!.slideIds[0], sections[1]!.slideIds[3]]).toEqual([259, 260]);
    expect([...sections[0]!.slideIds, ...sections[1]!.slideIds]).toEqual(
      orderedSlideParts.map((s) => s.id),
    );
  });

  it("preserves speaker notes on original slides when slides are inserted", async () => {
    const fixture = makePptx({
      slides: [
        { title: "V1", notes: "Note for original 1" },
        { title: "Hidden", hidden: true, notes: "Hidden note" },
        { title: "V2", notes: "Note for original 2" },
      ],
    });
    const sourceNotes = extractPptxSpeakerNotes(fixture.bytes, { expectedPageCount: 2 });
    expect(sourceNotes.ok && sourceNotes.notesBySlide.get(1)).toBe("Note for original 1");
    expect(sourceNotes.ok && sourceNotes.notesBySlide.get(2)).toBe("Note for original 2");

    const [kStart, kMid] = [1_000_000_201, 1_000_000_202];
    const res = await annotateOk(fixture.bytes, new Map(), {
      expectedPageCount: 2,
      pageOrder: [kStart, 1, kMid, 2],
      insertedPages: [makeInsertedMeta(kStart, 0), makeInsertedMeta(kMid, 1)],
    });

    assertValidPptxPackage(res.bytes);
    const exportedNotes = extractPptxSpeakerNotes(res.bytes, { expectedPageCount: 4 });
    expect(exportedNotes.ok).toBe(true);
    if (!exportedNotes.ok) return;
    expect([1, 2, 3, 4].map((n) => exportedNotes.notesBySlide.get(n))).toEqual([
      undefined,
      "Note for original 1",
      undefined,
      "Note for original 2",
    ]);
  });

  it("supports Strict OOXML namespaces for inserted slides, ink, pictures, text boxes, and sections", async () => {
    const fixture = makePptx({
      strict: true,
      slides: [{ title: "Strict 1" }, { title: "Strict 2" }],
      sections: [{ name: "Main", id: "{00000002-0000-0000-0000-000000000001}", slideIds: [256, 257] }],
    });
    const kIns = 1_000_000_301;
    const inkMap = new Map<number, SlideInk>([
      [
        kIns,
        makeSlideInk(kIns, [colorStroke("s-strict", "#1d4ed8", [40, 40, 0.5, 0, 160, 80, 0.5, 20])], {
          objects: [
            makeImageObj("obj-img-strict", "pic.png", { x: 100, y: 100 }),
            makeTextBox("obj-txt-strict", {
              text: "Strict inserted text",
              size: 18,
              color: "#dc2626",
              x: 240,
              y: 120,
              width: 200,
              height: 40,
            }),
          ],
        }),
      ],
    ]);

    const res = await annotateOk(fixture.bytes, inkMap, {
      expectedPageCount: 2,
      pageOrder: [1, kIns, 2],
      insertedPages: [makeInsertedMeta(kIns, 1, "lined")],
      readImageBytes: async (file) => (file === "pic.png" ? TINY_PNG : null),
    });

    const { entries, orderedSlideParts, sections } = assertValidPptxPackage(res.bytes);
    expect(orderedSlideParts).toHaveLength(3);
    expect(sections[0]!.slideIds).toHaveLength(3);

    const insertedPart = orderedSlideParts[1]!.part;
    const slideXml = xmlOf(entries, insertedPart);
    for (const token of [P_NS_STRICT, A_NS_STRICT, R_NS_STRICT, "Strict inserted text", "<p:pic>", "<p:cxnSp>"]) {
      expect(slideXml).toContain(token);
    }
    const strictRelBase = "http://purl.oclc.org/ooxml/officeDocument/relationships";
    expect(xmlOf(entries, "ppt/_rels/presentation.xml.rels")).toContain(`${strictRelBase}/slide`);
    const insertedRelsXml = xmlOf(entries, relsPathForPart(insertedPart));
    expect(insertedRelsXml).toContain(`${strictRelBase}/slideLayout`);
    expect(insertedRelsXml).toContain(`${strictRelBase}/image`);
  });

  it("keeps ink on original slides after an insert on its own slide in both annotated and pictures modes", async () => {
    const fixture = makePptx({ slides: [{ title: "Original 1" }, { title: "Original 2" }] });
    const [kBefore, kMiddle] = [1_000_000_401, 1_000_000_402];
    const pageOrder = [kBefore, 1, kMiddle, 2];
    const insertedPages = [makeInsertedMeta(kBefore, 0), makeInsertedMeta(kMiddle, 1)];
    const entriesSpec = [
      [kBefore, "s-before", "#15803d", 30, "15803D"],
      [1, "s-orig1", "#1d4ed8", 60, "1D4ED8"],
      [kMiddle, "s-mid", "#7c3aed", 90, "7C3AED"],
      [2, "s-orig2", "#dc2626", 120, "DC2626"],
    ] as const;
    const inkMap = new Map<number, SlideInk>(
      entriesSpec.map(([key, id, color, y]) => [
        key,
        makeSlideInk(key, [colorStroke(id, color, [30, y, 0.5, 0, 120, y, 0.5, 10])]),
      ]),
    );

    const annotated = await exportDeckToPptx({
      pdfBytes: new Uint8Array([1, 2, 3]),
      pdfPageCount: 4,
      pageOrder,
      insertedPages,
      pdfMtimeMs: 2000,
      sourcePptxBytes: fixture.bytes,
      sourcePptxMtimeMs: 1000,
      inkBySlide: inkMap,
    });
    expect(annotated).toMatchObject({ mode: "annotated", slideCount: 4, strokeCount: 4 });
    const annPkg = assertValidPptxPackage(annotated.bytes);
    entriesSpec.forEach(([, , , , hex], idx) => {
      expect(xmlOf(annPkg.entries, annPkg.orderedSlideParts[idx]!.part)).toContain(`val="${hex}"`);
    });
    expect(xmlOf(annPkg.entries, annPkg.orderedSlideParts[1]!.part)).toContain("Original 1");
    expect(xmlOf(annPkg.entries, annPkg.orderedSlideParts[3]!.part)).toContain("Original 2");

    const pictures = await exportDeckToPptx({
      pdfBytes: new Uint8Array([1, 2, 3]),
      pdfPageCount: 4,
      pageOrder,
      insertedPages,
      inkBySlide: inkMap,
      renderPages: makeRenderPages(4),
    });
    expect(pictures).toMatchObject({ mode: "pictures", slideCount: 4, strokeCount: 4 });
    const picPkg = assertValidPptxPackage(pictures.bytes);
    entriesSpec.forEach(([, , , , hex], idx) => {
      expect(xmlOf(picPkg.entries, picPkg.orderedSlideParts[idx]!.part)).toContain(`val="${hex}"`);
    });
  });

  it("places ink, picture, and text box on an inserted slide scaled to the presentation slide size", async () => {
    const fixture = makePptx({
      slides: [{ title: "Base" }],
      slideCx: 960 * EMU_PER_PT,
      slideCy: 540 * EMU_PER_PT,
    });
    const layers = [
      makeLayer("layer-1", 0, { name: "Visible", updatedAt: 1 }),
      makeLayer("layer-2", 1, { name: "Hidden", hidden: true, updatedAt: 1 }),
    ];
    const kIns = 1_000_000_501;
    const inkMap = new Map<number, SlideInk>([
      [
        kIns,
        makeSlideInk(kIns, [colorStroke("s-ins-pen", "#1d4ed8", [50, 50, 0.5, 0, 150, 100, 0.5, 20])], {
          size: { width: 480, height: 270 },
          objects: [
            makeImageObj("obj-ins-pic", "photo.png", { x: 100, y: 60, width: 80, height: 50, layer: "layer-1" }),
            makeTextBox("obj-ins-txt", {
              text: "Inserted slide note",
              font: "serif",
              size: 16,
              color: "#dc2626",
              bold: true,
              x: 200,
              y: 120,
              width: 150,
              height: 40,
              layer: "layer-1",
            }),
            makeTextBox("obj-ins-hidden", {
              text: "Must stay hidden",
              size: 14,
              color: "#000000",
              x: 10,
              y: 10,
              width: 100,
              height: 20,
              layer: "layer-2",
            }),
          ],
        }),
      ],
    ]);

    const res = await annotateOk(fixture.bytes, inkMap, {
      expectedPageCount: 1,
      pageOrder: [1, kIns],
      insertedPages: [makeInsertedMeta(kIns, 1, "blank", 480, 270)],
      layers,
      readImageBytes: async (file) => (file === "photo.png" ? TINY_PNG : null),
    });

    const { entries, orderedSlideParts } = assertValidPptxPackage(res.bytes);
    const insXml = xmlOf(entries, orderedSlideParts[1]!.part);
    for (const token of [
      `name="${SLIDE_INK_SHAPE_NAME_PREFIX} 1"`,
      `name="${SLIDE_INK_SHAPE_NAME_PREFIX} Picture 1"`,
      `name="${SLIDE_INK_SHAPE_NAME_PREFIX} Text 1"`,
      "Inserted slide note",
      `<a:off x="${200 * EMU_PER_PT}" y="${120 * EMU_PER_PT}"/><a:ext cx="${160 * EMU_PER_PT}" cy="${100 * EMU_PER_PT}"/>`,
      'sz="3200"',
    ]) {
      expect(insXml).toContain(token);
    }
    expect(insXml).not.toContain("Must stay hidden");
  });

  it("draws native guide lines for lined and grid inserted slides and keeps ink above guides", async () => {
    const fixture = makePptx({
      slides: [{ title: "Base" }],
      slideCx: 960 * EMU_PER_PT,
      slideCy: 540 * EMU_PER_PT,
    });
    const [kBlank, kLined, kGrid] = [1_000_000_601, 1_000_000_602, 1_000_000_603];
    const inkMap = new Map<number, SlideInk>([
      [
        kLined,
        makeSlideInk(kLined, [colorStroke("s-lined", "#dc2626", [60, 60, 0.5, 0, 240, 120, 0.5, 20])], {
          size: { width: 960, height: 540 },
        }),
      ],
    ]);

    const res = await annotateOk(fixture.bytes, inkMap, {
      expectedPageCount: 1,
      pageOrder: [1, kBlank, kLined, kGrid],
      insertedPages: [
        makeInsertedMeta(kBlank, 1, "blank", 960, 540),
        makeInsertedMeta(kLined, kBlank, "lined", 960, 540),
        makeInsertedMeta(kGrid, kLined, "grid", 960, 540),
      ],
    });

    const { entries, orderedSlideParts } = assertValidPptxPackage(res.bytes);
    const [blankXml, linedXml, gridXml] = [1, 2, 3].map((i) => xmlOf(entries, orderedSlideParts[i]!.part));

    expect(blankXml).not.toContain("<p:cxnSp>");
    expect(linedXml!.match(/<p:cxnSp>/g) ?? []).toHaveLength(16);
    expect(linedXml).toContain('val="D6DBE6"');
    expect(linedXml).toContain('cy="0"');
    expect(linedXml!.indexOf(`name="${SLIDE_INK_SHAPE_NAME_PREFIX} 1"`)).toBeGreaterThan(
      linedXml!.lastIndexOf("</p:cxnSp>"),
    );

    expect(gridXml!.match(/<p:cxnSp>/g) ?? []).toHaveLength(31 + 17);
    expect(gridXml).toContain('val="DBE0E8"');
    expect(gridXml).toContain(`cx="0" cy="${540 * EMU_PER_PT}"`);
    expect(gridXml).toContain(`cx="${960 * EMU_PER_PT}" cy="0"`);
  });

  it("produces byte-identical output when pageOrder and insertedPages are omitted or contain no inserted slides", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-25T12:00:00Z") });
    onTestFinished(() => void vi.useRealTimers());
    const fixture = makePptx({ slides: [{ title: "S1" }, { title: "S2" }], includeAppProps: true });
    const inkMap = new Map<number, SlideInk>([
      [1, makeSlideInk(1, [colorStroke("s1", "#1d4ed8", [20, 20, 0.5, 0, 120, 60, 0.5, 16])])],
    ]);

    const withoutOpts = await annotateOk(fixture.bytes, inkMap, { expectedPageCount: 2 });
    const withUndefined = await annotateOk(fixture.bytes, inkMap, {
      expectedPageCount: 2,
      pageOrder: undefined,
      insertedPages: undefined,
    });
    const withOriginalOnly = await annotateOk(fixture.bytes, inkMap, {
      expectedPageCount: 2,
      pageOrder: [1, 2],
      insertedPages: [],
    });
    expect(withUndefined.bytes).toEqual(withoutOpts.bytes);
    expect(withOriginalOnly.bytes).toEqual(withoutOpts.bytes);

    const outEntries = unzipSync(withoutOpts.bytes);
    expect(outEntries["ppt/presentation.xml"]).toEqual(fixture.entries["ppt/presentation.xml"]);
    expect(outEntries["docProps/app.xml"]).toEqual(fixture.entries["docProps/app.xml"]);

    const fixedNow = new Date("2026-12-25T12:00:00Z");
    const renderTwo = makeRenderPages(2);
    const picWithout = await exportPdfPicturesToPptx(new Uint8Array([1]), inkMap, {
      renderPages: renderTwo,
      now: fixedNow,
    });
    const picWithOrder = await exportPdfPicturesToPptx(new Uint8Array([1]), inkMap, {
      pageOrder: [1, 2],
      renderPages: renderTwo,
      now: fixedNow,
    });
    expect(picWithOrder.bytes).toEqual(picWithout.bytes);
  });

  it("compares original page count rather than total page count and wraps slide ids within the allowed range", async () => {
    const boundaryFixture = makePptx({
      slides: [
        { sldId: MAX_SLIDE_ID - 1, title: "S1" },
        { sldId: MAX_SLIDE_ID, title: "S2" },
      ],
    });
    const [k1, k2] = [1_000_000_701, 1_000_000_702];
    const res = await annotateOk(boundaryFixture.bytes, new Map(), {
      expectedPageCount: 2,
      pageOrder: [1, k1, k2, 2],
      insertedPages: [makeInsertedMeta(k1, 1), makeInsertedMeta(k2, k1)],
    });

    const { orderedSlideParts } = assertValidPptxPackage(res.bytes);
    expect(orderedSlideParts.map((s) => s.id)).toEqual([
      MAX_SLIDE_ID - 1,
      MIN_SLIDE_ID,
      MIN_SLIDE_ID + 1,
      MAX_SLIDE_ID,
    ]);

    const mismatch = await exportDeckToPptx({
      pdfBytes: new Uint8Array([1, 2, 3]),
      pdfPageCount: 4,
      pageOrder: [k1, 1, k2, 2, 3],
      insertedPages: [makeInsertedMeta(k1, 0), makeInsertedMeta(k2, 1)],
      pdfMtimeMs: 2000,
      sourcePptxBytes: boundaryFixture.bytes,
      sourcePptxMtimeMs: 1000,
      inkBySlide: new Map(),
      renderPages: makeRenderPages(5),
    });
    expect(mismatch.mode).toBe("pictures");
    expect(mismatch.fallbackReason).toContain("2 visible slides");
    expect(mismatch.fallbackReason).toContain("3 pages");
  });

  it("handles all-hidden source decks, missing insertedPages metadata, and ignores removed slide ink", async () => {
    const allHidden = makePptx({ slides: [{ title: "Hidden only", hidden: true }] });
    const [kActive, kRemoved] = [1_000_000_801, 1_000_000_802];
    const warnings: string[] = [];
    const inkMap = new Map<number, SlideInk>([
      [kActive, makeSlideInk(kActive, [colorStroke("s-active", "#1d4ed8", [20, 20, 0.5, 0, 100, 40, 0.5, 16])])],
      [
        kRemoved,
        makeSlideInk(kRemoved, [colorStroke("s-removed", "#dc2626", [20, 20, 0.5, 0, 100, 40, 0.5, 16])], {
          objects: [makeImageObj("obj-removed-img", "missing-removed.png", { x: 10, y: 10, width: 50, height: 50 })],
        }),
      ],
    ]);

    const res = await annotateOk(allHidden.bytes, inkMap, {
      expectedPageCount: 0,
      pageOrder: [kActive],
      readImageBytes: async () => null,
      onWarning: (msg) => warnings.push(msg),
    });

    expect(res).toMatchObject({ slideCount: 1, strokeCount: 1 });
    expect(warnings).toEqual([]);

    const { entries, orderedSlideParts } = assertValidPptxPackage(res.bytes);
    expect(orderedSlideParts).toHaveLength(2);
    expect([orderedSlideParts[0]!.hidden, orderedSlideParts[1]!.hidden]).toEqual([true, false]);
    expect(xmlOf(entries, orderedSlideParts[1]!.part)).toContain('val="1D4ED8"');
  });
});
