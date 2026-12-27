import { strToU8, zipSync } from "fflate";

export const NS =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
  'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" ' +
  'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
export const EMPTY_TREE = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';
export const FRAME = '<a:xfrm><a:off x="914400" y="914400"/><a:ext cx="3000000" cy="2000000"/></a:xfrm>';

export const GROUP_FRAME = FRAME.replace("</a:xfrm>", '<a:chOff x="0" y="0"/><a:chExt cx="100" cy="100"/></a:xfrm>');

const rels = (...items: [id: string, type: string, target: string, external?: boolean][]): string =>
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items
    .map(
      ([id, type, target, external]) =>
        `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"${external ? ' TargetMode="External"' : ""}/>`,
    )
    .join("")}</Relationships>`;

interface DeckParts {
  shapes?: string;
  size?: string;
  slideAttrs?: string;
  slideRels?: Parameters<typeof rels>;
  files?: Record<string, string | Uint8Array | null>;
}

export function deck({ shapes = "", size = 'cx="9144000" cy="5143500"', slideAttrs = "", slideRels = [], files }: DeckParts) {
  const parts: Record<string, string | Uint8Array | null> = {
    "_rels/.rels": rels(["rId1", "officeDocument", "ppt/presentation.xml"]),
    "ppt/presentation.xml": `<p:presentation ${NS}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz ${size}/></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": rels(["rId1", "slide", "slides/slide1.xml"]),
    "ppt/slides/slide1.xml": `<p:sld ${NS} ${slideAttrs}><p:cSld><p:spTree>${EMPTY_TREE}${shapes}${text("Still here")}</p:spTree></p:cSld></p:sld>`,
    "ppt/slides/_rels/slide1.xml.rels": rels(...slideRels),
    ...files,
  };
  const entries: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(parts)) {
    if (content !== null) entries[name] = typeof content === "string" ? strToU8(content) : content;
  }
  return zipSync(entries);
}

export function text(value: string, runAttrs = "", runInner = "", nonVisual = ""): string {
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="2" name="t">${nonVisual}</p:cNvPr><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${FRAME}</p:spPr>` +
    `<p:txBody><a:bodyPr/><a:p><a:r><a:rPr ${runAttrs}>${runInner}</a:rPr><a:t>${value}</a:t></a:r></a:p></p:txBody></p:sp>`
  );
}

export const shape = (geometry: string, line = ""): string =>
  `<p:sp><p:nvSpPr><p:cNvPr id="3" name="s"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${FRAME}${geometry}` +
  `<a:solidFill><a:srgbClr val="FF0000"/></a:solidFill><a:ln w="12700"><a:solidFill><a:srgbClr val="000000"/></a:solidFill>${line}</a:ln></p:spPr></p:sp>`;
