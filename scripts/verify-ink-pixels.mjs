import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PDFDocument } from "pdf-lib";
import { OBJECT_PNG_BASE64, OBJECT_PNG_BYTES, bundleModule } from "./e2e-fixtures.mjs";
import { sha256 } from "./e2e-setup.mjs";
import { openHarnessPage } from "./harness-lib.mjs";

const PDFJS_DIR = resolve("node_modules/pdfjs-dist/build");
const SHOT_DIR = resolve(".test-vault/screenshots");

mkdirSync(SHOT_DIR, { recursive: true });
const workDir = await mkdtemp(join(tmpdir(), "slide-ink-pixels-"));
const { exportDeckWithInk } = await bundleModule("src/deck/exportPdf.ts", join(workDir, "exportPdf.mjs"));
const objectDrawBundlePath = await bundleModule(
  {
    contents:
      'import { layoutTextBox, drawTextBoxOn2DContext } from "./src/ink/textLayout";' +
      "window.__SLIDE_INK_OBJECT_DRAW__ = { layoutTextBox, drawTextBoxOn2DContext };",
    resolveDir: process.cwd(),
    loader: "ts",
  },
  join(workDir, "objectdraw.mjs"),
  { platform: "browser" },
);

const sourcePdf = await PDFDocument.create();
sourcePdf.addPage([600, 400]);
const objectTextSpec = {
  id: "pixel-object-text",
  type: "text",
  text: "Object caption",
  font: "serif",
  size: 24,
  color: "#0891b2",
  bold: true,
  italic: true,
  underline: true,
  bullets: true,
  align: "center",
  background: "#cffafe",
  x: 280,
  y: 200,
  width: 280,
  height: 70,
  rotation: -10,
  opacity: 1,
};
const objectImgSpec = {
  id: "pixel-object-image",
  type: "image",
  file: "object.png",
  x: 60,
  y: 60,
  width: 160,
  height: 110,
  rotation: 25,
  opacity: 0.8,
};
const objectPdfBytes = await exportDeckWithInk(
  await sourcePdf.save(),
  new Map([[1, { version: 1, slide: 1, size: { width: 600, height: 400 }, strokes: [], objects: [objectImgSpec, objectTextSpec], deleted: [] }]]),
  () => [],
  { readImageBytes: async () => new Uint8Array(OBJECT_PNG_BYTES) },
);

const harness = await openHarnessPage({
  viewport: { width: 1080, height: 820 },
  servedFiles: new Map([["objectdraw.js", objectDrawBundlePath]]),
  pdfjsDir: PDFJS_DIR,
  noChromeMsg: "No Chrome executable found.",
});

try {
  const { page } = harness;
  const checks = await page.evaluate(async () => {
    const api = window.__SLIDE_INK_HARNESS__;
    const canvas = document.querySelector("[data-testid='ink-slide-host'] canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const nextFrame = () => new Promise((r) => requestAnimationFrame(r));
    const res = {};
    const seed = async (strokes) => {
      api.seedStrokes(strokes);
      await nextFrame();
      await nextFrame();
    };
    const mk = (id, tool, color, width, pressure, points, opacity) => ({
      id,
      tool,
      color,
      width,
      pressure,
      ...(opacity !== undefined ? { opacity } : {}),
      points,
    });
    const curve = (n, fn) => Array.from({ length: n }, (_, i) => fn(i, i / (n - 1))).flat();
    const seg = (x0, y0, x1, y1, dt = 16) => [x0, y0, 0.5, 0, x1, y1, 0.5, dt];

    api.setScale(1, 2);
    api.setViewport(null);
    await nextFrame();
    const [scaleX, scaleY] = [canvas.width / 960, canvas.height / 540];
    const getPatch = (x, y, w, h) => new Uint8Array(ctx.getImageData(x, y, w, h).data);
    const pxAt = (x, y) => Array.from(ctx.getImageData(Math.round(x * scaleX), Math.round(y * scaleY), 1, 1).data);
    const diffBytes = (a, b) => a.reduce((n, v, i) => n + (v !== b[i] ? 1 : 0), 0);
    const sendPen = (type, id, x, y, pressure, buttons) => {
      const r = canvas.getBoundingClientRect();
      canvas.dispatchEvent(
        new PointerEvent(type, {
          pointerId: id,
          pointerType: "pen",
          isPrimary: true,
          button: type === "pointerdown" ? 0 : -1,
          buttons,
          clientX: r.left + (x / 960) * r.width,
          clientY: r.top + (y / 540) * r.height,
          pressure,
          bubbles: true,
          cancelable: true,
        }),
      );
    };

    const legacyLoop = curve(25, (i, t) => {
      const a = t * Math.PI * 2;
      return [+(220 + Math.cos(a) * 55).toFixed(2), +(180 + Math.sin(a) * 35).toFixed(2), +(0.25 + 0.55 * Math.sin(a * 0.5)).toFixed(3), i * 10];
    });
    await seed([
      mk("000000001-leg00001", "pen", "#111827", 2.6, true, legacyLoop),
      mk("000000002-leg00002", "highlighter", "#facc15", 18, false, seg(140, 260, 320, 260, 20)),
      mk("000000003-leg00003", "pen", "#dc2626", 4, false, seg(180, 230, 280, 290)),
    ]);
    res.legacyBytes = Array.from(ctx.getImageData(220, 260, 440, 360).data);

    const fig8Pts = curve(49, (i, t) => [
      +(180 + Math.sin(t * Math.PI * 2) * 60).toFixed(2),
      +(160 + Math.sin(t * Math.PI * 4) * 40).toFixed(2),
      0.5,
      i * 8,
    ]);

    for (const [strokes, samples] of [
      [[mk("000000001-hlself01", "highlighter", "#facc15", 20, false, fig8Pts)], [["hlCrossPixel", 180, 160], ["hlSinglePixel", 240, 160]]],
      [[mk("000000001-penself1", "pen", "#1d4ed8", 14, false, fig8Pts, 0.48)], [["semiPenCross", 180, 160], ["semiPenSingle", 240, 160]]],
      [
        [
          mk("000000001-blend001", "pen", "#dc2626", 16, false, seg(100, 300, 300, 300), 0.5),
          mk("000000002-blend002", "pen", "#1d4ed8", 16, false, seg(200, 220, 200, 380), 0.5),
        ],
        [["blendOverlap", 200, 300], ["blendRedOnly", 140, 300], ["blendBlueOnly", 200, 250]],
      ],
      [
        [
          mk("000000001-pen00001", "pen", "#dc2626", 8, false, seg(100, 300, 300, 300, 20)),
          mk("000000002-hlover02", "highlighter", "#facc15", 24, false, seg(200, 220, 200, 380, 20)),
        ],
        [["penUnderHlPixel", 200, 300], ["hlBesidePenPixel", 200, 250]],
      ],
    ]) {
      await seed(strokes);
      for (const [k, x, y] of samples) res[k] = pxAt(x, y);
    }

    const diffLive = async (tool, opts, id, pts, [rx, ry, rw, rh]) => {
      api.seedStrokes([]);
      await nextFrame();
      api.setTool(tool, opts);
      sendPen("pointerdown", id, ...pts[0], 1);
      for (let i = 1; i < pts.length; i++) sendPen("pointermove", id, ...pts[i], 1);
      await nextFrame();
      const live = getPatch(rx, ry, rw, rh);
      const [lx, ly] = pts.at(-1);
      sendPen("pointerup", id, lx, ly, 0, 0);
      await nextFrame();
      return diffBytes(live, getPatch(rx, ry, rw, rh));
    };

    for (const [key, tool, opts, id, pts, rect] of [
      [
        "hlDiffCount",
        "highlighter",
        { color: "#facc15", width: 18, opacity: 0.34 },
        10,
        [[120, 120, 0.5], [260, 140, 0.5], [180, 180, 0.5], [160, 100, 0.5]],
        [180, 150, 400, 260],
      ],
      [
        "penDiffCount",
        "pen",
        { color: "#1d4ed8", width: 5, opacity: 0.65 },
        11,
        [[100, 200, 0.3], [200, 220, 0.7], [300, 190, 0.5]],
        [150, 320, 500, 180],
      ],
      [
        "pencilDiffCount",
        "pencil",
        { color: "#2c2c2e", width: 6, opacity: 0.9 },
        14,
        [[100, 200, 0.35], [200, 220, 0.75], [300, 190, 0.5]],
        [150, 320, 500, 180],
      ],
    ]) {
      res[key] = await diffLive(tool, opts, id, pts, rect);
    }

    api.seedStrokes([]);
    await nextFrame();
    api.setTool("pencil", { color: "#2c2c2e", width: 6, opacity: 0.9 });
    sendPen("pointerdown", 13, 100, 180, 0.5, 1);
    for (const x of [160, 220, 280]) sendPen("pointermove", 13, x, 180, 0.5, 1);
    await nextFrame();
    const midDrawPatch = getPatch(210, 355, 100, 12);
    sendPen("pointermove", 13, 340, 200, 0.7, 1);
    sendPen("pointermove", 13, 400, 175, 0.4, 1);
    await nextFrame();
    res.grainShiftWhileDrawing = diffBytes(midDrawPatch, getPatch(210, 355, 100, 12));
    sendPen("pointerup", 13, 400, 175, 0, 0);
    await nextFrame();

    api.seedStrokes([mk("000000001-pgrain01", "pencil", "#2c2c2e", 14, false, seg(160, 180, 320, 180, 100), 1)]);
    api.setScale(4, 2);
    const sampleZoomPatch = async (vp) => {
      api.setViewport(vp);
      await nextFrame();
      await nextFrame();
      const { coverRect } = api.getCanvasPixelInfo();
      const x0 = Math.round(((200 - coverRect.x) * canvas.width) / coverRect.width);
      const y0 = Math.round(((176 - coverRect.y) * canvas.height) / coverRect.height);
      return getPatch(x0, y0, 64, 32);
    };
    const patchZoomA = await sampleZoomPatch({ x: 140, y: 120, width: 220, height: 120 });
    const patchZoomB = await sampleZoomPatch({ x: 175, y: 135, width: 220, height: 120 });
    Object.assign(res, { grainShiftOnPanZoom: 0, grainAlphaMin: 255, grainAlphaMax: 0 });
    for (let i = 3; i < patchZoomA.length; i += 4) {
      const aA = patchZoomA[i];
      if (aA < res.grainAlphaMin) res.grainAlphaMin = aA;
      if (aA > res.grainAlphaMax) res.grainAlphaMax = aA;
      if (Math.abs(aA - patchZoomB[i]) > 2) res.grainShiftOnPanZoom++;
    }

    api.setScale(1, 2);
    api.setViewport(null);
    await nextFrame();

    api.seedStrokes([]);
    await nextFrame();
    api.setTool("pen", { color: "#111827", width: 8 });
    sendPen("pointerdown", 12, 400, 200, 0.5, 1);
    sendPen("pointerup", 12, 400, 200, 0, 0);
    await nextFrame();
    res.dotCenter = pxAt(400, 200);
    res.dotOutside = pxAt(412, 200);

    await seed([mk("000000001-taper001", "pen", "#111827", 12, true, curve(31, (i, t) => [100 + t * 300, 320, 0.05 + 0.9 * t, i * 8]))]);
    [res.taperLow, res.taperMid, res.taperHigh] = [110, 250, 390].map((pdfX) => {
      const strip = ctx.getImageData(Math.round(pdfX * scaleX), Math.round(320 * scaleY) - 40, 1, 80).data;
      let count = 0;
      for (let y = 0; y < 80; y++) if (strip[y * 4 + 3] > 128) count++;
      return count;
    });

    await seed([
      mk("000000001-mwzig001", "pen", "#111827", 4, false, [
        100, 200, 0.5, 0, 130, 100, 0.5, 8, 160, 200, 0.5, 16, 190, 100, 0.5, 24, 220, 200, 0.5, 32,
      ]),
    ]);
    [res.mwApex1, res.mwValley, res.mwApex2, res.mwAboveApex] = [
      [130, 100], [160, 200], [190, 100], [130, 92],
    ].map(([x, y]) => pxAt(x, y));

    await seed([mk("000000001-ctxbase1", "pen", "#1d4ed8", 6, false, seg(100, 150, 300, 150))]);
    res.beforeLossPixel = pxAt(200, 150);

    const glCanvas = api.getSharedGlCanvas();
    const loseExt = glCanvas.getContext("webgl2").getExtension("WEBGL_lose_context");
    Object.assign(res, { ctxLossChecked: Boolean(loseExt), duringLossKept: null, duringLossStrokeCount: 0, afterRestoreOld: null, afterRestoreNew: null });
    if (loseExt) {
      const waitGl = (ev) => new Promise((r) => glCanvas.addEventListener(ev, r, { once: true }));
      const lostPromise = waitGl("webglcontextlost");
      loseExt.loseContext();
      await lostPromise;
      await nextFrame();
      res.duringLossKept = pxAt(200, 150);

      api.setTool("pen", { color: "#dc2626", width: 6 });
      sendPen("pointerdown", 20, 100, 260, 0.5, 1);
      sendPen("pointermove", 20, 300, 260, 0.5, 1);
      sendPen("pointerup", 20, 300, 260, 0, 0);
      await nextFrame();
      res.duringLossStrokeCount = api.getStrokes().length;

      const restoredPromise = waitGl("webglcontextrestored");
      loseExt.restoreContext();
      await restoredPromise;
      await nextFrame();
      await nextFrame();
      res.afterRestoreOld = pxAt(200, 150);
      res.afterRestoreNew = pxAt(200, 260);
    }

    return res;
  });

  const legacySha256 = sha256(Uint8Array.from(checks.legacyBytes));
  const { legacyBytes: _omit, ...printableChecks } = checks;
  console.log("Pixel check results:", JSON.stringify({ ...printableChecks, legacySha256 }, null, 2));

  const expectedLegacyHashes = new Set([
    "7131d902c9e433b2dd965c73ce9456e003b1ff9880c7a2705bf6ef915602417c",
    "8283c1fb4b7bf6136dbcb4de119178ee98bdc5c1b8c82761245846fe38ff3c6e",
  ]);
  assert.ok(expectedLegacyHashes.has(legacySha256), `Old pen and highlighter pixels changed from parent commit fd735d3: got ${legacySha256}`);

  const near = (a, b, tol) => Math.abs(a - b) <= tol;
  const c = checks;
  for (const [cond, msg] of [
    [near(c.hlCrossPixel[3], 87, 2), `Self-crossing HL alpha expected ~87, got ${c.hlCrossPixel}`],
    [near(c.hlCrossPixel[3], c.hlSinglePixel[3], 1), `HL cross vs single mismatch: ${c.hlCrossPixel} vs ${c.hlSinglePixel}`],
    [near(c.semiPenCross[3], 122, 2), `Self-crossing 48% pen alpha expected ~122, got ${c.semiPenCross}`],
    [near(c.semiPenCross[3], c.semiPenSingle[3], 1), `Semi pen cross vs single mismatch: ${c.semiPenCross} vs ${c.semiPenSingle}`],
    [near(c.blendRedOnly[3], 128, 2), `Red 50% alpha expected ~128, got ${c.blendRedOnly}`],
    [near(c.blendBlueOnly[3], 128, 2), `Blue 50% alpha expected ~128, got ${c.blendBlueOnly}`],
    [near(c.blendOverlap[3], 191, 3), `50% over 50% overlap alpha expected ~191, got ${c.blendOverlap}`],
    [c.blendOverlap[0] > 60 && c.blendOverlap[2] > 120, `50% blue over 50% red blend colour wrong: ${c.blendOverlap}`],
    [near(c.hlBesidePenPixel[3], 87, 2), `Highlighter beside pen alpha wrong: ${c.hlBesidePenPixel}`],
    [c.grainAlphaMax - c.grainAlphaMin >= 80, `Pencil grain lacks visible texture contrast: min=${c.grainAlphaMin}, max=${c.grainAlphaMax}`],
    [c.taperLow < c.taperMid && c.taperMid < c.taperHigh, `Taper not monotonic: ${c.taperLow}, ${c.taperMid}, ${c.taperHigh}`],
  ]) {
    assert.ok(cond, msg);
  }

  for (const [actual, expected, msg] of [
    [c.hlDiffCount, 0, `Highlighter live vs finished pixel diff count: ${c.hlDiffCount}`],
    [c.penDiffCount, 0, `Pen live vs finished pixel diff count: ${c.penDiffCount}`],
    [c.pencilDiffCount, 0, `Pencil live vs finished pixel diff count: ${c.pencilDiffCount}`],
    [c.grainShiftWhileDrawing, 0, `Pencil grain shifted while drawing: ${c.grainShiftWhileDrawing} bytes`],
    [c.grainShiftOnPanZoom, 0, `Pencil grain shifted across viewport offset at 4x: ${c.grainShiftOnPanZoom} px`],
    [c.dotCenter[3], 255, `Dot center missing: ${c.dotCenter}`],
    [c.dotOutside[3], 0, `Dot bled outside radius: ${c.dotOutside}`],
    [c.mwApex1[3], 255, `MW apex 1 cut off: ${c.mwApex1}`],
    [c.mwValley[3], 255, `MW valley cut off: ${c.mwValley}`],
    [c.mwApex2[3], 255, `MW apex 2 cut off: ${c.mwApex2}`],
    [c.mwAboveApex[3], 0, `MW overshot above apex: ${c.mwAboveApex}`],
    [c.ctxLossChecked, true, "WEBGL_lose_context extension unavailable"],
    [c.duringLossStrokeCount, 2, "Stroke drawn during context loss was not recorded"],
  ]) {
    assert.equal(actual, expected, msg);
  }

  assert.deepEqual(checks.penUnderHlPixel, [220, 38, 38, 255], `Pen crossed by highlighter lost exact colour: ${checks.penUnderHlPixel}`);
  assert.deepEqual(checks.duringLossKept, checks.beforeLossPixel, "2D canvas lost picture during WebGL context loss");
  assert.deepEqual(checks.afterRestoreOld, [29, 78, 216, 255], "Old stroke missing after context restore");
  assert.deepEqual(checks.afterRestoreNew, [220, 38, 38, 255], "New stroke drawn during context loss missing after restore");

  await page.evaluate(async () => {
    const api = window.__SLIDE_INK_HARNESS__;
    const nextFrame = () => new Promise((r) => requestAnimationFrame(r));
    const strokes = [];
    let sid = 1;
    const add = (tool, color, width, pressure, opacity, points) => {
      strokes.push({ id: `${String(sid++).padStart(9, "0")}-hw000001`, tool, color, width, pressure, opacity, points });
    };
    const curve = (n, fn) => Array.from({ length: n }, (_, i) => fn(i, i / (n - 1))).flat();
    const GLYPHS = {
      S: "22:17,4,.4 10,0,.6 3,4,.7 4,12,.65 14,17,.7 17,25,.75 10,30,.65 2,26,.4",
      l: "11:5,0,.55 4,16,.65 5,29,.7 8,30,.45",
      i: "11:5,12,.55 4,29,.65 7,30,.45|5,5,.75",
      d: "20:15,14,.5 8,11,.6 3,18,.7 4,27,.65 11,29,.6 15,22,.55 16,0,.6 15,29,.7 18,30,.4",
      e: "19:4,21,.5 15,20,.6 15,14,.55 9,12,.65 3,18,.7 5,27,.65 12,30,.55 17,26,.4",
      " ": "12:",
      I: "14:3,1,.5 11,1,.55|7,1,.6 6,29,.7|2,29,.5 11,29,.55",
      n: "20:3,13,.55 3,30,.65 4,19,.5 10,12,.6 15,16,.7 15,29,.65 18,30,.4",
      k: "19:3,0,.6 3,30,.7|15,12,.5 4,21,.7 15,30,.65",
      N: "24:3,30,.6 4,2,.65 18,29,.7 19,2,.6",
      o: "19:10,12,.5 3,16,.65 3,25,.7 10,30,.65 16,24,.6 15,15,.55 9,12,.45",
      t: "14:6,3,.6 6,27,.7 11,30,.45|2,12,.55 12,11,.55",
      s: "18:14,14,.45 8,12,.6 3,16,.65 12,21,.7 14,27,.65 7,30,.55 2,27,.4",
      P: "22:4,30,.65 4,2,.6 14,2,.65 18,9,.7 14,16,.6 4,16,.5",
      c: "18:15,14,.45 8,12,.65 3,19,.7 4,27,.65 11,30,.55 16,27,.4",
      y: "19:3,13,.55 7,27,.7 15,13,.6 11,29,.7 6,39,.5 2,37,.35",
      "=": "18:3,17,.55 14,17,.55|3,24,.55 14,24,.55",
      m: "28:3,13,.55 3,29,.65 5,18,.5 10,12,.6 14,18,.65 14,29,.65 16,18,.5 21,12,.6 25,18,.7 25,29,.65",
      x: "18:3,13,.6 15,29,.65|15,13,.6 3,29,.65",
      "+": "18:9,13,.55 9,27,.55|2,20,.55 16,20,.55",
      b: "20:4,0,.6 4,29,.7 11,29,.65 16,23,.65 15,15,.6 9,12,.55 4,18,.45",
    };
    const trace = (ox, oy, scale, tool, color, width, opacity, word) => {
      let cx = ox;
      for (const ch of word) {
        const [advStr, body] = GLYPHS[ch].split(":");
        for (const seg of body ? body.split("|") : []) {
          const pts = seg.split(" ").flatMap((tok, idx) => {
            const [gx, gy, gp] = tok.split(",").map(Number);
            return [+(cx + gx * scale).toFixed(2), +(oy + gy * scale).toFixed(2), gp ?? 0.55, idx * 12];
          });
          add(tool, color, width, true, opacity, pts);
        }
        cx += Number(advStr) * scale;
      }
    };
    add("highlighter", "#facc15", 26, false, 0.34, [82, 108, 0.5, 0, 325, 108, 0.5, 40]);
    trace(92, 84, 1.35, "pen", "#111827", 2.4, 1, "Slide Ink");
    trace(92, 160, 1.25, "pencil", "#2c2c2e", 2.6, 1, "Pencil Notes");
    trace(92, 236, 1.15, "pen", "#1d4ed8", 2.8, 0.55, "y = mx + b");
    add("pencil", "#2c2c2e", 5.2, true, 1, curve(49, (i, t) => [+(92 + t * 320).toFixed(2), +(330 + Math.sin(t * Math.PI * 2) * 7).toFixed(2), +(0.1 + 0.85 * t).toFixed(3), i * 10]));
    add("pencil", "#475569", 7.5, true, 0.85, curve(37, (i, t) => [+(620 + (i % 2 === 0 ? 0 : 90) + t * 14).toFixed(2), +(245 + t * 88).toFixed(2), +(0.35 + 0.35 * t).toFixed(3), i * 12]));
    add("highlighter", "#4ade80", 20, false, 0.45, [515, 155, 0.5, 0, 645, 155, 0.5, 30]);
    add("pencil", "#1d4ed8", 2.8, false, 1, curve(73, (i, t) => [+(580 + Math.cos(t * Math.PI * 2) * 58).toFixed(2), +(155 + Math.sin(t * Math.PI * 2) * 58).toFixed(2), 0.5, i * 6]));
    add("pen", "#dc2626", 2.6, false, 0.85, [500, 250, 0.5, 0, 660, 250, 0.5, 80]);
    api.seedStrokes(strokes);
    api.setScale(1, 2);
    api.setViewport(null);
    await nextFrame();
    await nextFrame();
  });

  const hostLocator = page.locator("[data-testid='ink-slide-host']");
  const shotPaths = [];
  for (const [dark, zoom, fileName] of [
    [false, 1, "ink-1x-light.png"],
    [false, 4, "ink-4x-light.png"],
    [true, 1, "ink-1x-dark.png"],
    [true, 4, "ink-4x-dark.png"],
  ]) {
    await page.evaluate(
      async ({ isDark, scale }) => {
        const api = window.__SLIDE_INK_HARNESS__;
        const host = document.querySelector("[data-testid='ink-slide-host']");
        const nextFrame = () => new Promise((r) => requestAnimationFrame(r));
        if (isDark && scale === 1) {
          host.style.background = "#0f172a";
          const darkMap = { "#111827": "#f8fafc", "#2c2c2e": "#f8fafc", "#475569": "#cbd5e1" };
          api.seedStrokes(api.getStrokes().map((s) => (darkMap[s.color] ? { ...s, color: darkMap[s.color] } : s)));
        }
        api.setScale(scale, 2);
        if (scale > 1) {
          host.style.overflow = "hidden";
          api.setViewport({ x: 82, y: 145, width: 240, height: 135 });
          Object.assign(host.querySelector("canvas").style, { left: "0%", top: "0%", width: "100%", height: "100%" });
        } else {
          api.setViewport(null);
        }
        await nextFrame();
        await nextFrame();
      },
      { isDark: dark, scale: zoom },
    );
    const outPath = join(SHOT_DIR, fileName);
    await hostLocator.screenshot({ path: outPath });
    shotPaths.push(outPath);
  }

  const objectPixels = await page.evaluate(
    async ({ pdfBase64, pngBase64, imgSpec, txtSpec }) => {
      const pdfjs = await import("/pdfjs/pdf.mjs");
      pdfjs.GlobalWorkerOptions.workerSrc = "/pdfjs/pdf.worker.mjs";
      await import("/objectdraw.js");
      const decodeB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
      const scale = 1.5;
      const loadingTask = pdfjs.getDocument({ data: decodeB64(pdfBase64) });
      const pdfPage = await (await loadingTask.promise).getPage(1);
      const viewport = pdfPage.getViewport({ scale });
      const makeCanvas = () => {
        const c = document.createElement("canvas");
        c.width = Math.floor(viewport.width);
        c.height = Math.floor(viewport.height);
        const cx = c.getContext("2d", { willReadFrequently: true });
        cx.fillStyle = "#ffffff";
        cx.fillRect(0, 0, c.width, c.height);
        return [c, cx];
      };
      const [pdfCanvas, pdfCtx] = makeCanvas();
      await pdfPage.render({ canvasContext: pdfCtx, viewport }).promise;
      await loadingTask.destroy();

      const [canvas, ctx] = makeCanvas();
      const image = await createImageBitmap(new Blob([decodeB64(pngBase64)], { type: "image/png" }));
      const drawPlaced = (spec, fn) => {
        ctx.save();
        ctx.globalAlpha = spec.opacity;
        ctx.translate((spec.x + spec.width / 2) * scale, (spec.y + spec.height / 2) * scale);
        ctx.rotate((spec.rotation * Math.PI) / 180);
        ctx.scale(scale, scale);
        ctx.translate(-spec.width / 2, -spec.height / 2);
        fn();
        ctx.restore();
      };
      drawPlaced(imgSpec, () => ctx.drawImage(image, 0, 0, imgSpec.width, imgSpec.height));
      const api = window.__SLIDE_INK_OBJECT_DRAW__;
      drawPlaced(txtSpec, () => api.drawTextBoxOn2DContext(ctx, txtSpec, api.layoutTextBox(txtSpec)));

      const classify = (target) => {
        const { width, height } = target;
        const data = target.getContext("2d").getImageData(0, 0, width, height).data;
        const out = { magenta: { count: 0, sumX: 0, sumY: 0 }, cyan: { count: 0, sumX: 0, sumY: 0 } };
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const idx = (y * width + x) * 4;
            const [r, g, b] = [data[idx], data[idx + 1], data[idx + 2]];
            let key = null;
            if (r > 180 && g < 95 && b > 110) key = "magenta";
            else if (r < 90 && g > 110 && b > 140) key = "cyan";
            if (key) {
              out[key].count++;
              out[key].sumX += x;
              out[key].sumY += y;
            }
          }
        }
        for (const k of ["magenta", "cyan"]) {
          out[k].cx = out[k].count > 0 ? out[k].sumX / out[k].count / width : null;
          out[k].cy = out[k].count > 0 ? out[k].sumY / out[k].count / height : null;
        }
        return out;
      };
      return { size: { width: pdfCanvas.width, height: pdfCanvas.height }, pdf: classify(pdfCanvas), canvas: classify(canvas) };
    },
    { pdfBase64: Buffer.from(objectPdfBytes).toString("base64"), pngBase64: OBJECT_PNG_BASE64, imgSpec: objectImgSpec, txtSpec: objectTextSpec },
  );

  console.log("Object export pixel check:", JSON.stringify(objectPixels, null, 2));
  for (const color of ["magenta", "cyan"]) {
    const [pdfB, canB] = [objectPixels.pdf[color], objectPixels.canvas[color]];
    assert.ok(pdfB.count > 60 && canB.count > 60, `Exported PDF is missing ${color} object pixels: ${JSON.stringify(objectPixels)}`);
    const [dx, dy] = [Math.abs(pdfB.cx - canB.cx), Math.abs(pdfB.cy - canB.cy)];
    assert.ok(dx < 0.025 && dy < 0.025, `Exported PDF ${color} object drifted from canvas drawing (dx=${dx.toFixed(4)}, dy=${dy.toFixed(4)})`);
  }

  console.log("ALL PIXEL CHECKS PASSED");
  console.log("Screenshots:", shotPaths);
} finally {
  await harness.close();
  await rm(workDir, { recursive: true, force: true });
}
