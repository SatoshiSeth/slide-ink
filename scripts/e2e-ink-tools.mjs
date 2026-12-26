import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PDFDict, PDFDocument, PDFName } from "pdf-lib";
import {
  SLIDE1_CANVAS,
  SLIDE1_HOST,
  collapseSplits,
  exportDeck,
  measureToolbarFit,
  openDeck,
  openPopover,
  setTheme,
  setViewport,
  takeShot,
} from "./e2e-page.mjs";
import { waitForSlideJson, withSession } from "./e2e-setup.mjs";

const SHOT_DIR = resolve(".test-vault/screenshots");
const waitStrokes = (jsonPath, count) =>
  waitForSlideJson(jsonPath, (d) => d.strokes?.length === count, `${count} strokes in ${jsonPath}`);

async function setOpacitySlider(page, value) {
  await page.locator('.slide-ink-popover [data-control="opacity"]').evaluate((el, v) => {
    el.value = v;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, String(value));
}

withSession(
  "ink-tools",
  async ({ page, vaultDir, deckId }) => {
    const slide1JsonPath = resolve(vaultDir, "Slide Ink", deckId, "slide-0001.json");
    const screenshots = [];
    await page.setViewportSize({ width: 1366, height: 1024 });
    await openDeck(page, "Deck60.pdf", { waitSelector: SLIDE1_CANVAS });
    await collapseSplits(page);
    await page.waitForTimeout(300);

    await page.click('[data-tool="pencil"]');
    assert.equal(await page.locator('[data-tool="pencil"]').getAttribute("aria-pressed"), "true", "Pencil button should activate on click");

    await page.click('[data-tool="pen-0"]');
    await page.keyboard.press("p");
    await page.waitForTimeout(150);
    assert.equal(await page.locator('[data-tool="pencil"]').getAttribute("aria-pressed"), "true", "Shortcut P should select pencil");

    await openPopover(page, '[data-tool="pencil"]');
    await setOpacitySlider(page, 75);
    assert.equal(
      (await page.locator('.slide-ink-popover [data-role="opacity-value"]').textContent())?.trim(),
      "75%",
      "Opacity percentage label should update to 75%",
    );
    assert.equal(
      await page.locator('[data-tool="pencil"] .slide-ink-stroke-sample').getAttribute("data-opacity"),
      "75",
      "Toolbar sample should reflect 75% opacity",
    );

    await takeShot(page, SHOT_DIR, "popover-1366x1024-light.png", screenshots);
    await page.keyboard.press("Escape");

    const box = await page.locator(SLIDE1_HOST).first().boundingBox();
    assert.ok(box, "Expected slide 1 ink host bounding box");

    await page.mouse.move(box.x + 80, box.y + 110);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) await page.mouse.move(box.x + 80 + i * 24, box.y + 110 + Math.sin(i * 0.9) * 14);
    await page.mouse.up();

    const afterPencil = await waitStrokes(slide1JsonPath, 1);
    assert.equal(afterPencil.strokes[0].tool, "pencil");
    assert.equal(afterPencil.strokes[0].opacity, 0.75);

    await page.click('[data-tool="pen-1"]');
    await openPopover(page, '[data-tool="pen-1"]');
    await setOpacitySlider(page, 50);
    await page.keyboard.press("Escape");

    const [lx0, ly0] = [box.x + 100, box.y + 200];
    await page.mouse.move(lx0, ly0);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) {
      await page.mouse.move(lx0 + i * 18, ly0 + Math.sin(i) * 2 + i * 0.35);
      await page.waitForTimeout(10);
    }
    await page.waitForTimeout(600);
    await page.mouse.move(lx0 + 280, ly0 + 4);
    await page.waitForTimeout(80);
    await page.mouse.up();

    const snappedLine = (await waitStrokes(slide1JsonPath, 2)).strokes[1];
    assert.equal(snappedLine.tool, "pen");
    assert.equal(snappedLine.opacity, 0.5);
    assert.equal(snappedLine.pressure, false, "Snapped line must have constant width");
    assert.equal(snappedLine.points.length, 8, "Snapped line should store 2 clean endpoints");
    assert.equal(snappedLine.points[1], snappedLine.points[5], "Near-horizontal line should straighten");

    await page.click('[data-action="undo"]');
    assert.equal((await waitStrokes(slide1JsonPath, 1)).strokes.length, 1, "One undo should remove the snapped shape");

    const [cx, cy, r] = [box.x + 320, box.y + 250, 55];
    await page.mouse.move(cx + r, cy);
    await page.mouse.down();
    for (let i = 1; i <= 28; i++) {
      const a = (i / 28) * Math.PI * 2;
      await page.mouse.move(cx + Math.cos(a) * r, cy + Math.sin(a) * (r * 0.94));
      await page.waitForTimeout(8);
    }
    await page.waitForTimeout(620);
    await page.mouse.up();

    const afterSnapCircle = await waitStrokes(slide1JsonPath, 2);
    assert.equal(afterSnapCircle.strokes[1].pressure, false, "Snapped circle must keep constant width");
    assert.ok(afterSnapCircle.strokes[1].points.length >= 240, "Snapped circle should have clean ring points");

    await writeFile(
      resolve(vaultDir, "Slide Ink", deckId, "slide-0001 2.json"),
      JSON.stringify({
        version: 1,
        slide: 1,
        size: afterSnapCircle.size,
        strokes: [
          { id: "000000001-future001", tool: "fountain", color: "#000000", width: 3, pressure: true, layer: "layer-2", z: 2, futureProp: "keep-intact", points: [40, 40, 0.5, 0, 120, 60, 0.6, 16] },
        ],
        objects: [{ id: "000000001-objkeep01", type: "custom-box", x: 20, y: 20, width: 80, height: 40 }],
        deleted: [],
        futureRootField: { v: 9 },
      }),
    );
    const afterMerge = await waitStrokes(slide1JsonPath, 3);
    assert.ok(
      afterMerge.strokes.some((s) => s.id === "000000001-future001" && s.futureProp === "keep-intact"),
      "Unknown tool stroke and custom field must survive merge",
    );
    assert.equal(afterMerge.objects?.[0]?.id, "000000001-objkeep01");
    assert.deepEqual(afterMerge.futureRootField, { v: 9 });

    const exportedPath = await exportDeck(page, "pdf");
    assert.equal(exportedPath, "Deck60 (ink).pdf");
    const pdfDoc = await PDFDocument.load(await readFile(resolve(vaultDir, exportedPath)));
    assert.ok(
      pdfDoc.getPage(0).node.Resources()?.lookup(PDFName.of("Pattern")) instanceof PDFDict,
      "Exported PDF should include shared pencil pattern",
    );

    await setViewport(page, 551, 1024, 350);
    await openPopover(page, '[data-tool="highlighter"]');
    await takeShot(page, SHOT_DIR, "popover-507x1024-light.png", screenshots);
    await page.keyboard.press("Escape");

    await setTheme(page, "dark");
    await openPopover(page, '[data-tool="pencil"]');
    await takeShot(page, SHOT_DIR, "popover-507x1024-dark.png", screenshots);
    await page.keyboard.press("Escape");
    await setTheme(page, "light");

    for (const toolbarWidth of [476, 332]) {
      await setViewport(page, toolbarWidth + 44, 820, 450);
      const fit = await measureToolbarFit(page);
      assert.deepEqual(
        { width: fit.width, overlap: fit.overlap, clipped: fit.clipped },
        { width: toolbarWidth, overlap: false, clipped: false },
        `Toolbar must fit at ${toolbarWidth}px`,
      );
    }

    await setViewport(page, 420, 820, 450);
    const raw376 = await measureToolbarFit(page, { minSize: 44 });
    const metrics376 = {
      toolbarWidth: raw376.toolbarWidth,
      scrollWidth: raw376.scrollWidth,
      clientWidth: raw376.clientWidth,
      buttonCount: raw376.buttonCount,
      singleRow: raw376.singleRow,
      all44: raw376.btnMetrics.every((m) => m.w >= 44 && m.h >= 44),
      hasSelect: raw376.hasSelect,
      freeForSelect: raw376.freeForSelect,
      btnMetrics: raw376.btnMetrics.map(({ tool, w, h, top, bottom }) => ({ tool, w, h, top, bottom })),
    };
    assert.equal(metrics376.singleRow, true, `Toolbar not single row at 376px: ${JSON.stringify(metrics376)}`);
    assert.equal(metrics376.all44, true, `Toolbar buttons smaller than 44px: ${JSON.stringify(metrics376)}`);
    assert.ok(metrics376.scrollWidth <= metrics376.clientWidth + 1, `Toolbar overflowed at 376px: ${JSON.stringify(metrics376)}`);
    assert.ok(metrics376.freeForSelect >= (metrics376.hasSelect ? 0 : 44), `Not enough room in 376px toolbar: ${JSON.stringify(metrics376)}`);

    await page.click('[data-tool="highlighter"]');
    await page.waitForTimeout(150);
    assert.equal(
      await page.locator('.slide-ink-toolbar [data-tool="pencil"]').count(),
      1,
      "The phone toolbar must keep the pencil after another tool was used",
    );
    await page.click('[data-tool="pencil"]');
    await openPopover(page, '[data-tool="pencil"]');
    await page.click('[data-preset="pen-1"]');
    await page.waitForSelector('.slide-ink-toolbar [data-tool="pen-1"].is-active');
    const popoverFits376 = await page.evaluate(() => {
      const tb = document.querySelector(".slide-ink-toolbar").getBoundingClientRect();
      const pop = document.querySelector(".slide-ink-popover").getBoundingClientRect();
      return pop.left >= tb.left && pop.right <= tb.right + 1;
    });
    assert.equal(popoverFits376, true, "Popover must stay within 376px toolbar bounds");
    await takeShot(page, SHOT_DIR, "popover-376w-light.png", screenshots);
    await setTheme(page, "dark");
    await takeShot(page, SHOT_DIR, "popover-376w-dark.png", screenshots);

    console.log(
      JSON.stringify({
        suite: "e2e-ink-tools",
        pencilSaved: true,
        opacitySaved: true,
        snappedLine: true,
        oneUndoRemovedSnap: true,
        snappedCircle: true,
        unknownPreserved: true,
        pdfPatternExported: true,
        metrics376,
        screenshots,
      }),
    );
  },
  { shotDir: SHOT_DIR },
);
