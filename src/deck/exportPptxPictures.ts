import { strToU8 } from "fflate";
import type { DeckLayer, SlideInk } from "../contracts";
import { EMU_PER_PT, type SlideBoxEmu } from "./exportPptxInk";
import {
  buildPptxSlideItems,
  createMediaAllocator,
  filterInkByPageOrder,
  loadPptxImageAssets,
  serializeSlideUnits,
} from "./exportPptxObjects";
import {
  A_NS_TRANSITIONAL,
  CT_NS,
  CUSTOM_PROPS_CONTENT_TYPE,
  CUSTOM_PROPS_REL_TYPE,
  EMPTY_SP_TREE_HEAD,
  PptxExportError,
  WHITE_BG_XML,
  XML_DECLARATION,
  buildCustomPropsXml,
  ooxmlRelType,
  pmlContentType,
  pmlNsAttrs,
  relsXml,
  xfrmXml,
  yieldToUi,
  zipPptxEntries,
} from "./exportPptxPackage";

export const MAX_EXPORT_CANVAS_PIXELS = 16_777_216;
export const TARGET_PICTURE_WIDTH_PX = 1920;
const JPEG_QUALITY = 0.9;
const PML_NS_ATTRS = pmlNsAttrs();
const CORE_PROPS_REL =
  "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties";

export interface RenderedPdfPageImage {
  pageNumber: number;
  widthPt: number;
  heightPt: number;
  imageBytes: Uint8Array;
  mimeType: "image/jpeg" | "image/png";
}

export interface PdfPageLike {
  getViewport(params: { scale: number }): { width: number; height: number };
  render(params: {
    canvasContext: CanvasRenderingContext2D;
    viewport: { width: number; height: number };
  }): { promise: Promise<void> };
  cleanup(): void;
}

export interface PdfDocumentLike {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfPageLike>;
  destroy(): Promise<void>;
}

export interface PdfJsModuleLike {
  getDocument(params: { data: Uint8Array }): { promise: Promise<PdfDocumentLike> };
}

export type PdfPageRenderer = (
  pdfBytes: Uint8Array,
  onPage: (page: RenderedPdfPageImage, totalPages: number) => Promise<void> | void,
) => Promise<number>;

export interface ExportPptxPicturesOptions {
  pageOrder?: readonly number[];
  layers?: readonly DeckLayer[];
  readImageBytes?: (file: string) => Promise<Uint8Array | null>;
  onWarning?: (message: string) => void;
  loadPdfJs?: () => Promise<PdfJsModuleLike>;
  renderPages?: PdfPageRenderer;
  targetWidthPx?: number;
  onProgress?: (current: number, total: number) => void;
  now?: Date;
}

export interface ExportPptxPicturesResult {
  bytes: Uint8Array;
  slideCount: number;
  strokeCount: number;
}

export function computeRenderScaleAndSize(
  widthPt: number,
  heightPt: number,
  targetWidthPx = TARGET_PICTURE_WIDTH_PX,
): { scale: number; widthPx: number; heightPx: number } {
  const safeW = Math.max(1, widthPt);
  const safeH = Math.max(1, heightPt);
  let scale = targetWidthPx / safeW;
  let widthPx = Math.max(1, Math.round(safeW * scale));
  let heightPx = Math.max(1, Math.round(safeH * scale));
  if (widthPx * heightPx > MAX_EXPORT_CANVAS_PIXELS) {
    scale *= Math.sqrt(MAX_EXPORT_CANVAS_PIXELS / (widthPx * heightPx));
    widthPx = Math.max(1, Math.floor(safeW * scale));
    heightPx = Math.max(1, Math.floor(safeH * scale));
    while (widthPx * heightPx > MAX_EXPORT_CANVAS_PIXELS && widthPx > 1 && heightPx > 1) {
      widthPx = Math.max(1, widthPx - 1);
      heightPx = Math.max(1, heightPx - 1);
    }
    scale = Math.min(widthPx / safeW, heightPx / safeH);
  }
  return { scale, widthPx, heightPx };
}

export function computeFittedSlideBox(
  pageWidthPt: number,
  pageHeightPt: number,
  slideCx: number,
  slideCy: number,
): SlideBoxEmu {
  const safeW = Math.max(1, pageWidthPt);
  const safeH = Math.max(1, pageHeightPt);
  const fitScale = Math.min(slideCx / safeW, slideCy / safeH);
  const cx = Math.max(1, Math.round(safeW * fitScale));
  const cy = Math.max(1, Math.round(safeH * fitScale));
  return { x: Math.round((slideCx - cx) / 2), y: Math.round((slideCy - cy) / 2), cx, cy };
}

async function canvasToJpegBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  if (typeof canvas.toBlob === "function") {
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY),
    );
    if (blob) return new Uint8Array(await blob.arrayBuffer());
  }
  const dataUrl = canvas.toDataURL("image/jpeg", JPEG_QUALITY);
  const comma = dataUrl.indexOf(",");
  if (comma < 0) throw new PptxExportError("corrupt", "Could not encode rendered slide image.");
  const binary = atob(dataUrl.slice(comma + 1));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export function createBrowserPdfPageRenderer(
  loadPdfJsFn: () => Promise<PdfJsModuleLike>,
  targetWidthPx = TARGET_PICTURE_WIDTH_PX,
): PdfPageRenderer {
  return async (pdfBytes, onPage) => {
    if (typeof document === "undefined") {
      throw new PptxExportError("unsupported", "Canvas rendering is unavailable in this environment.");
    }
    const pdfjs = await loadPdfJsFn();
    const pdfDoc = await pdfjs.getDocument({ data: new Uint8Array(pdfBytes) }).promise;
    try {
      const total = pdfDoc.numPages;
      for (let pageNumber = 1; pageNumber <= total; pageNumber++) {
        const page = await pdfDoc.getPage(pageNumber);
        const canvas = document.createElement("canvas");
        try {
          const base = page.getViewport({ scale: 1 });
          const { scale } = computeRenderScaleAndSize(base.width, base.height, targetWidthPx);
          let viewport = page.getViewport({ scale });
          let canvasW = Math.max(1, Math.floor(viewport.width));
          let canvasH = Math.max(1, Math.floor(viewport.height));
          if (canvasW * canvasH > MAX_EXPORT_CANVAS_PIXELS) {
            const shrink = Math.sqrt(MAX_EXPORT_CANVAS_PIXELS / (canvasW * canvasH)) * 0.99;
            viewport = page.getViewport({ scale: scale * shrink });
            canvasW = Math.max(1, Math.floor(viewport.width));
            canvasH = Math.max(1, Math.floor(viewport.height));
          }
          canvas.width = canvasW;
          canvas.height = canvasH;
          const ctx = canvas.getContext("2d", { alpha: false });
          if (!ctx) {
            throw new PptxExportError("unsupported", "Could not create a 2D canvas context.");
          }
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, canvasW, canvasH);
          await page.render({ canvasContext: ctx, viewport }).promise;
          await onPage(
            {
              pageNumber,
              widthPt: base.width,
              heightPt: base.height,
              imageBytes: await canvasToJpegBytes(canvas),
              mimeType: "image/jpeg",
            },
            total,
          );
        } finally {
          canvas.width = 0;
          canvas.height = 0;
          page.cleanup();
        }
        await yieldToUi();
      }
      return total;
    } finally {
      await pdfDoc.destroy();
    }
  };
}

function buildThemeXml(): string {
  const colors = [
    ["dk1", "000000"], ["lt1", "FFFFFF"], ["dk2", "1F2937"], ["lt2", "F3F4F6"],
    ["accent1", "1D4ED8"], ["accent2", "DC2626"], ["accent3", "15803D"], ["accent4", "7C3AED"],
    ["accent5", "0F766E"], ["accent6", "EA580C"], ["hlink", "1D4ED8"], ["folHlink", "7C3AED"],
  ]
    .map(([k, v]) => `<a:${k}><a:srgbClr val="${v}"/></a:${k}>`)
    .join("");
  const phFill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const fills3 = phFill.repeat(3);
  const lines3 = [9525, 19050, 28575].map((w) => `<a:ln w="${w}">${phFill}</a:ln>`).join("");
  const effects3 = "<a:effectStyle><a:effectLst/></a:effectStyle>".repeat(3);
  const font = '<a:latin typeface="Helvetica"/><a:ea typeface=""/><a:cs typeface=""/>';
  return (
    `${XML_DECLARATION}\n<a:theme xmlns:a="${A_NS_TRANSITIONAL}" name="SlideInk"><a:themeElements>` +
    `<a:clrScheme name="SlideInk">${colors}</a:clrScheme>` +
    `<a:fontScheme name="SlideInk"><a:majorFont>${font}</a:majorFont>` +
    `<a:minorFont>${font}</a:minorFont></a:fontScheme>` +
    `<a:fmtScheme name="SlideInk"><a:fillStyleLst>${fills3}</a:fillStyleLst>` +
    `<a:lnStyleLst>${lines3}</a:lnStyleLst><a:effectStyleLst>${effects3}</a:effectStyleLst>` +
    `<a:bgFillStyleLst>${fills3}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`
  );
}

const STATIC_PACKAGE_FILES: ReadonlyArray<readonly [string, string]> = [
  [
    "_rels/.rels",
    relsXml([
      ["rId1", ooxmlRelType("officeDocument"), "ppt/presentation.xml"],
      ["rId2", CORE_PROPS_REL, "docProps/core.xml"],
      ["rId3", ooxmlRelType("extended-properties"), "docProps/app.xml"],
      ["rId4", CUSTOM_PROPS_REL_TYPE, "docProps/custom.xml"],
    ]),
  ],
  ["docProps/custom.xml", buildCustomPropsXml()],
  ["ppt/presProps.xml", `${XML_DECLARATION}\n<p:presentationPr ${PML_NS_ATTRS}/>`],
  [
    "ppt/viewProps.xml",
    `${XML_DECLARATION}\n<p:viewPr ${PML_NS_ATTRS}><p:normalViewPr>` +
      `<p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr><p:slideViewPr>` +
      `<p:cSldViewPr><p:cViewPr><p:scale><a:sx n="100" d="100"/><a:sy n="100" d="100"/></p:scale>` +
      `<p:origin x="0" y="0"/></p:cViewPr></p:cSldViewPr></p:slideViewPr></p:viewPr>`,
  ],
  [
    "ppt/tableStyles.xml",
    `${XML_DECLARATION}\n<a:tblStyleLst xmlns:a="${A_NS_TRANSITIONAL}" ` +
      `def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`,
  ],
  [
    "ppt/slideMasters/slideMaster1.xml",
    `${XML_DECLARATION}\n<p:sldMaster ${PML_NS_ATTRS}><p:cSld>${WHITE_BG_XML}` +
      `<p:spTree>${EMPTY_SP_TREE_HEAD}</p:spTree></p:cSld>` +
      `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" ` +
      `accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" ` +
      `hlink="hlink" folHlink="folHlink"/>` +
      `<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`,
  ],
  [
    "ppt/slideMasters/_rels/slideMaster1.xml.rels",
    relsXml([
      ["rId1", ooxmlRelType("slideLayout"), "../slideLayouts/slideLayout1.xml"],
      ["rId2", ooxmlRelType("theme"), "../theme/theme1.xml"],
    ]),
  ],
  [
    "ppt/slideLayouts/slideLayout1.xml",
    `${XML_DECLARATION}\n<p:sldLayout ${PML_NS_ATTRS} type="blank"><p:cSld name="Blank">` +
      `<p:spTree>${EMPTY_SP_TREE_HEAD}</p:spTree></p:cSld></p:sldLayout>`,
  ],
  [
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
    relsXml([["rId1", ooxmlRelType("slideMaster"), "../slideMasters/slideMaster1.xml"]]),
  ],
  ["ppt/theme/theme1.xml", buildThemeXml()],
];

function buildContentTypesXml(
  slideCount: number,
  usedExtensions: ReadonlySet<"jpg" | "png">,
): string {
  const defaults = [
    ["rels", "application/vnd.openxmlformats-package.relationships+xml"],
    ["xml", "application/xml"],
    ...(usedExtensions.has("jpg") ? [["jpg", "image/jpeg"]] : []),
    ...(usedExtensions.has("png") ? [["png", "image/png"]] : []),
  ]
    .map(([ext, type]) => `<Default Extension="${ext}" ContentType="${type}"/>`)
    .join("");

  const overrides = [
    ...(
      [
        ["presentation.xml", "presentation.main"],
        ["presProps.xml", "presProps"],
        ["viewProps.xml", "viewProps"],
        ["tableStyles.xml", "tableStyles"],
        ["slideMasters/slideMaster1.xml", "slideMaster"],
        ["slideLayouts/slideLayout1.xml", "slideLayout"],
      ] as const
    ).map(([p, k]) => [`/ppt/${p}`, pmlContentType(k)]),
    ["/ppt/theme/theme1.xml", "application/vnd.openxmlformats-officedocument.theme+xml"],
    ["/docProps/core.xml", "application/vnd.openxmlformats-package.core-properties+xml"],
    ["/docProps/app.xml", "application/vnd.openxmlformats-officedocument.extended-properties+xml"],
    ["/docProps/custom.xml", CUSTOM_PROPS_CONTENT_TYPE],
    ...Array.from({ length: slideCount }, (_, i) => [
      `/ppt/slides/slide${i + 1}.xml`,
      pmlContentType("slide"),
    ]),
  ]
    .map(([part, type]) => `<Override PartName="${part}" ContentType="${type}"/>`)
    .join("");

  return `${XML_DECLARATION}\n<Types xmlns="${CT_NS}">${defaults}${overrides}</Types>`;
}

function buildCorePropsXml(now: Date): string {
  const iso = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  return (
    `${XML_DECLARATION}\n<cp:coreProperties ` +
    `xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
    `xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ` +
    `xmlns:dcmitype="http://purl.org/dc/dcmitype/" ` +
    `xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
    `<dc:creator>Slide Ink</dc:creator><cp:lastModifiedBy>Slide Ink</cp:lastModifiedBy>` +
    `<dcterms:created xsi:type="dcterms:W3CDTF">${iso}</dcterms:created>` +
    `<dcterms:modified xsi:type="dcterms:W3CDTF">${iso}</dcterms:modified></cp:coreProperties>`
  );
}

function buildAppPropsXml(slideCount: number): string {
  return (
    `${XML_DECLARATION}\n<Properties ` +
    `xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" ` +
    `xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">` +
    `<Application>Slide Ink</Application><Slides>${slideCount}</Slides><HiddenSlides>0</HiddenSlides>` +
    `<ScaleCrop>false</ScaleCrop><LinksUpToDate>false</LinksUpToDate>` +
    `<SharedDoc>false</SharedDoc><HyperlinksChanged>false</HyperlinksChanged></Properties>`
  );
}

function buildPresentationXml(slideCount: number, slideCx: number, slideCy: number): string {
  const sldIds = Array.from(
    { length: slideCount },
    (_, i) => `<p:sldId id="${256 + i}" r:id="rId${5 + i}"/>`,
  ).join("");
  return (
    `${XML_DECLARATION}\n<p:presentation ${PML_NS_ATTRS}>` +
    `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
    `<p:sldIdLst>${sldIds}</p:sldIdLst><p:sldSz cx="${slideCx}" cy="${slideCy}"/>` +
    `<p:notesSz cx="6858000" cy="9144000"/><p:defaultTextStyle/></p:presentation>`
  );
}

function buildPresentationRelsXml(slideCount: number): string {
  const items: [string, string, string][] = [
    ["rId1", ooxmlRelType("slideMaster"), "slideMasters/slideMaster1.xml"],
    ["rId2", ooxmlRelType("presProps"), "presProps.xml"],
    ["rId3", ooxmlRelType("viewProps"), "viewProps.xml"],
    ["rId4", ooxmlRelType("tableStyles"), "tableStyles.xml"],
    ...Array.from(
      { length: slideCount },
      (_, i): [string, string, string] => [
        `rId${5 + i}`,
        ooxmlRelType("slide"),
        `slides/slide${i + 1}.xml`,
      ],
    ),
  ];
  return relsXml(items);
}

function buildPictureSlideXml(slideNumber: number, box: SlideBoxEmu, inkShapesXml: string): string {
  return (
    `${XML_DECLARATION}\n<p:sld ${PML_NS_ATTRS}><p:cSld><p:spTree>${EMPTY_SP_TREE_HEAD}` +
    `<p:pic><p:nvPicPr><p:cNvPr id="2" name="Slide ${slideNumber}"/>` +
    `<p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>` +
    `<p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
    `<p:spPr>${xfrmXml(box.x, box.y, box.cx, box.cy)}` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>` +
    `${inkShapesXml}</p:spTree></p:cSld></p:sld>`
  );
}

export async function exportPdfPicturesToPptx(
  pdfBytes: Uint8Array | ArrayBuffer,
  inkBySlide: ReadonlyMap<number, SlideInk>,
  options: ExportPptxPicturesOptions = {},
): Promise<ExportPptxPicturesResult> {
  const bytes = pdfBytes instanceof Uint8Array ? pdfBytes : new Uint8Array(pdfBytes);
  const renderer =
    options.renderPages ??
    (options.loadPdfJs ? createBrowserPdfPageRenderer(options.loadPdfJs, options.targetWidthPx) : null);
  if (!renderer) {
    throw new PptxExportError("unsupported", "No PDF renderer was supplied for picture export.");
  }

  const entries: Record<string, Uint8Array> = {};
  const usedExtensions = new Set<"jpg" | "png">();
  let slideCx = 9144000;
  let slideCy = 5143500;
  let slideCount = 0;
  let totalStrokes = 0;

  const assets = await loadPptxImageAssets(
    filterInkByPageOrder(inkBySlide, options.pageOrder),
    options.layers,
    options.readImageBytes,
    options.onWarning,
  );
  const allocateObjectMedia = createMediaAllocator(entries, assets, usedExtensions, "object");

  await renderer(bytes, (rendered, totalPages) => {
    const slideNumber = rendered.pageNumber;
    if (slideCount === 0) {
      slideCx = Math.max(EMU_PER_PT, Math.round(rendered.widthPt * EMU_PER_PT));
      slideCy = Math.max(EMU_PER_PT, Math.round(rendered.heightPt * EMU_PER_PT));
    }
    slideCount++;

    const ext = rendered.mimeType === "image/png" ? "png" : "jpg";
    usedExtensions.add(ext);
    const mediaFileName = `slide${slideNumber}.${ext}`;
    entries[`ppt/media/${mediaFileName}`] = rendered.imageBytes;

    const box = computeFittedSlideBox(rendered.widthPt, rendered.heightPt, slideCx, slideCy);
    const pageKey = options.pageOrder !== undefined ? options.pageOrder[slideNumber - 1] : slideNumber;
    const slideInk = pageKey !== undefined ? inkBySlide.get(pageKey) : undefined;
    const units = slideInk ? buildPptxSlideItems(slideInk, box, options.layers, assets) : [];
    let nextId = 3;
    let nextRel = 3;
    const pictureRels: Array<[string, string, string]> = [];

    const { shapes, strokeCount } = serializeSlideUnits(
      units,
      () => nextId++,
      (file) => {
        const media = allocateObjectMedia(file);
        if (!media) return null;
        const relId = `rId${nextRel++}`;
        pictureRels.push([
          relId,
          ooxmlRelType("image"),
          `../media/${media.path.slice("ppt/media/".length)}`,
        ]);
        return relId;
      },
    );
    totalStrokes += strokeCount;

    entries[`ppt/slides/slide${slideNumber}.xml`] = strToU8(
      buildPictureSlideXml(slideNumber, box, shapes.map((s) => s.xml).join("")),
    );
    entries[`ppt/slides/_rels/slide${slideNumber}.xml.rels`] = strToU8(
      relsXml([
        ["rId1", ooxmlRelType("slideLayout"), "../slideLayouts/slideLayout1.xml"],
        ["rId2", ooxmlRelType("image"), `../media/${mediaFileName}`],
        ...pictureRels,
      ]),
    );
    options.onProgress?.(slideCount, totalPages);
  });

  if (slideCount === 0) {
    throw new PptxExportError("corrupt", "The PDF has no pages to export.");
  }

  for (const [entryPath, xml] of STATIC_PACKAGE_FILES) entries[entryPath] = strToU8(xml);
  entries["[Content_Types].xml"] = strToU8(buildContentTypesXml(slideCount, usedExtensions));
  entries["docProps/core.xml"] = strToU8(buildCorePropsXml(options.now ?? new Date()));
  entries["docProps/app.xml"] = strToU8(buildAppPropsXml(slideCount));
  entries["ppt/presentation.xml"] = strToU8(buildPresentationXml(slideCount, slideCx, slideCy));
  entries["ppt/_rels/presentation.xml.rels"] = strToU8(buildPresentationRelsXml(slideCount));

  return { bytes: zipPptxEntries(entries), slideCount, strokeCount: totalStrokes };
}
