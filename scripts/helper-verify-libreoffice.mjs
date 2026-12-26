import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildPptx, bundleModule, execFile, parsePpm, runLibreOffice } from "./e2e-fixtures.mjs";
import { sha256File } from "./e2e-setup.mjs";

function analyzeSlideImage({ width, height, pixels }) {
  let [redCount, blueCount] = [0, 0];
  const total = width * height;
  for (let i = 0; i < total; i++) {
    const [r, g, b] = [pixels[i * 3], pixels[i * 3 + 1], pixels[i * 3 + 2]];
    if (r > 180 && g < 80 && b < 80) redCount++;
    if (b > 160 && r < 80 && g < 130) blueCount++;
  }
  return { width, height, redRatio: redCount / total, blueRatio: blueCount / total };
}

function meanAbsDiff(a, b) {
  assert.ok(a.width === b.width && a.height === b.height, `Dimension mismatch: ${a.width}x${a.height} vs ${b.width}x${b.height}`);
  let sum = 0;
  for (let i = 0; i < a.pixels.length; i++) sum += Math.abs(a.pixels[i] - b.pixels[i]);
  return sum / a.pixels.length;
}

const workDir = await mkdtemp(path.join(os.tmpdir(), "slide-ink-lo-verify-"));
const savePngDir = process.env.SLIDE_INK_VERIFY_PNG_DIR || null;

try {
  const { SlideConversionService } = await bundleModule("helper/src/service.ts", path.join(workDir, "service.mjs"));
  const [fixtureDir, vaultDir, genProfile, renderDir] = ["fixtures", "vault", "gen-profile", "renders"].map((d) =>
    path.join(workDir, d),
  );
  await Promise.all([fixtureDir, vaultDir, renderDir].map((d) => mkdir(d, { recursive: true })));

  const basePptx = path.join(fixtureDir, "base.pptx");
  await writeFile(
    basePptx,
    buildPptx(
      [
        { title: "Slide Ink Helper Verification 1", subtitle: "Red banner on slide 1", bannerHex: "D92626", bannerY: 360000, bannerH: 1800000, bodyY: 2700000 },
        { title: "Slide Ink Helper Verification 2", subtitle: "Blue banner on slide 2", bannerHex: "1F5FCC", bannerY: 360000, bannerH: 1800000, bodyY: 2700000 },
      ],
      { fullTheme: true, stored: true },
    ),
  );

  const odpPath = await runLibreOffice(basePptx, "odp", fixtureDir, genProfile);
  const pptPath = await runLibreOffice(basePptx, "ppt", fixtureDir, genProfile);
  const targets = [
    { src: basePptx, rel: `Lecture '1' "Quotes".pptx`, format: "pptx" },
    { src: odpPath, rel: "Sample Deck.odp", format: "odp" },
    { src: pptPath, rel: "講義スライド 2026.ppt", format: "ppt" },
  ];

  const sourceSnapshots = new Map();
  for (const t of targets) {
    const dest = path.join(vaultDir, t.rel);
    await writeFile(dest, await readFile(t.src));
    sourceSnapshots.set(t.rel, { hash: await sha256File(dest), mtimeMs: (await stat(dest)).mtimeMs });
  }

  let persisted;
  const notices = [];
  const service = new SlideConversionService({
    vaultRoot: vaultDir,
    persistence: {
      load: async () => persisted,
      save: async (data) => {
        persisted = structuredClone(data);
      },
    },
    notify: (msg) => notices.push(msg),
    stability: { stabilityIntervalMs: 30, stabilityWindowMs: 80, stabilityTimeoutMs: 5_000, icloudTimeoutMs: 5_000 },
  });

  const outcomes = await service.convertAll(targets.map((t) => t.rel), "auto");
  for (const o of outcomes) {
    assert.equal(o.status, "converted", `Expected converted for ${o.sourcePath}, got ${JSON.stringify(o)}`);
    assert.equal(o.pageCount, 2, `Expected 2 pages for ${o.sourcePath}, got ${o.pageCount}`);
  }

  const rendered = {};
  for (const t of targets) {
    const absSource = path.join(vaultDir, t.rel);
    const before = sourceSnapshots.get(t.rel);
    assert.ok(
      (await sha256File(absSource)) === before.hash && (await stat(absSource)).mtimeMs === before.mtimeMs,
      `Source modified during conversion: ${t.rel}`,
    );
    const absPdf = path.join(vaultDir, `${t.rel}.pdf`);
    const pdfHashBefore = await sha256File(absPdf);
    const future = new Date(Date.now() + 60_000);
    await utimes(absSource, future, future);
    const skipRes = await service.enqueue(t.rel, "auto");
    assert.ok(
      skipRes.status === "skipped" && skipRes.reason === "unchanged-hash",
      `Expected unchanged-hash skip for ${t.rel}, got ${JSON.stringify(skipRes)}`,
    );
    assert.equal(await sha256File(absPdf), pdfHashBefore, `PDF bytes changed on skipped conversion: ${t.rel}`);

    const ppmPrefix = path.join(renderDir, t.format);
    await execFile("pdftoppm", ["-r", "72", absPdf, ppmPrefix]);
    const [slide1, slide2] = [parsePpm(await readFile(`${ppmPrefix}-1.ppm`)), parsePpm(await readFile(`${ppmPrefix}-2.ppm`))];
    const [s1Stats, s2Stats] = [analyzeSlideImage(slide1), analyzeSlideImage(slide2)];
    assert.ok(s1Stats.redRatio >= 0.15 && s1Stats.blueRatio <= 0.02, `Slide 1 visual check failed for ${t.format}: ${JSON.stringify(s1Stats)}`);
    assert.ok(s2Stats.blueRatio >= 0.15 && s2Stats.redRatio <= 0.02, `Slide 2 visual check failed for ${t.format}: ${JSON.stringify(s2Stats)}`);
    rendered[t.format] = { slide1, slide2, s1Stats, s2Stats };
    if (savePngDir) {
      await mkdir(savePngDir, { recursive: true });
      await execFile("pdftoppm", ["-png", "-r", "120", absPdf, path.join(savePngDir, t.format)]);
    }
  }

  const diffs = [
    meanAbsDiff(rendered.pptx.slide1, rendered.odp.slide1),
    meanAbsDiff(rendered.pptx.slide2, rendered.odp.slide2),
    meanAbsDiff(rendered.pptx.slide1, rendered.ppt.slide1),
    meanAbsDiff(rendered.pptx.slide2, rendered.ppt.slide2),
  ];
  assert.ok(
    Math.max(...diffs) <= 15,
    `Visual divergence too high: pptx-odp=(${diffs[0].toFixed(2)}, ${diffs[1].toFixed(2)}), pptx-ppt=(${diffs[2].toFixed(2)}, ${diffs[3].toFixed(2)})`,
  );

  const r3 = (n) => Number(n.toFixed(3));
  const r2 = (n) => Number(n.toFixed(2));
  console.log(
    JSON.stringify(
      {
        ok: true,
        converted: outcomes.map((o) => ({ source: o.sourcePath, pages: o.pageCount })),
        visual: {
          pptxSlide1RedRatio: r3(rendered.pptx.s1Stats.redRatio),
          pptxSlide2BlueRatio: r3(rendered.pptx.s2Stats.blueRatio),
          odpSlide1RedRatio: r3(rendered.odp.s1Stats.redRatio),
          odpSlide2BlueRatio: r3(rendered.odp.s2Stats.blueRatio),
          pptSlide1RedRatio: r3(rendered.ppt.s1Stats.redRatio),
          pptSlide2BlueRatio: r3(rendered.ppt.s2Stats.blueRatio),
          madPptxVsOdp: [r2(diffs[0]), r2(diffs[1])],
          madPptxVsPpt: [r2(diffs[2]), r2(diffs[3])],
        },
        notices,
      },
      null,
      2,
    ),
  );
} finally {
  await rm(workDir, { recursive: true, force: true });
}
