import assert from "node:assert/strict";
import { resolve } from "node:path";
import {
  collapseSplits,
  deckCall,
  drawMouseStroke,
  measureToolbarFit,
  openDeck,
  scrollToSlide,
  setTheme,
  setViewport,
  takeShot,
} from "./e2e-page.mjs";
import { sleep, withSession } from "./e2e-setup.mjs";

const CANVAS_PIXEL_BUDGET = 48_000_000;
const SHOT_DIR = resolve(".test-vault/screenshots");

const measureCanvasStats = (page) =>
  page.evaluate(() => {
    const canvases = Array.from(document.querySelectorAll(".slide-ink-view canvas"));
    let totalPixels = 0;
    let maxSingleCanvasPixels = 0;
    let nonZeroCanvases = 0;
    for (const c of canvases) {
      const px = c.width * c.height;
      if (px > 0) nonZeroCanvases++;
      totalPixels += px;
      if (px > maxSingleCanvasPixels) maxSingleCanvasPixels = px;
    }
    const inkCanvases = Array.from(document.querySelectorAll(".slide-ink-ink-host canvas"));
    totalPixels += Math.max(0, ...inkCanvases.map((c) => c.width * c.height));
    const tileCanvas = document.querySelector(".slide-ink-pdf-tile-canvas");
    return {
      dpr: window.devicePixelRatio,
      mountedSlides: document.querySelectorAll(".slide-ink-pdf-canvas").length,
      nonZeroCanvases,
      totalPixels,
      maxSingleCanvasPixels,
      tilePixels: tileCanvas ? tileCanvas.width * tileCanvas.height : 0,
      badge: document.querySelector('[data-role="slide-indicator"]')?.textContent?.trim() ?? "",
      heapMb: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
    };
  });

withSession(
  "layouts",
  async ({ page }) => {
    const cdp = await page.context().newCDPSession(page);
    const screenshots = [];
    await page.setViewportSize({ width: 1200, height: 820 });
    const wetSel = '.slide-ink-slide[data-slide="1"] .slide-ink-ink-host canvas:last-of-type';
    await openDeck(page, "Deck60.pdf", { waitSelector: wetSel, settleMs: 600 });

    const strokeOpts = { relX0: 0.2, relY0: 0.55, relX1: 0.65, relY1: 0.55, steps: 10, wave: 24 };
    await page.click('[data-tool="pen-1"]');
    await drawMouseStroke(page, wetSel, strokeOpts);
    await page.click('[data-tool="highlighter"]');
    await drawMouseStroke(page, wetSel, strokeOpts);
    await page.click('[data-tool="pen-0"]');
    await sleep(400);

    await takeShot(page, SHOT_DIR, "light-desktop.png", screenshots);
    await setTheme(page, "dark", 400);
    await takeShot(page, SHOT_DIR, "dark-desktop.png", screenshots);

    await collapseSplits(page);
    await setViewport(page, 420, 820, 500);

    const rawTb = await measureToolbarFit(page);
    const toolbarMetrics = {
      toolbarWidth: rawTb.toolbarWidth,
      toolbarHeight: rawTb.toolbarHeight,
      scrollWidth: rawTb.scrollWidth,
      clientWidth: rawTb.clientWidth,
      singleRow: rawTb.singleRow,
    };
    assert.equal(toolbarMetrics.singleRow, true, "Toolbar buttons must remain on a single row");
    assert.ok(toolbarMetrics.scrollWidth <= toolbarMetrics.clientWidth + 2, `Toolbar overflowed narrow width: ${JSON.stringify(toolbarMetrics)}`);
    await takeShot(page, SHOT_DIR, "narrow-layout.png", screenshots);

    await page.setViewportSize({ width: 1366, height: 1024 });
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1366, height: 1024, deviceScaleFactor: 2, mobile: false });
    await sleep(500);

    const zoomCanvasTotals = {};
    for (const targetZoom of [1, 2, 4]) {
      await page.evaluate((z) => {
        window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view.setZoomCentered(z);
        const scroller = document.querySelector(".slide-ink-scroller");
        if (scroller && z === 4) {
          scroller.scrollLeft = 650;
          scroller.scrollTop = 1050;
        }
      }, targetZoom);
      await sleep(600);
      const stats = await measureCanvasStats(page);
      assert.equal(stats.dpr, 2, "Expected deviceScaleFactor 2");
      assert.ok(stats.totalPixels <= CANVAS_PIXEL_BUDGET, `Canvas pixels at zoom ${targetZoom}x exceeded 48M budget: ${stats.totalPixels}`);
      assert.ok(stats.maxSingleCanvasPixels <= 16_777_216, `Single canvas exceeded 16.77M pixels at zoom ${targetZoom}x: ${stats.maxSingleCanvasPixels}`);
      if (targetZoom === 4) {
        assert.ok(stats.tilePixels > 1_000_000, `Expected sharp visible PDF tile at 4x zoom, got ${stats.tilePixels} px`);
      }
      zoomCanvasTotals[`zoom${targetZoom}x`] = {
        totalPixels: stats.totalPixels,
        maxSingleCanvasPixels: stats.maxSingleCanvasPixels,
        tilePixels: stats.tilePixels,
        nonZeroCanvases: stats.nonZeroCanvases,
      };
    }

    await takeShot(page, SHOT_DIR, "zoom-4x-ipad.png", screenshots);
    await deckCall(page, "setZoomCentered", 1);
    await sleep(400);

    const samples = [];
    for (const targetSlide of [1, 12, 24, 36, 48, 60]) {
      await scrollToSlide(page, targetSlide, 350);
      const stats = await measureCanvasStats(page);
      assert.ok(stats.mountedSlides <= 7, `Too many mounted slides at checkpoint ${targetSlide}: ${stats.mountedSlides}`);
      assert.ok(stats.totalPixels <= CANVAS_PIXEL_BUDGET, `Total canvas pixels exceeded 48M at slide ${targetSlide}: ${stats.totalPixels}`);
      assert.ok(stats.maxSingleCanvasPixels <= 16_777_216, `Single canvas exceeded 16.77M pixels: ${stats.maxSingleCanvasPixels}`);
      samples.push({ slide: targetSlide, ...stats });
    }
    assert.ok(samples.at(-1).badge.endsWith("/ 60"), `Expected slide indicator out of 60, got ${samples.at(-1).badge}`);
    await cdp.send("Emulation.clearDeviceMetricsOverride");

    console.log(
      JSON.stringify({
        suite: "e2e-scroll-layouts",
        toolbarMetrics,
        zoomCanvasTotals,
        maxMountedSlides: Math.max(...samples.map((s) => s.mountedSlides)),
        maxTotalCanvasPixels60Slides: Math.max(...samples.map((s) => s.totalPixels)),
        heapMbRange: [Math.min(...samples.map((s) => s.heapMb ?? 0)), Math.max(...samples.map((s) => s.heapMb ?? 0))],
        screenshots,
      }),
    );
  },
  { shotDir: SHOT_DIR },
);
