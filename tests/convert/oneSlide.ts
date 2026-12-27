import { strToU8, zipSync } from "fflate";
import type { ConvertHost } from "../../src/convert/types";
import { convertWith, type SlideRenderers } from "../../src/convert/slide";
import { createFakeFontBook, createRecordingPdf, type PageOp } from "./recordingPdf";
import type { TextRequest } from "../../src/convert/types";

export interface SlideParts {
  slide: string;
  background?: string;
  master?: string;
  layout?: string;
  theme?: string;
  rels?: string;
  files?: Record<string, string | Uint8Array>;
}

const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/";

export const relationship = (id: string, type: string, target: string): string =>
  `<Relationship Id="${id}" Type="${REL}${type}" Target="${target}"/>`;

const rels = (...entries: string[]): string => `<Relationships>${entries.join("")}</Relationships>`;

export const xfrm = (x: number, y: number, w: number, h: number, extra = ""): string =>
  `<a:xfrm ${extra}><a:off x="${x * 12700}" y="${y * 12700}"/><a:ext cx="${w * 12700}" cy="${h * 12700}"/></a:xfrm>`;

export const shape = (spPr: string, rest = "", ph = ""): string =>
  `<p:sp><p:nvSpPr><p:cNvPr id="2" name="S"/><p:nvPr>${ph}</p:nvPr></p:nvSpPr><p:spPr>${spPr}</p:spPr>${rest}</p:sp>`;

export async function renderOne(
  parts: SlideParts,
  host: ConvertHost = {},
): Promise<{ ops: PageOp[]; texts: TextRequest[]; pixels: Uint8ClampedArray[]; warnings: string[] }> {
  const recording = createRecordingPdf();
  const texts: TextRequest[] = [];
  const pixels: Uint8ClampedArray[] = [];
  const renderers: SlideRenderers = {
    drawText: (_scope, request) => {
      texts.push(request);
      return { height: 0 };
    },
    drawTable: () => undefined,
    drawChart: () => undefined,
  };
  const files: Record<string, string | Uint8Array> = {
    "_rels/.rels": rels(relationship("r1", "officeDocument", "ppt/presentation.xml")),
    "ppt/presentation.xml":
      '<p:presentation><p:sldIdLst><p:sldId r:id="r1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>',
    "ppt/_rels/presentation.xml.rels": rels(relationship("r1", "slide", "slides/slide1.xml")),
    "ppt/theme/theme1.xml": `<a:theme><a:themeElements><a:clrScheme>
      <a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:accent1><a:srgbClr val="0000FF"/></a:accent1></a:clrScheme><a:fmtScheme>${
        parts.theme ??
        `<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
        <a:lnStyleLst><a:ln w="25400"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>`
      }</a:fmtScheme></a:themeElements></a:theme>`,
    "ppt/slideMasters/slideMaster1.xml": `<p:sldMaster><p:cSld><p:spTree>${parts.master ?? ""}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1"/></p:sldMaster>`,
    "ppt/slideMasters/_rels/slideMaster1.xml.rels": rels(relationship("r1", "theme", "../theme/theme1.xml")),
    "ppt/slideLayouts/slideLayout1.xml": `<p:sldLayout><p:cSld><p:spTree>${parts.layout ?? ""}</p:spTree></p:cSld></p:sldLayout>`,
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels": rels(
      relationship("r1", "slideMaster", "../slideMasters/slideMaster1.xml"),
    ),
    "ppt/slides/slide1.xml": `<p:sld><p:cSld>${parts.background ?? ""}<p:spTree>${parts.slide}</p:spTree></p:cSld></p:sld>`,
    "ppt/slides/_rels/slide1.xml.rels": rels(
      relationship("layout", "slideLayout", "../slideLayouts/slideLayout1.xml"),
      parts.rels ?? "",
    ),
    ...parts.files,
  };
  const zipped = zipSync(
    Object.fromEntries(Object.entries(files).map(([name, data]) => [name, typeof data === "string" ? strToU8(data) : data])),
  );
  const { warnings } = await convertWith(
    zipped,
    {
      ...renderers,
      createFontBook: createFakeFontBook,
      createPdf: () => ({
        ...recording.pdf,
        addPixels: (rgba, width, height) => {
          pixels.push(Uint8ClampedArray.from(rgba));
          return { width, height };
        },
      }),
    },
    host,
  );
  return { ops: recording.pages[0]!.ops, texts, pixels, warnings };
}
