import {
  DOMParser as XmldomParser,
  XMLSerializer as XmldomSerializer,
  onErrorStopParsing,
} from "@xmldom/xmldom";
import { strToU8, zipSync } from "fflate";
import { afterAll, beforeAll } from "vitest";
import { SLIDE_CONTENT_TYPE } from "../../src/deck/exportPptxInsertedSlide";
import { A_NS_STRICT, P_NS_STRICT, R_NS_STRICT } from "../../src/deck/exportPptxPackage";
import { TINY_PNG } from "./builders";
import { ensureGlobalWindow } from "./obsidianMock";

class StrictXmldomParser extends XmldomParser {
  constructor() {
    super({ onError: onErrorStopParsing });
  }
}

export function installXmldom(withSerializer = true): void {
  let origParser: typeof globalThis.DOMParser;
  let origSerializer: typeof globalThis.XMLSerializer;
  beforeAll(() => {
    ensureGlobalWindow();
    origParser = globalThis.DOMParser;
    Object.defineProperty(globalThis, "DOMParser", { value: StrictXmldomParser, configurable: true });
    if (withSerializer) {
      origSerializer = globalThis.XMLSerializer;
      Object.defineProperty(globalThis, "XMLSerializer", { value: XmldomSerializer, configurable: true });
    }
  });
  afterAll(() => {
    Object.defineProperty(globalThis, "DOMParser", { value: origParser, configurable: true });
    if (withSerializer) {
      Object.defineProperty(globalThis, "XMLSerializer", { value: origSerializer, configurable: true });
    }
  });
}

export interface PptxNotesSpec {
  fileName?: string;
  text?: string;
  bodyParagraphsXml?: string;
  includePlaceholders?: boolean;
  includeFreeTextBox?: boolean;
}

export interface PptxSlideSpec {
  fileName?: string;
  rId?: string;
  sldId?: number;
  title?: string;
  hidden?: boolean | "false";
  layoutFile?: string;
  existingIds?: number[];
  includeAlternateContent?: boolean;
  includeExtLst?: boolean;
  notes?: string | PptxNotesSpec;
}

export interface PptxOptions {
  slides: PptxSlideSpec[];
  sections?: Array<{ name: string; id: string; slideIds: number[] }>;
  strict?: boolean;
  includeAppProps?: boolean;
  includePngDefault?: boolean;
  slideCx?: number;
  slideCy?: number;
  extraMediaBytes?: Uint8Array;
  extraEntries?: Record<string, Uint8Array>;
  level?: 0 | 6;
}

const XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;
const RELS_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types";
const SP_HDR = `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>`;
const rel = (id: string, type: string, target: string) =>
  `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`;
const relsDoc = (items: string[]) => strToU8(`${XML}<Relationships xmlns="${RELS_NS}">${items.join("")}</Relationships>`);
const ov = (part: string, ct: string) => `<Override PartName="${part}" ContentType="${ct}"/>`;
const sp = (id: number, name: string, body: string, ph = "", xfrm = "") =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr>${ph}</p:nvPr></p:nvSpPr>` +
  `<p:spPr>${xfrm}</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/>${body}</p:txBody></p:sp>`;
const para = (text: string) => `<a:p><a:r><a:t>${text}</a:t></a:r></a:p>`;

function buildNotesXml(spec: PptxNotesSpec, ns: string): string {
  const phs = spec.includePlaceholders
    ? [
        sp(2, "Slide Image", para("SLIDE_IMAGE_TEXT"), `<p:ph type="sldImg"/>`),
        sp(4, "Slide Number", `<a:p><a:fld id="{1}" type="slidenum"><a:t>99</a:t></a:fld></a:p>`, `<p:ph type="sldNum" idx="5"/>`),
        sp(5, "Date", para("2026-12-25"), `<p:ph type="dt" idx="2"/>`),
        sp(6, "Header", para("CONFIDENTIAL HEADER"), `<p:ph type="hdr" idx="4"/>`),
        sp(7, "Footer", para("DECK FOOTER"), `<p:ph type="ftr" idx="3"/>`),
      ].join("")
    : "";
  const freeBox = spec.includeFreeTextBox ? sp(8, "Floating Box", para("UNRELATED FLOATING TEXT")) : "";
  const bodyXml = spec.bodyParagraphsXml ?? (spec.text !== undefined ? para(spec.text) : undefined);
  const body = bodyXml !== undefined ? sp(3, "Notes", bodyXml, `<p:ph type="body" idx="1"/>`) : "";
  return `${XML}<p:notes ${ns}><p:cSld><p:spTree>${SP_HDR}${phs}${body}${freeBox}</p:spTree></p:cSld></p:notes>`;
}

export function makePptx(options: PptxOptions): { bytes: Uint8Array; entries: Record<string, Uint8Array> } {
  const strict = Boolean(options.strict);
  const pNs = strict ? P_NS_STRICT : "http://schemas.openxmlformats.org/presentationml/2006/main";
  const aNs = strict ? A_NS_STRICT : "http://schemas.openxmlformats.org/drawingml/2006/main";
  const rNs = strict ? R_NS_STRICT : "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const relBase = strict
    ? "http://purl.oclc.org/ooxml/officeDocument/relationships"
    : "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const ns = `xmlns:a="${aNs}" xmlns:r="${rNs}" xmlns:p="${pNs}"`;
  const [cx, cy] = [options.slideCx ?? 9144000, options.slideCy ?? 5143500];

  const slides = options.slides.map((s, i) => ({
    ...s,
    fileName: s.fileName ?? `slide${i + 1}.xml`,
    rId: s.rId ?? `rId${i + 2}`,
    sldId: s.sldId ?? 256 + i,
    title: s.title ?? `Slide ${i + 1}`,
    layoutFile: s.layoutFile ?? "slideLayout1.xml",
  }));
  const layouts = [...new Set(["slideLayout1.xml", ...slides.map((s) => s.layoutFile)])];
  const overrides = [
    ov("/ppt/presentation.xml", "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"),
    ov("/ppt/slideMasters/slideMaster1.xml", "application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"),
    ov("/ppt/theme/theme1.xml", "application/vnd.openxmlformats-officedocument.theme+xml"),
    ...layouts.map((l) => ov(`/ppt/slideLayouts/${l}`, "application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml")),
    ...slides.map((s) => ov(`/ppt/slides/${s.fileName}`, SLIDE_CONTENT_TYPE)),
  ];
  const rootRels = [rel("rId1", `${relBase}/officeDocument`, "ppt/presentation.xml")];
  if (options.includeAppProps) {
    overrides.push(ov("/docProps/app.xml", "application/vnd.openxmlformats-officedocument.extended-properties+xml"));
    rootRels.push(rel("rId2", `${relBase}/extended-properties`, "docProps/app.xml"));
  }

  const sectionXml = options.sections
    ? `<p:extLst><p:ext uri="{521415D9-36F7-43E2-AB2F-B90AF26B5E84}">` +
      `<p14:sectionLst xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main">` +
      options.sections
        .map(
          (sec) =>
            `<p14:section name="${sec.name}" id="${sec.id}"><p14:sldIdLst>` +
            sec.slideIds.map((id) => `<p14:sldId id="${id}"/>`).join("") +
            `</p14:sldIdLst></p14:section>`,
        )
        .join("") +
      `</p14:sectionLst></p:ext></p:extLst>`
    : "";

  const entries: Record<string, Uint8Array> = {
    "_rels/.rels": relsDoc(rootRels),
    "ppt/presentation.xml": strToU8(
      `${XML}<p:presentation ${ns}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
        `<p:sldIdLst>${slides.map((s) => `<p:sldId id="${s.sldId}" r:id="${s.rId}"/>`).join("")}</p:sldIdLst>` +
        `<p:sldSz cx="${cx}" cy="${cy}"/><p:notesSz cx="6858000" cy="9144000"/>${sectionXml}</p:presentation>`,
    ),
    "ppt/_rels/presentation.xml.rels": relsDoc([
      rel("rId1", `${relBase}/slideMaster`, "slideMasters/slideMaster1.xml"),
      ...slides.map((s) => rel(s.rId, `${relBase}/slide`, `slides/${s.fileName}`)),
    ]),
    "ppt/slideMasters/slideMaster1.xml": strToU8(
      `${XML}<p:sldMaster ${ns}><p:cSld><p:spTree>${SP_HDR}</p:spTree></p:cSld>` +
        `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>` +
        `<p:sldLayoutIdLst>${layouts.map((_, i) => `<p:sldLayoutId id="${2147483649 + i}" r:id="rId${i + 1}"/>`).join("")}</p:sldLayoutIdLst></p:sldMaster>`,
    ),
    "ppt/slideMasters/_rels/slideMaster1.xml.rels": relsDoc([
      ...layouts.map((l, i) => rel(`rId${i + 1}`, `${relBase}/slideLayout`, `../slideLayouts/${l}`)),
      rel(`rId${layouts.length + 1}`, `${relBase}/theme`, "../theme/theme1.xml"),
    ]),
    "ppt/theme/theme1.xml": strToU8(`${XML}<a:theme xmlns:a="${aNs}" name="Untouched"/>`),
  };

  for (const layout of layouts) {
    entries[`ppt/slideLayouts/${layout}`] = strToU8(
      `${XML}<p:sldLayout ${ns} type="blank"><p:cSld><p:spTree>${SP_HDR}</p:spTree></p:cSld></p:sldLayout>`,
    );
    entries[`ppt/slideLayouts/_rels/${layout}.rels`] = relsDoc([
      rel("rId1", `${relBase}/slideMaster`, "../slideMasters/slideMaster1.xml"),
    ]);
  }
  if (options.extraMediaBytes) entries["ppt/media/image1.png"] = options.extraMediaBytes;

  let notesIdx = 0;
  const xfrm = `<a:xfrm><a:off x="100000" y="100000"/><a:ext cx="1000000" cy="400000"/></a:xfrm>`;
  for (const s of slides) {
    const showAttr = s.hidden === true ? ` show="0"` : s.hidden === "false" ? ` show="false"` : "";
    const shapes = (s.existingIds ?? [2]).map((id) => sp(id, `Text ${id}`, para(s.title), "", xfrm)).join("");
    const mc = s.includeAlternateContent
      ? `<mc:AlternateContent xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main">` +
        `<mc:Choice Requires="a14"><p:sp><p:nvSpPr><p:cNvPr id="42" name="ModernShape"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/></p:sp></mc:Choice>` +
        `<mc:Fallback><p:sp><p:nvSpPr><p:cNvPr id="43" name="FallbackShape"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/></p:sp></mc:Fallback></mc:AlternateContent>`
      : "";
    const ext = s.includeExtLst ? `<p:extLst><p:ext uri="{D0E2E5A0-0000-0000-0000-000000000001}"/></p:extLst>` : "";
    const mcNs = s.includeAlternateContent ? ` xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"` : "";
    entries[`ppt/slides/${s.fileName}`] = strToU8(
      `${XML}<p:sld ${ns}${mcNs}${showAttr}><p:cSld><p:spTree>${SP_HDR}${shapes}${mc}${ext}</p:spTree></p:cSld></p:sld>`,
    );
    const slideRels = [rel("rId1", `${relBase}/slideLayout`, `../slideLayouts/${s.layoutFile}`)];
    if (s.notes !== undefined) {
      const noteSpec: PptxNotesSpec = typeof s.notes === "string" ? { text: s.notes } : s.notes;
      const notesFile = noteSpec.fileName ?? `notesSlide${++notesIdx}.xml`;
      slideRels.push(rel("rId2", `${relBase}/notesSlide`, `../notesSlides/${notesFile}`));
      overrides.push(ov(`/ppt/notesSlides/${notesFile}`, "application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"));
      entries[`ppt/notesSlides/${notesFile}`] = strToU8(buildNotesXml(noteSpec, ns));
      entries[`ppt/notesSlides/_rels/${notesFile}.rels`] = relsDoc([
        rel("rId1", `${relBase}/slide`, `../slides/${s.fileName}`),
      ]);
    }
    entries[`ppt/slides/_rels/${s.fileName}.rels`] = relsDoc(slideRels);
  }

  if (options.includeAppProps) {
    const hiddenCount = slides.filter((s) => s.hidden === true || s.hidden === "false").length;
    entries["docProps/app.xml"] = strToU8(
      `${XML}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">` +
        `<Application>Test</Application><Slides>${slides.length}</Slides><HiddenSlides>${hiddenCount}</HiddenSlides>` +
        `<HeadingPairs><vt:vector size="4" baseType="variant"><vt:variant><vt:lpstr>Theme</vt:lpstr></vt:variant><vt:variant><vt:i4>1</vt:i4></vt:variant>` +
        `<vt:variant><vt:lpstr>Slide Titles</vt:lpstr></vt:variant><vt:variant><vt:i4>${slides.length}</vt:i4></vt:variant></vt:vector></HeadingPairs>` +
        `<TitlesOfParts><vt:vector size="${1 + slides.length}" baseType="lpstr"><vt:lpstr>Theme</vt:lpstr>` +
        `${slides.map((s) => `<vt:lpstr>${s.title}</vt:lpstr>`).join("")}</vt:vector></TitlesOfParts></Properties>`,
    );
  }

  const pngDef = options.extraMediaBytes || options.includePngDefault
    ? `<Default Extension="png" ContentType="image/png"/>`
    : "";
  entries["[Content_Types].xml"] = strToU8(
    `${XML}<Types xmlns="${CT_NS}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
      `<Default Extension="xml" ContentType="application/xml"/>${pngDef}${overrides.join("")}</Types>`,
  );
  if (options.extraEntries) Object.assign(entries, options.extraEntries);
  return { bytes: zipSync(entries, options.level !== undefined ? { level: options.level } : undefined), entries };
}

export function makeRenderPages(count: number, widthPt = 720, heightPt = 405) {
  return async (
    _bytes: Uint8Array,
    onPage: (
      page: { pageNumber: number; widthPt: number; heightPt: number; imageBytes: Uint8Array; mimeType: "image/png" },
      total: number,
    ) => Promise<void> | void,
  ): Promise<number> => {
    for (let i = 1; i <= count; i++) {
      await onPage({ pageNumber: i, widthPt, heightPt, imageBytes: TINY_PNG, mimeType: "image/png" }, count);
    }
    return count;
  };
}
