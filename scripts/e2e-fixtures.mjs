import assert from "node:assert/strict";
import { execFile as nodeExecFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { inflateSync } from "node:zlib";
import { build } from "esbuild";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { PDFDocument, PDFName, StandardFonts, degrees, rgb } from "pdf-lib";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";

export const execFile = promisify(nodeExecFile);
export const SOFFICE = "/Applications/LibreOffice.app/Contents/MacOS/soffice";
export const OBJECT_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGN4JrIAK2IYWhIAHqBmgYy44o8AAAAASUVORK5CYII=";
export const OBJECT_PNG_BYTES = Buffer.from(OBJECT_PNG_BASE64, "base64");

const XML_HDR = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const NS_P =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const REL_BASE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const CT_BASE = "application/vnd.openxmlformats-officedocument.presentationml";

const XML_ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
const escapeXml = (s) => String(s).replace(/[&<>"']/g, (c) => XML_ESC[c]);

const relsXml = (rels) =>
  `${XML_HDR}<Relationships xmlns="${NS_REL}">` +
  rels.map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL_BASE}/${type}" Target="${target}"/>`).join("") +
  "</Relationships>";

const RECT_GEOM = '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>';
const xfrm = (x, y, cx, cy) => `<a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>`;
const txBody = (inner, anchor = "") => `<a:bodyPr${anchor}/><a:lstStyle/>${inner}`;

const spXml = (id, name, spPr, body, { txBox = false, ph = "" } = {}) =>
  `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/>` +
  `<p:cNvSpPr${txBox ? ' txBox="1"' : ""}/><p:nvPr>${ph}</p:nvPr></p:nvSpPr>` +
  `<p:spPr>${spPr}</p:spPr><p:txBody>${body}</p:txBody></p:sp>`;

export function buildStoredZip(entries) {
  return Buffer.from(
    zipSync(
      Object.fromEntries(
        entries.map(({ name, data }) => [name, [Buffer.isBuffer(data) ? new Uint8Array(data) : strToU8(data), { level: 0 }]]),
      ),
    ),
  );
}

export function buildMinimalOdp(title) {
  const manifestXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">' +
    '<manifest:file-entry manifest:full-path="/" manifest:version="1.2" ' +
    'manifest:media-type="application/vnd.oasis.opendocument.presentation"/>' +
    '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>' +
    "</manifest:manifest>";
  const contentXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
    'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ' +
    'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" ' +
    'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" office:version="1.2">' +
    '<office:body><office:presentation><draw:page draw:name="slide1">' +
    '<draw:frame svg:x="2cm" svg:y="2cm" svg:width="20cm" svg:height="5cm">' +
    `<draw:text-box><text:p>${escapeXml(title)}</text:p></draw:text-box></draw:frame>` +
    "</draw:page></office:presentation></office:body></office:document-content>";
  return buildStoredZip([
    { name: "mimetype", data: "application/vnd.oasis.opendocument.presentation" },
    { name: "META-INF/manifest.xml", data: manifestXml },
    { name: "content.xml", data: contentXml },
  ]);
}

export function buildPptx(slidesInput, options = {}) {
  const { themeName = "SlideInk", fullTheme = false, withSections = false, stored = false } = options;
  const slides = slidesInput.map((item, i) => {
    const s = typeof item === "string" ? { title: item } : item;
    const notesParagraphs = s.notesParagraphs ?? (s.notes ? [s.notes] : null);
    return {
      fileName: `slide${i + 1}.xml`,
      rId: `rId${i + 2}`,
      sldId: 256 + i,
      hidden: false,
      title: "",
      subtitle: null,
      bannerHex: null,
      bannerY: 280000,
      bannerH: 960000,
      bodyY: 1500000,
      includeNotesExtras: false,
      ...s,
      notesFile: s.notesFile ?? (notesParagraphs ? `notesSlide${i + 1}.xml` : null),
      notesParagraphs,
    };
  });

  const overrides = [
    ["/ppt/presentation.xml", `${CT_BASE}.presentation.main+xml`],
    ["/ppt/slideLayouts/slideLayout1.xml", `${CT_BASE}.slideLayout+xml`],
    ["/ppt/slideMasters/slideMaster1.xml", `${CT_BASE}.slideMaster+xml`],
    ["/ppt/theme/theme1.xml", "application/vnd.openxmlformats-officedocument.theme+xml"],
    ...slides.flatMap((s) => [
      [`/ppt/slides/${s.fileName}`, `${CT_BASE}.slide+xml`],
      ...(s.notesFile ? [[`/ppt/notesSlides/${s.notesFile}`, `${CT_BASE}.notesSlide+xml`]] : []),
    ]),
  ]
    .map(([part, ct]) => `<Override PartName="${part}" ContentType="${ct}"/>`)
    .join("");

  const sec = (name, id, list) =>
    `<p14:section name="${name}" id="{00000001-0000-0000-0000-00000000000${id}}"><p14:sldIdLst>` +
    list.map((s) => `<p14:sldId id="${s.sldId}"/>`).join("") +
    "</p14:sldIdLst></p14:section>";
  const splitIdx = Math.max(1, slides.length - 1);
  const sectionXml = withSections
    ? '<p:extLst><p:ext uri="{521415D9-36F7-43E2-AB2F-B90AF26B5E84}">' +
      '<p14:sectionLst xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main">' +
      sec("Part One", 1, slides.slice(0, splitIdx)) +
      sec("Part Two", 2, slides.slice(splitIdx)) +
      "</p14:sectionLst></p:ext></p:extLst>"
    : "";

  const grpHdr =
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>' +
    '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';

  const clrs =
    "dk1:000000 lt1:FFFFFF dk2:222222 lt2:EEEEEE accent1:1F5FCC accent2:D92626 " +
    "accent3:0F766E accent4:7C3AED accent5:EA580C accent6:FACC15 hlink:0000FF folHlink:800080";
  const themeXml = fullTheme
    ? `${XML_HDR}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="${themeName}">` +
      `<a:themeElements><a:clrScheme name="${themeName}">` +
      clrs
        .split(" ")
        .map((p) => {
          const [k, v] = p.split(":");
          return `<a:${k}><a:srgbClr val="${v}"/></a:${k}>`;
        })
        .join("") +
      `</a:clrScheme><a:fontScheme name="${themeName}">` +
      '<a:majorFont><a:latin typeface="Helvetica"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>' +
      '<a:minorFont><a:latin typeface="Helvetica"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>' +
      `</a:fontScheme><a:fmtScheme name="${themeName}">` +
      '<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>' +
      '<a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>' +
      '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
      '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>' +
      "</a:fmtScheme></a:themeElements></a:theme>"
    : `${XML_HDR}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="${themeName}"/>`;

  const files = {
    "[Content_Types].xml":
      `${XML_HDR}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      `<Default Extension="xml" ContentType="application/xml"/>${overrides}</Types>`,
    "_rels/.rels": relsXml([["rId1", "officeDocument", "ppt/presentation.xml"]]),
    "ppt/presentation.xml":
      `${XML_HDR}<p:presentation ${NS_P}>` +
      '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
      `<p:sldIdLst>${slides.map((s) => `<p:sldId id="${s.sldId}" r:id="${s.rId}"/>`).join("")}</p:sldIdLst>` +
      `<p:sldSz cx="9144000" cy="5143500"/><p:notesSz cx="6858000" cy="9144000"/>${sectionXml}</p:presentation>`,
    "ppt/_rels/presentation.xml.rels": relsXml([
      ["rId1", "slideMaster", "slideMasters/slideMaster1.xml"],
      ...slides.map((s) => [s.rId, "slide", `slides/${s.fileName}`]),
    ]),
    "ppt/slideMasters/slideMaster1.xml":
      `${XML_HDR}<p:sldMaster ${NS_P}><p:cSld>` +
      (fullTheme
        ? '<p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>'
        : "") +
      `<p:spTree>${grpHdr}</p:spTree></p:cSld>` +
      '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" ' +
      'accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
      '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>',
    "ppt/slideMasters/_rels/slideMaster1.xml.rels": relsXml([
      ["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"],
      ["rId2", "theme", "../theme/theme1.xml"],
    ]),
    "ppt/slideLayouts/slideLayout1.xml":
      `${XML_HDR}<p:sldLayout ${NS_P} type="blank"><p:cSld name="Blank"><p:spTree>${grpHdr}</p:spTree></p:cSld></p:sldLayout>`,
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels": relsXml([
      ["rId1", "slideMaster", "../slideMasters/slideMaster1.xml"],
    ]),
    "ppt/theme/theme1.xml": themeXml,
  };

  for (const s of slides) {
    const shapes = [];
    if (s.bannerHex) {
      shapes.push(
        spXml(
          2,
          "Banner",
          `${xfrm(360000, s.bannerY, 8424000, s.bannerH)}${RECT_GEOM}` +
            `<a:solidFill><a:srgbClr val="${s.bannerHex}"/></a:solidFill><a:ln><a:noFill/></a:ln>`,
          txBody(
            '<a:p><a:r><a:rPr lang="en-US" sz="2800" b="1"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr>' +
              `<a:t>${escapeXml(s.title)}</a:t></a:r></a:p>`,
            ' anchor="ctr"',
          ),
        ),
      );
    } else if (s.title) {
      shapes.push(
        spXml(
          2,
          "Title",
          `${xfrm(457200, 457200, 8229600, 914400)}${RECT_GEOM}<a:noFill/>`,
          txBody(`<a:p><a:r><a:t>${escapeXml(s.title)}</a:t></a:r></a:p>`),
        ),
      );
    }
    if (s.subtitle) {
      shapes.push(
        spXml(
          3,
          "Body",
          `${xfrm(480000, s.bodyY, 8100000, 700000)}${RECT_GEOM}<a:noFill/>`,
          txBody(
            '<a:p><a:r><a:rPr lang="en-US" sz="2000"><a:solidFill><a:srgbClr val="222222"/></a:solidFill></a:rPr>' +
              `<a:t>${escapeXml(s.subtitle)}</a:t></a:r></a:p>`,
          ),
          { txBox: true },
        ),
      );
    }
    files[`ppt/slides/${s.fileName}`] =
      `${XML_HDR}<p:sld ${NS_P}${s.hidden ? ' show="0"' : ""}><p:cSld><p:spTree>${grpHdr}${shapes.join("")}</p:spTree></p:cSld></p:sld>`;

    const slideRels = [["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"]];
    if (s.notesFile && s.notesParagraphs) {
      slideRels.push(["rId2", "notesSlide", `../notesSlides/${s.notesFile}`]);
      const bodyXml = s.notesParagraphs
        .map((p) => `<a:p>${p.split("\n").map((l) => `<a:r><a:t>${escapeXml(l)}</a:t></a:r>`).join("<a:br/>")}</a:p>`)
        .join("");
      const extras = s.includeNotesExtras
        ? [
            spXml(3, "SlideNum", "", txBody('<a:p><a:fld id="{1}" type="slidenum"><a:t>SLIDE_NUM_99</a:t></a:fld></a:p>'), { ph: '<p:ph type="sldNum" idx="5"/>' }),
            spXml(4, "Header", "", txBody("<a:p><a:r><a:t>HEADER_TEXT_EXCLUDE</a:t></a:r></a:p>"), { ph: '<p:ph type="hdr" idx="4"/>' }),
            spXml(5, "Footer", "", txBody("<a:p><a:r><a:t>FOOTER_TEXT_EXCLUDE</a:t></a:r></a:p>"), { ph: '<p:ph type="ftr" idx="3"/>' }),
          ].join("")
        : "";
      files[`ppt/notesSlides/${s.notesFile}`] =
        `${XML_HDR}<p:notes ${NS_P}><p:cSld><p:spTree>${grpHdr}` +
        spXml(2, "Notes", "", txBody(bodyXml), { ph: '<p:ph type="body" idx="1"/>' }) +
        `${extras}</p:spTree></p:cSld></p:notes>`;
    }
    files[`ppt/slides/_rels/${s.fileName}.rels`] = relsXml(slideRels);
  }

  return stored
    ? buildStoredZip(Object.entries(files).map(([name, data]) => ({ name, data })))
    : zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])));
}

export function addStyledPdfPage(doc, width, height, style = "blank") {
  const page = doc.addPage([width, height]);
  page.drawRectangle({ x: 0, y: 0, width, height, color: rgb(1, 1, 1) });
  if (style === "lined") {
    const x0 = Math.min(36, width * 0.1);
    for (let y = 45; y <= Math.min(495, height - 15); y += 30) {
      page.drawLine({ start: { x: x0, y }, end: { x: Math.max(x0, width - x0), y }, thickness: 0.75, color: rgb(0.84, 0.86, 0.9) });
    }
  } else if (style === "grid") {
    const color = rgb(0.86, 0.88, 0.91);
    for (let x = 30; x < width; x += 30) page.drawLine({ start: { x, y: 0 }, end: { x, y: height }, thickness: 0.65, color });
    for (let y = 30; y < height; y += 30) page.drawLine({ start: { x: 0, y }, end: { x: width, y }, thickness: 0.65, color });
  }
  return page;
}

export async function buildLabeledPdf(
  titles,
  { width = 720, height = 450, rotatePage2 = false, subtitleFn = null } = {},
) {
  const doc = await PDFDocument.create();
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const body = subtitleFn ? await doc.embedFont(StandardFonts.Helvetica) : null;
  for (let i = 0; i < titles.length; i++) {
    const page = doc.addPage([width, height]);
    if (rotatePage2 && i === 1) {
      page.setCropBox(20, 15, width - 40, height - 30);
      page.setRotation(degrees(90));
    }
    page.drawRectangle({ x: 36, y: height - 96, width: width - 72, height: 60, color: rgb(0.12, 0.35, 0.78) });
    page.drawText(titles[i], { x: 56, y: height - 75, size: 22, font: bold, color: rgb(1, 1, 1) });
    if (subtitleFn) {
      page.drawText(subtitleFn(i, titles.length), {
        x: 56,
        y: height - 165,
        size: 15,
        font: body,
        color: rgb(0.2, 0.22, 0.28),
      });
    }
  }
  return new Uint8Array(await doc.save());
}

export async function countImageXObjects(bytes) {
  const doc = await PDFDocument.load(bytes);
  const streams = [];
  for (const [ref, object] of doc.context.enumerateIndirectObjects()) {
    const dict = object?.dict ?? object;
    if (dict?.lookup?.(PDFName.of("Subtype")) === PDFName.of("Image")) streams.push([ref, dict]);
  }
  const softMasks = new Set(
    streams.map(([, dict]) => dict.lookup(PDFName.of("SMask"))?.toString()).filter(Boolean),
  );
  return streams.filter(([ref, dict]) => {
    if (softMasks.has(ref.toString())) return false;
    return !(dict.lookup(PDFName.of("Decode")) && dict.lookup(PDFName.of("ColorSpace")) === PDFName.of("DeviceGray"));
  }).length;
}

export async function extractPdfPageTexts(bytes) {
  const task = pdfjsLib.getDocument({ data: new Uint8Array(bytes) });
  const doc = await task.promise;
  try {
    const out = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      out.push(tc.items.filter((it) => "str" in it).map((it) => it.str).join(" ").trim());
      page.cleanup();
    }
    return out;
  } finally {
    await task.destroy();
  }
}

export const makeSampleSlideObjects = (idPrefix, imageFile) => [
  { id: `${idPrefix}-image`, type: "image", file: imageFile, x: 60, y: 240, width: 120, height: 84, rotation: 20, opacity: 0.8 },
  { id: `${idPrefix}-jp`, type: "text", text: "こんにちは", font: "sans", size: 18, color: "#7c3aed", x: 300, y: 150, width: 200, height: 40 },
  {
    id: `${idPrefix}-text`,
    type: "text",
    text: "Object caption",
    font: "serif",
    size: 20,
    color: "#0891b2",
    bold: true,
    italic: true,
    underline: true,
    bullets: true,
    align: "center",
    background: "#cffafe",
    x: 300,
    y: 240,
    width: 260,
    height: 60,
  },
];

export function parsePpm(buf) {
  let offset = 0;
  const readToken = () => {
    while (offset < buf.length && [32, 10, 13, 9].includes(buf[offset])) offset++;
    if (buf[offset] === 35) {
      while (offset < buf.length && buf[offset] !== 10) offset++;
      return readToken();
    }
    const start = offset;
    while (offset < buf.length && buf[offset] > 32) offset++;
    return buf.subarray(start, offset).toString("ascii");
  };
  const magic = readToken();
  if (magic !== "P6") throw new Error(`Unexpected PPM magic: ${magic}`);
  const [width, height, maxVal] = [Number(readToken()), Number(readToken()), Number(readToken())];
  if (maxVal !== 255) throw new Error(`Unexpected PPM maxVal: ${maxVal}`);
  return { width, height, pixels: buf.subarray(offset + 1, offset + 1 + width * height * 3) };
}

export function decodePngToRgb(buf) {
  assert.equal(buf[0], 137);
  assert.equal(buf[1], 80);
  let [width, height, bitDepth, colorType] = [0, 0, 0, 0];
  const idats = [];
  for (let pos = 8; pos + 8 <= buf.length; ) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString("ascii");
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") [width, height, bitDepth, colorType] = [data.readUInt32BE(0), data.readUInt32BE(4), data[8], data[9]];
    else if (type === "IDAT") idats.push(data);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  assert.equal(bitDepth, 8, `Expected 8-bit PNG, got ${bitDepth}`);
  const channels = { 6: 4, 2: 3 }[colorType] ?? 0;
  assert.ok(channels === 3 || channels === 4, `Unsupported PNG colorType ${colorType}`);
  const raw = inflateSync(Buffer.concat(idats));
  const stride = width * channels;
  const recon = Buffer.alloc(height * stride);
  const rgbBuf = Buffer.alloc(width * height * 3);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
    if (pa <= pb && pa <= pc) return a;
    return pb <= pc ? b : c;
  };
  const predictors = [() => 0, (a) => a, (_a, b) => b, (a, b) => (a + b) >> 1, paeth];
  for (let y = 0; y < height; y++) {
    const predict = predictors[raw[y * (stride + 1)]] ?? predictors[0];
    const [srcOff, dstOff] = [y * (stride + 1) + 1, y * stride];
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? recon[dstOff + i - channels] : 0;
      const b = y > 0 ? recon[dstOff - stride + i] : 0;
      const c = y > 0 && i >= channels ? recon[dstOff - stride + i - channels] : 0;
      recon[dstOff + i] = (raw[srcOff + i] + predict(a, b, c)) & 255;
    }
    for (let x = 0; x < width; x++) {
      const [si, di] = [dstOff + x * channels, (y * width + x) * 3];
      const alpha = channels === 4 ? recon[si + 3] / 255 : 1;
      for (let ch = 0; ch < 3; ch++) {
        rgbBuf[di + ch] = channels === 4 ? Math.round(recon[si + ch] * alpha + 255 * (1 - alpha)) : recon[si + ch];
      }
    }
  }
  return { width, height, pixels: rgbBuf };
}

export async function runLibreOffice(inputPath, format, outDir, profileDir) {
  await mkdir(profileDir, { recursive: true });
  await mkdir(outDir, { recursive: true });
  await execFile(SOFFICE, [
    "--headless",
    "--nologo",
    "--nodefault",
    "--norestore",
    `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
    "--convert-to",
    format,
    "--outdir",
    outDir,
    inputPath,
  ]);
  return path.join(outDir, `${path.basename(inputPath, path.extname(inputPath))}.${format}`);
}

export async function bundleModule(entry, outfile, extra = {}) {
  await build({
    ...(typeof entry === "string" ? { entryPoints: [entry] } : { stdin: entry }),
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "es2022",
    ...extra,
  });
  if (extra.platform === "browser") return outfile;
  globalThis.window ??= globalThis;
  return import(pathToFileURL(outfile).href);
}

export async function expectPdfObjects(bytes, { exactImages, minImages, includes = [], excludes = [] }) {
  const imageCount = await countImageXObjects(new Uint8Array(bytes));
  if (exactImages !== undefined) assert.equal(imageCount, exactImages[0], exactImages[1]);
  if (minImages !== undefined) assert.ok(imageCount >= minImages[0], minImages[1]);
  const text = (await extractPdfPageTexts(bytes))[0];
  for (const [token, msg] of includes) assert.ok(text.includes(token), msg);
  for (const [token, msg] of excludes) assert.ok(!text.includes(token), msg);
}

export function expectPptxParts(
  bytes,
  { slidePath = "ppt/slides/slide1.xml", includes = [], excludes = [], hasMarker = false },
) {
  const entries = unzipSync(new Uint8Array(bytes));
  const slideXml = strFromU8(entries[slidePath]);
  for (const [token, msg] of includes) assert.ok(slideXml.includes(token), msg);
  for (const [token, msg] of excludes) assert.ok(!slideXml.includes(token), msg);
  if (hasMarker) {
    assert.ok(strFromU8(entries["docProps/custom.xml"]).includes("SlideInkExport"), hasMarker);
  }
  return { entries, slideXml };
}
