import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DOMParser as XmldomParser, XMLSerializer as XmldomSerializer, onErrorStopParsing } from "@xmldom/xmldom";
import { strFromU8 } from "fflate";
import { PDFDocument } from "pdf-lib";
import {
  OBJECT_PNG_BYTES,
  addStyledPdfPage,
  buildPptx,
  bundleModule,
  decodePngToRgb,
  execFile,
  expectPptxParts,
  parsePpm,
  runLibreOffice,
} from "./e2e-fixtures.mjs";

const readObjectImage = async (file) => (file === "object.png" ? new Uint8Array(OBJECT_PNG_BYTES) : null);

class StrictXmldomParser extends XmldomParser {
  constructor() {
    super({ onError: onErrorStopParsing });
  }
}

const mkStroke = (id, tool, color, width, points, extra = {}) => ({
  id,
  tool,
  color,
  width,
  pressure: false,
  points,
  ...extra,
});

const mkText = (id, text, x, y, width, height, extra = {}) => ({
  id,
  type: "text",
  text,
  font: "sans",
  size: 24,
  color: "#1c1c1e",
  bold: true,
  italic: false,
  underline: false,
  bullets: false,
  align: "left",
  x,
  y,
  width,
  height,
  ...extra,
});

const mkSlideInk = (slide, strokes, objects) => ({
  version: 1,
  slide,
  size: { width: 720, height: 405 },
  strokes,
  ...(objects ? { objects } : {}),
  deleted: [],
});

const pts = (n, fn) => Array.from({ length: n }, (_, i) => fn(i, i / (n - 1))).flat();
const seg = (x0, y0, x1, y1, dt = 40) => [x0, y0, 0.5, 0, x1, y1, 0.5, dt];

function buildMultiSlidePptx(slideCount, withHiddenAndReordered = false, withSections = false) {
  const slideDefs = withHiddenAndReordered
    ? [
        { fileName: "slide3.xml", rId: "rId10", sldId: 256, title: "Annotated Slide One Editable Text", subtitle: "Original vector text preserved on slide 1", bannerHex: "1F5FCC" },
        { fileName: "slide1.xml", rId: "rId11", sldId: 257, hidden: true, title: "Hidden Slide Should Be Skipped", subtitle: "This slide has show=0", bannerHex: "6B7280" },
        { fileName: "slide2.xml", rId: "rId12", sldId: 258, title: "Annotated Slide Two Editable Text", subtitle: "Original vector text preserved on slide 2", bannerHex: "0F766E" },
      ]
    : Array.from({ length: slideCount }, (_, i) => ({
        title: `Slide ${i + 1} of ${slideCount}`,
        subtitle: `Editable content on slide ${i + 1}`,
        bannerHex: (i + 1) % 2 === 0 ? "1F5FCC" : "0F766E",
      }));
  return buildPptx(slideDefs, { fullTheme: true, withSections });
}

function makeRichTestInk() {
  const fig8 = (cx, rx, pFn) =>
    pts(49, (i, u) => {
      const t = u * Math.PI * 2;
      return [cx + Math.sin(t) * rx, 275 + Math.sin(2 * t) * 58, 0.35 + 0.55 * pFn(t), i * 12];
    });
  const cursive = pts(65, (i, t) => [
    55 + t * 175 + Math.sin(t * Math.PI * 6) * 14,
    260 + Math.cos(t * Math.PI * 6) * 28 - t * 12,
    0.25 + 0.65 * Math.abs(Math.sin(t * Math.PI * 3)),
    i * 10,
  ]);
  return new Map([
    [
      1,
      mkSlideInk(
        1,
        [
          mkStroke("000000001-hl0000001", "highlighter", "#facc15", 24, seg(50, 145, 420, 145)),
          mkStroke("000000002-hand00001", "pen", "#1d4ed8", 6, cursive, { pressure: true }),
          mkStroke("000000003-redfig801", "pen", "#dc2626", 10, fig8(340, 80, (t) => 0.5 + 0.5 * Math.cos(t)), { pressure: true }),
          mkStroke("000000004-pfig80001", "pencil", "#7c3aed", 12, fig8(575, 78, (t) => 0.5 + 0.5 * Math.sin(t)), { pressure: true, opacity: 0.45 }),
          mkStroke("000000005-dot000001", "pen", "#15803d", 14, [145, 355, 0.5, 0]),
        ],
        [
          { id: "000000009-objectimg", type: "image", file: "object.png", x: 430, y: 60, width: 130, height: 90, rotation: 20, opacity: 0.85 },
          mkText("000000010-objecttxt", "Object caption", 430, 345, 260, 40, {
            font: "serif",
            color: "#06b6d4",
            italic: true,
            underline: true,
            bullets: true,
            align: "center",
            background: "#cffafe",
            rotation: 0,
            opacity: 1,
          }),
        ],
      ),
    ],
    [
      2,
      mkSlideInk(2, [
        mkStroke("000000006-hl0000002", "highlighter", "#facc15", 22, seg(80, 220, 560, 220)),
        mkStroke(
          "000000007-pencil002",
          "pencil",
          "#dc2626",
          8,
          [100, 200, 0.25, 0, 220, 240, 0.85, 20, 360, 205, 0.5, 40, 520, 245, 0.9, 60],
          { pressure: true, opacity: 0.7 },
        ),
        mkStroke("000000008-dot000002", "pen", "#15803d", 14, [620, 310, 0.85, 0], { pressure: true }),
      ]),
    ],
  ]);
}

function make1000StrokeMapFor60Slides() {
  const map = new Map();
  for (let i = 0; i < 1000; i++) {
    const slide = (i % 60) + 1;
    if (!map.has(slide)) map.set(slide, mkSlideInk(slide, []));
    const isHl = i % 5 === 0;
    const [baseX, baseY] = [40 + ((i * 37) % 340), 90 + ((i * 19) % 270)];
    let tool = "pen";
    let color = "#1d4ed8";
    if (isHl) {
      tool = "highlighter";
      color = "#facc15";
    } else {
      if (i % 4 === 1) tool = "pencil";
      if (i % 3 === 0) color = "#dc2626";
    }
    map.get(slide).strokes.push(
      mkStroke(
        `${String(1700000000 + i).padStart(9, "0")}-s${String(i).padStart(7, "0")}`,
        tool,
        color,
        isHl ? 16 : 2.5,
        pts(24, (p, t) => [baseX + t * 220, baseY + Math.sin(t * Math.PI * 2 + i) * 14, 0.3 + 0.5 * Math.abs(Math.sin(t * Math.PI)), p * 8]),
        { pressure: !isHl && i % 2 === 0 },
      ),
    );
  }
  return map;
}

const COLOR_RULES = [
  ["red", (r, g, b) => r > 170 && g < 115 && b < 115 && r - g > 60],
  ["blue", (r, g, b, x, y, w, h) => b > 155 && r < 85 && g < 120 && y > h * 0.35 && x < w * 0.45],
  ["purple", (r, g, b, x, y, w, h) => x > w * 0.6 && y > h * 0.38 && b > 180 && r > 130 && b - g > 30 && r - g > 10],
  ["green", (r, g, b, _x, y, _w, h) => g > 95 && r < 65 && b < 90 && y > h * 0.4],
  ["yellow", (r, g, b) => r > 220 && g > 205 && b < 200 && r - b > 45 && g - b > 35],
  ["magenta", (r, g, b) => r > 180 && b > 110 && g < 90],
  ["cyan", (r, g, b) => r < 40 && g > 160 && g < 205 && b > 195],
];

function classifyInkMetrics({ width, height, pixels }) {
  const buckets = Object.fromEntries(COLOR_RULES.map(([c]) => [c, { count: 0, sumX: 0, sumY: 0 }]));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const [r, g, b] = [pixels[i], pixels[i + 1], pixels[i + 2]];
      for (const [key, test] of COLOR_RULES) {
        if (test(r, g, b, x, y, width, height)) {
          buckets[key].count++;
          buckets[key].sumX += x;
          buckets[key].sumY += y;
          break;
        }
      }
    }
  }
  return Object.fromEntries(
    COLOR_RULES.map(([c]) => {
      const v = buckets[c];
      return [c, { count: v.count, cx: v.count ? v.sumX / v.count / width : null, cy: v.count ? v.sumY / v.count / height : null }];
    }),
  );
}

const COLOR_TOL = { cyan: 0.05, magenta: 0.03 };

function compareInkMetrics(label, reference, candidate, refPixels, candPixels) {
  const areaRatio = candPixels / refPixels;
  for (const [color] of COLOR_RULES) {
    const [ref, cand] = [reference[color], candidate[color]];
    if (ref.count === 0) continue;
    const expectedMin = ref.count * areaRatio * 0.45;
    assert.ok(
      cand.count >= expectedMin,
      `${label}: missing ${color} ink pixels (cand=${cand.count}, minExpected=${Math.round(expectedMin)}, ref=${ref.count})`,
    );
    const [dx, dy] = [Math.abs(ref.cx - cand.cx), Math.abs(ref.cy - cand.cy)];
    const tol = COLOR_TOL[color] ?? 0.025;
    assert.ok(dx < tol && dy < tol, `${label}: ${color} object drifted (dx=${dx.toFixed(4)}, dy=${dy.toFixed(4)})`);
  }
}

function checkFigure8Crossings(img, label) {
  const [crossX, crossY] = [Math.round((340 / 720) * img.width), Math.round((275 / 405) * img.height)];
  let redCount = 0;
  for (let dy = -3; dy <= 3; dy++) {
    for (let dx = -3; dx <= 3; dx++) {
      const i = ((crossY + dy) * img.width + (crossX + dx)) * 3;
      if (img.pixels[i] > 170 && img.pixels[i + 1] < 115 && img.pixels[i + 2] < 115) redCount++;
    }
  }
  assert.ok(redCount >= 20, `${label}: opaque red figure-8 crossing appears to have a hole (red pixels in 7x7=${redCount})`);
  const meanGreen = (xPt, yPt) => {
    const [cx, cy] = [Math.round((xPt / 720) * img.width), Math.round((yPt / 405) * img.height)];
    let sum = 0;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) sum += img.pixels[((cy + dy) * img.width + (cx + dx)) * 3 + 1];
    }
    return sum / 25;
  };
  const [crossG, armG] = [meanGreen(575, 275), meanGreen(653, 275)];
  assert.ok(crossG < 220 && armG < 220, `${label}: purple translucent stroke missing at crossing (${crossG.toFixed(1)}) or arm (${armG.toFixed(1)})`);
  assert.ok(
    Math.abs(crossG - armG) < 16,
    `${label}: translucent self-crossing stroke has a darker overlap patch (crossing G=${crossG.toFixed(1)}, arm G=${armG.toFixed(1)})`,
  );
  return { opaqueRedCrossing7x7: redCount, translucentCrossingG: Number(crossG.toFixed(1)), translucentArmG: Number(armG.toFixed(1)) };
}

async function buildInsertedDeckPdf(convertedPdfBytes, pageOrder, insertedPages) {
  const origDoc = await PDFDocument.load(convertedPdfBytes);
  const outDoc = await PDFDocument.create();
  const byKey = new Map(insertedPages.map((p) => [p.key, p]));
  for (const key of pageOrder) {
    const meta = byKey.get(key);
    if (!meta) outDoc.addPage((await outDoc.copyPages(origDoc, [key - 1]))[0]);
    else addStyledPdfPage(outDoc, meta.width, meta.height, meta.style);
  }
  return new Uint8Array(await outDoc.save());
}

function countGuideLinePixels({ pixels }) {
  let count = 0;
  for (let i = 0; i < pixels.length; i += 3) {
    const [r, g, b] = [pixels[i], pixels[i + 1], pixels[i + 2]];
    if (r >= 190 && r <= 245 && g >= 195 && g <= 248 && b >= 205 && b <= 252 && b > r + 4) count++;
  }
  return count;
}

const renderPdfBoth = async (pdfPath, renderDir, prefix) => {
  await execFile("pdftoppm", ["-r", "120", pdfPath, path.join(renderDir, prefix)]);
  await execFile("pdftoppm", ["-png", "-r", "120", pdfPath, path.join(renderDir, prefix)]);
};

const makeJpgPageRenderer = (count, getPath) => async (_bytes, onPage) => {
  for (let i = 1; i <= count; i++) {
    await onPage(
      { pageNumber: i, widthPt: 720, heightPt: 405, imageBytes: new Uint8Array(await readFile(getPath(i))), mimeType: "image/jpeg" },
      count,
    );
  }
  return count;
};

async function main() {
  Object.defineProperty(globalThis, "DOMParser", { value: StrictXmldomParser, configurable: true });
  Object.defineProperty(globalThis, "XMLSerializer", { value: XmldomSerializer, configurable: true });

  const outRoot = path.resolve(".test-vault/pptx-verify");
  await rm(outRoot, { recursive: true, force: true });
  await mkdir(outRoot, { recursive: true });
  const workDir = await mkdtemp(path.join(os.tmpdir(), "slide-ink-pptx-verify-"));

  try {
    const [
      { annotatePptxWithInk, exportDeckToPptx, exportPdfPicturesToPptx },
      { exportDeckWithInk },
      { strokeOutline },
    ] = await Promise.all([
      bundleModule("src/deck/exportPptx.ts", path.join(workDir, "bundle.mjs")),
      bundleModule("src/deck/exportPdf.ts", path.join(workDir, "pdf-bundle.mjs")),
      bundleModule("src/ink/strokeShape.ts", path.join(workDir, "ink-bundle.mjs")),
    ]);

    const out = (name) => path.join(outRoot, name);
    const rnd = (name) => path.join(renderDir, name);
    const loConvert = (pptx, name) =>
      runLibreOffice(pptx, "pdf", out(`lo-${name}`), path.join(workDir, `lo-profile-${name}`));
    const pdfToJpgs = async (pdfPath, dirName) => {
      const dir = path.join(workDir, dirName);
      await mkdir(dir, { recursive: true });
      await execFile("pdftoppm", ["-jpeg", "-r", "192", pdfPath, path.join(dir, "page")]);
      return dir;
    };

    const srcPptxBytes = buildMultiSlidePptx(2, true);
    const srcPptxPath = out("SourceDeck.pptx");
    await writeFile(srcPptxPath, srcPptxBytes);
    const convertedPdfPath = await runLibreOffice(srcPptxPath, "pdf", outRoot, path.join(workDir, "lo-profile-src"));
    const convertedPdfBytes = await readFile(convertedPdfPath);

    const inkMap = makeRichTestInk();
    const refPdfPath = out("SourceDeck (ink).pdf");
    await writeFile(refPdfPath, await exportDeckWithInk(convertedPdfBytes, inkMap, strokeOutline, { readImageBytes: readObjectImage }));

    const annotatedRes = await annotatePptxWithInk(srcPptxBytes, inkMap, { expectedPageCount: 2, readImageBytes: readObjectImage });
    assert.equal(annotatedRes.ok, true, "Expected annotated PPTX export to succeed");
    const annotatedPath = out("SourceDeck (ink).pptx");
    await writeFile(annotatedPath, annotatedRes.bytes);

    const pagePngDir = await pdfToJpgs(convertedPdfPath, "pdf-pages");
    const picturesRes = await exportPdfPicturesToPptx(convertedPdfBytes, inkMap, {
      readImageBytes: readObjectImage,
      renderPages: makeJpgPageRenderer(2, (i) => path.join(pagePngDir, `page-${i}.jpg`)),
    });
    const picturesPath = out("PicturesDeck (ink).pptx");
    await writeFile(picturesPath, picturesRes.bytes);

    const [annotatedPdfPath, picturesPdfPath] = [
      await loConvert(annotatedPath, "annotated"),
      await loConvert(picturesPath, "pictures"),
    ];

    const { stdout: extractedText } = await execFile("pdftotext", [annotatedPdfPath, "-"]);
    for (const expected of ["Annotated Slide One Editable Text", "Annotated Slide Two Editable Text", "Object caption"]) {
      assert.ok(extractedText.includes(expected));
    }
    assert.equal(extractedText.includes("Hidden Slide Should Be Skipped"), false);

    const { entries: annotatedEntries } = expectPptxParts(annotatedRes.bytes, {
      slidePath: "ppt/slides/slide3.xml",
      includes: [
        ["<a:t>Annotated Slide One Editable Text</a:t>", ""],
        ["<p:pic>", ""],
        ['txBox="1"', ""],
        ["Object caption", ""],
      ],
      excludes: [["<p:grpSp>", ""]],
    });
    assert.ok(annotatedEntries["ppt/media/image1.png"]?.byteLength > 40);
    assert.ok(strFromU8(annotatedEntries["ppt/slides/_rels/slide3.xml.rels"]).includes('Target="../media/image1.png"'));
    assert.ok(strFromU8(annotatedEntries["[Content_Types].xml"]).includes('Extension="png"'));

    const renderDir = out("renders");
    await mkdir(renderDir, { recursive: true });
    for (const [pdf, pref] of [
      [refPdfPath, "ref"],
      [annotatedPdfPath, "annotated"],
      [picturesPdfPath, "pictures"],
    ]) {
      await renderPdfBoth(pdf, renderDir, pref);
    }

    const loadPpm = async (name) => {
      const ppm = parsePpm(await readFile(rnd(name)));
      return { ppm, metrics: classifyInkMetrics(ppm), pixels: ppm.width * ppm.height };
    };
    const [ref1, ref2] = [await loadPpm("ref-1.ppm"), await loadPpm("ref-2.ppm")];

    const libreOfficeChecks = [];
    for (let p = 1; p <= 2; p++) {
      const ref = p === 1 ? ref1 : ref2;
      const [ann, pic] = [await loadPpm(`annotated-${p}.ppm`), await loadPpm(`pictures-${p}.ppm`)];
      compareInkMetrics(`LibreOffice annotated slide ${p}`, ref.metrics, ann.metrics, ref.pixels, ann.pixels);
      compareInkMetrics(`LibreOffice pictures slide ${p}`, ref.metrics, pic.metrics, ref.pixels, pic.pixels);
      libreOfficeChecks.push({
        slide: p,
        annMetrics: ann.metrics,
        picMetrics: pic.metrics,
        ...(p === 1
          ? {
              crossings: {
                annotated: checkFigure8Crossings(ann.ppm, "LibreOffice annotated"),
                pictures: checkFigure8Crossings(pic.ppm, "LibreOffice pictures"),
              },
            }
          : {}),
      });
    }

    const qlDir = out("quicklook");
    await mkdir(qlDir, { recursive: true });
    const thumbnailer = out("quicklook-thumbnail");
    await execFile("swiftc", ["-o", thumbnailer, path.resolve("scripts/quicklook-thumbnail.swift")]);
    const quickLookPng = async (pptxPath) => {
      const pngPath = path.join(qlDir, `${path.basename(pptxPath)}.png`);
      await rm(pngPath, { force: true });
      await execFile(thumbnailer, ["1200", pptxPath, pngPath], { timeout: 30_000 });
      assert.ok((await stat(pngPath)).size > 5000);
      return pngPath;
    };
    const ql = {};
    for (const [key, pptxPath] of [
      ["annotated", annotatedPath],
      ["pictures", picturesPath],
    ]) {
      const png = await quickLookPng(pptxPath);
      const rgbImg = decodePngToRgb(await readFile(png));
      const metrics = classifyInkMetrics(rgbImg);
      compareInkMetrics(`Quick Look ${key} slide 1`, ref1.metrics, metrics, ref1.pixels, rgbImg.width * rgbImg.height);
      ql[key] = { png, rgb: rgbImg, metrics, crossing: checkFigure8Crossings(rgbImg, `Quick Look ${key}`) };
    }

    const [kStart, kMid, kEnd] = [1_000_000_001, 1_000_000_002, 1_000_000_003];
    const insertedOrder = [kStart, 1, kMid, 2, kEnd];
    const insertedPages = [
      [kStart, 0, "lined", 100],
      [kMid, 1, "grid", 200],
      [kEnd, 2, "blank", 300],
    ].map(([key, after, style, ts]) => ({ key, after, style, width: 720, height: 405, insertedAt: ts, updatedAt: ts }));
    const insertedInkMap = new Map([
      ...inkMap,
      [
        kStart,
        mkSlideInk(
          kStart,
          [mkStroke("000000020-insstart1", "pen", "#15803d", 8, [80, 240, 0.5, 0, 320, 290, 0.5, 20, 540, 230, 0.5, 40])],
          [mkText("000000021-insstartt", "Inserted Start Lined", 60, 45, 420, 50, { size: 26 })],
        ),
      ],
      [
        kMid,
        mkSlideInk(
          kMid,
          [
            mkStroke("000000022-insmidhl1", "highlighter", "#facc15", 24, seg(70, 190, 380, 190, 30)),
            mkStroke("000000023-insmidred", "pen", "#dc2626", 8, [80, 220, 0.5, 0, 280, 310, 0.5, 20, 420, 240, 0.5, 40]),
          ],
          [
            { id: "000000024-insmidimg", type: "image", file: "object.png", x: 470, y: 80, width: 150, height: 110, rotation: 12, opacity: 0.9 },
            mkText("000000025-insmidtxt", "Inserted Middle Grid", 60, 50, 340, 50, { font: "serif", color: "#06b6d4", align: "center", background: "#cffafe" }),
          ],
        ),
      ],
      [
        kEnd,
        mkSlideInk(
          kEnd,
          [mkStroke("000000026-insendblu", "pen", "#1d4ed8", 8, seg(60, 210, 240, 320, 20))],
          [mkText("000000027-insendtxt", "Inserted End Blank", 60, 55, 400, 50, { font: "mono" })],
        ),
      ],
    ]);

    const insertedDeckPdfBytes = await buildInsertedDeckPdf(convertedPdfBytes, insertedOrder, insertedPages);
    const insertedDeckPdfPath = out("InsertedDeckSource.pdf");
    await writeFile(insertedDeckPdfPath, insertedDeckPdfBytes);
    const insertedPageJpgDir = await pdfToJpgs(insertedDeckPdfPath, "inserted-pdf-pages");

    const sharedInsertedOpts = {
      pdfBytes: insertedDeckPdfBytes,
      pdfPageCount: insertedOrder.length,
      pageOrder: insertedOrder,
      insertedPages,
      inkBySlide: insertedInkMap,
      readImageBytes: readObjectImage,
    };
    const insertedAnnRes = await exportDeckToPptx({
      ...sharedInsertedOpts,
      pdfMtimeMs: 2000,
      sourcePptxBytes: buildMultiSlidePptx(2, true, true),
      sourcePptxMtimeMs: 1000,
    });
    assert.equal(insertedAnnRes.mode, "annotated");
    assert.equal(insertedAnnRes.slideCount, 5);
    const insertedAnnotatedPath = out("InsertedAnnotated (ink).pptx");
    await writeFile(insertedAnnotatedPath, insertedAnnRes.bytes);

    const insertedPicRes = await exportDeckToPptx({
      ...sharedInsertedOpts,
      renderPages: makeJpgPageRenderer(insertedOrder.length, (i) => path.join(insertedPageJpgDir, `page-${i}.jpg`)),
    });
    assert.equal(insertedPicRes.mode, "pictures");
    assert.equal(insertedPicRes.slideCount, 5);
    const insertedPicturesPath = out("InsertedPictures (ink).pptx");
    await writeFile(insertedPicturesPath, insertedPicRes.bytes);

    const [insertedAnnPdfPath, insertedPicPdfPath] = [
      await loConvert(insertedAnnotatedPath, "inserted-annotated"),
      await loConvert(insertedPicturesPath, "inserted-pictures"),
    ];

    const expectedPageTexts = [
      "Inserted Start Lined",
      "Annotated Slide One Editable Text",
      "Inserted Middle Grid",
      "Annotated Slide Two Editable Text",
      "Inserted End Blank",
    ];
    for (let p = 1; p <= 5; p++) {
      const { stdout: pageText } = await execFile("pdftotext", ["-f", String(p), "-l", String(p), insertedAnnPdfPath, "-"]);
      assert.ok(
        pageText.includes(expectedPageTexts[p - 1]),
        `Inserted annotated page ${p} missing expected text "${expectedPageTexts[p - 1]}": ${pageText}`,
      );
      assert.equal(pageText.includes("Hidden Slide Should Be Skipped"), false);
    }

    await renderPdfBoth(insertedAnnPdfPath, renderDir, "inserted-annotated");
    await renderPdfBoth(insertedPicPdfPath, renderDir, "inserted-pictures");

    const insertedSlideChecks = [];
    for (let p = 1; p <= 5; p++) {
      const [ann, pic] = [await loadPpm(`inserted-annotated-${p}.ppm`), await loadPpm(`inserted-pictures-${p}.ppm`)];
      compareInkMetrics(`Inserted slide ${p} (annotated vs pictures)`, pic.metrics, ann.metrics, pic.pixels, ann.pixels);
      if (p === 2) compareInkMetrics("Inserted original slide 1 vs reference", ref1.metrics, ann.metrics, ref1.pixels, ann.pixels);
      if (p === 4) compareInkMetrics("Inserted original slide 2 vs reference", ref2.metrics, ann.metrics, ref2.pixels, ann.pixels);
      const guidePixels = p === 1 || p === 3 ? countGuideLinePixels(ann.ppm) : 0;
      if (p === 1 || p === 3) assert.ok(guidePixels > 500, `Expected visible guide lines on inserted slide ${p}, got ${guidePixels} pixels`);
      insertedSlideChecks.push({ slide: p, guidePixels, annMetrics: ann.metrics, picMetrics: pic.metrics });
    }

    const [qlInsertedAnnPng, qlInsertedPicPng] = [
      await quickLookPng(insertedAnnotatedPath),
      await quickLookPng(insertedPicturesPath),
    ];

    const ink1000 = make1000StrokeMapFor60Slides();
    const t0Ann60 = performance.now();
    const ann60Res = await annotatePptxWithInk(buildMultiSlidePptx(60, false), ink1000, { expectedPageCount: 60 });
    const ann60Ms = performance.now() - t0Ann60;
    assert.equal(ann60Res.ok, true);
    await writeFile(out("Deck60-1000strokes-annotated (ink).pptx"), ann60Res.bytes);

    const sampleSlideJpg = path.join(pagePngDir, "page-1.jpg");
    const t0Pic60 = performance.now();
    const pic60Res = await exportPdfPicturesToPptx(new Uint8Array([1]), ink1000, {
      renderPages: makeJpgPageRenderer(60, () => sampleSlideJpg),
    });
    const pic60Ms = performance.now() - t0Pic60;
    await writeFile(out("Deck60-1000strokes-pictures (ink).pptx"), pic60Res.bytes);

    console.log(
      JSON.stringify(
        {
          ok: true,
          annotatedPath,
          picturesPath,
          insertedAnnotatedPath,
          insertedPicturesPath,
          refPdfPath,
          realTextVerified: true,
          libreOfficeChecks,
          insertedSlideChecks,
          objectChecks: {
            pictureEmbedded: true,
            editableText: true,
            annotatedMediaBytes: annotatedEntries["ppt/media/image1.png"].byteLength,
          },
          quickLookChecks: {
            annotatedSize: `${ql.annotated.rgb.width}x${ql.annotated.rgb.height}`,
            picturesSize: `${ql.pictures.rgb.width}x${ql.pictures.rgb.height}`,
            annotatedMetrics: ql.annotated.metrics,
            picturesMetrics: ql.pictures.metrics,
            crossings: { annotated: ql.annotated.crossing, pictures: ql.pictures.crossing },
          },
          renders: {
            ref1: rnd("ref-1.png"),
            annotated1: rnd("annotated-1.png"),
            annotated2: rnd("annotated-2.png"),
            pictures1: rnd("pictures-1.png"),
            pictures2: rnd("pictures-2.png"),
            insertedAnnotated: [1, 2, 3, 4, 5].map((p) => rnd(`inserted-annotated-${p}.png`)),
            insertedPictures: [1, 2, 3, 4, 5].map((p) => rnd(`inserted-pictures-${p}.png`)),
            qlAnnotated: ql.annotated.png,
            qlPictures: ql.pictures.png,
            qlInsertedAnnotated: qlInsertedAnnPng,
            qlInsertedPictures: qlInsertedPicPng,
          },
          deck60With1000Strokes: {
            annotatedBytes: ann60Res.bytes.byteLength,
            annotatedMs: Math.round(ann60Ms),
            picturesBytes: pic60Res.bytes.byteLength,
            picturesMs: Math.round(pic60Ms),
          },
        },
        null,
        2,
      ),
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

await main();
