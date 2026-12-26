import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { buildPptx } from "./e2e-fixtures.mjs";
import { SLIDE1_HOST, collapseSplits, openDeck, presentDeck, setTheme } from "./e2e-page.mjs";
import { withSession } from "./e2e-setup.mjs";

const OUT = resolve("docs/pictures");
const [W, H] = [960, 540];
const INK = rgb(0.09, 0.11, 0.15);
const GREEN = rgb(0.1, 0.45, 0.32);
const SLIDES = [
  {
    title: "How plants make food",
    lines: [
      "Light reactions split water and release oxygen",
      "They charge up ATP and NADPH",
      "The Calvin cycle turns carbon dioxide into sugar",
    ],
    notes: [
      "Ask who has grown a plant on a windowsill.",
      "Light reactions come first. Point out where the oxygen comes from.",
      "Draw the arrow from ATP to the Calvin cycle while you explain it.",
      "Two minutes on this slide, then move on to the leaf.",
    ],
  },
  { title: "Inside a leaf", lines: ["Chloroplasts sit near the top", "Stomata let gases in and out"], notes: ["Show the leaf."] },
  { title: "What limits growth", lines: ["Light", "Water", "Temperature"], notes: ["Take questions."] },
];
const GLYPHS = {
  e: [[[0, 5.5], [5, 5], [4.6, 3], [2.6, 2.4], [0.4, 4], [0.4, 7.4], [2.6, 9], [5.4, 8]]],
  n: [[[0, 2.6], [0.3, 6], [0.2, 9]], [[0.2, 5], [2, 2.8], [4, 3], [4.4, 6], [4.6, 9]]],
  r: [[[0, 2.6], [0.3, 6], [0.2, 9]], [[0.2, 5], [1.6, 3], [3.6, 2.8]]],
  g: [[[4.4, 3.2], [2, 2.6], [0.2, 5], [0.8, 8], [3, 8.2], [4.4, 5.6]], [[4.5, 3], [4.6, 9], [3.6, 12.6], [1, 12.4]]],
  y: [[[0, 2.6], [0.8, 6.4], [2.6, 7.6], [4.2, 6]], [[4.6, 2.6], [4.2, 8], [2.6, 12.4], [0.4, 12]]],
  "!": [[[1.2, -1], [1, 2.6], [0.9, 6]], [[0.8, 8.6], [1, 9]]],
};
const smooth = (points, steps = 7) =>
  points.slice(0, -1).flatMap((p1, i) => {
    const [p0, p2] = [points[i - 1] ?? p1, points[i + 1]];
    const p3 = points[i + 2] ?? p2;
    return Array.from({ length: steps }, (_, s) => {
      const t = s / steps;
      return [0, 1].map(
        (a) =>
          0.5 *
          (2 * p1[a] +
            (p2[a] - p0[a]) * t +
            (2 * p0[a] - 5 * p1[a] + 4 * p2[a] - p3[a]) * t * t +
            (3 * p1[a] - p0[a] - 3 * p2[a] + p3[a]) * t * t * t),
      );
    });
  }).concat([points.at(-1)]);

function word(text, x, y, size) {
  let left = x;
  return [...text].flatMap((letter, i) => {
    const start = left;
    left += (letter === "r" ? 5 : 7) * size;
    return GLYPHS[letter].map((stroke) =>
      stroke.map(([px, py]) => [start + px * size, y + (py + Math.sin(i * 2) * 0.4) * size]),
    );
  });
}

const ellipse = (cx, cy, rx, ry) =>
  Array.from({ length: 15 }, (_, i) => {
    const angle = -2.2 + (i / 14) * 6.6;
    const grow = 1 + i * 0.004;
    return [cx + Math.cos(angle) * rx * grow, cy + Math.sin(angle) * ry * grow];
  });

const INK_BY_TOOL = [
  ["highlighter", [[[92, 183], [260, 181], [420, 184], [576, 182]]]],
  ["pen-2", [ellipse(355, 266, 112, 31)]],
  [
    "pen-1",
    [
      [[478, 262], [570, 250], [644, 262], [700, 300]],
      [[678, 294], [702, 304], [708, 278]],
      ...word("energy!", 640, 318, 4.4),
      [[640, 392], [730, 386], [836, 390]],
    ],
  ],
];

async function buildDeck() {
  const doc = await PDFDocument.create();
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const body = await doc.embedFont(StandardFonts.Helvetica);
  for (const { title, lines } of SLIDES) {
    const page = doc.addPage([W, H]);
    page.drawRectangle({ x: 0, y: H - 12, width: W, height: 12, color: GREEN });
    page.drawText(title, { x: 64, y: H - 96, size: 40, font: bold, color: INK });
    lines.forEach((line, i) => {
      const y = H - 190 - i * 84;
      page.drawCircle({ x: 70, y: y + 8, size: 4.5, color: GREEN });
      page.drawText(line, { x: 90, y, size: 24, font: body, color: INK });
    });
  }
  return doc.save();
}

withSession(
  "readme-pictures",
  async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openDeck(page, "Plants.pptx.pdf", { waitTimeoutMs: 20000, settleMs: 1200 });
    await collapseSplits(page);
    await setTheme(page, "light", 800);
    for (const [tool, strokes] of INK_BY_TOOL) {
      await page.click(`[data-tool="${tool}"]`);
      const box = await page.locator(SLIDE1_HOST).boundingBox();
      for (const stroke of strokes) {
        const points = smooth(stroke).map(([x, y]) => [box.x + (x / W) * box.width, box.y + (y / H) * box.height]);
        await page.mouse.move(...points[0]);
        await page.mouse.down();
        for (const point of points) await page.mouse.move(...point);
        await page.mouse.up();
        await page.waitForTimeout(120);
      }
    }
    await page.mouse.move(640, 790);
    await page.waitForTimeout(600);
    await page.screenshot({ path: resolve(OUT, "deck.png") });
    await presentDeck(page, { preferredMode: "dual", disableNativeFullscreen: true }, ".slide-ink-presenter-root");
    await setTheme(page, "dark", 1500);
    await page.screenshot({ path: resolve(OUT, "presenter.png") });
  },
  {
    beforeLaunch: async ({ vaultDir }) => {
      await mkdir(OUT, { recursive: true });
      await writeFile(
        resolve(vaultDir, "Plants.pptx"),
        buildPptx(SLIDES.map(({ title, notes }) => ({ title, notesParagraphs: notes }))),
      );
      await writeFile(resolve(vaultDir, "Plants.pptx.pdf"), await buildDeck());
    },
  },
);
