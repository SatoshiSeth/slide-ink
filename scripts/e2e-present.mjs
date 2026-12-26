import assert from "node:assert/strict";
import { readFile, utimes, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PDFDocument } from "pdf-lib";
import { buildLabeledPdf, buildPptx } from "./e2e-fixtures.mjs";
import {
  SLIDE1_HOST,
  assertNoLeaks,
  captureThemedSizes,
  collapseSplits,
  deckCall,
  deckMeta,
  dragMouse,
  drawMouseStroke,
  execCommand,
  exitPresent,
  openDeck,
  presentDeck,
  readActivityLog,
  setTheme,
  setViewport,
  takeShot,
  waitGone,
  waitIndicator,
} from "./e2e-page.mjs";
import { findPageWith, poll, readSlideJson, sha256, sha256File, withSession } from "./e2e-setup.mjs";

const SCREENSHOT_DIR = resolve(process.argv[2] ?? ".test-vault/present-screenshots");
const OVERLAY = ".slide-ink-present-overlay";
const OVERLAY_HOST = `${OVERLAY} .slide-ink-present-ink-host`;
const PRESENTER = ".slide-ink-presenter-root";

const dispatchPenStroke = (page, selector, fx = 0.25, fy = 0.4) =>
  page.evaluate(
    ({ sel, xFrac, yFrac }) => {
      const canvas = document.querySelector(`${sel} canvas`);
      if (!canvas) throw new Error(`Missing canvas inside ${sel}`);
      const rect = canvas.getBoundingClientRect();
      const [x0, y0] = [rect.left + rect.width * xFrac, rect.top + rect.height * yFrac];
      const send = (type, x, y, buttons, pressure) =>
        canvas.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId: 77,
            pointerType: "pen",
            isPrimary: true,
            button: 0,
            buttons,
            clientX: x,
            clientY: y,
            pressure,
          }),
        );
      send("pointerdown", x0, y0, 1, 0.6);
      for (let i = 1; i <= 6; i++) send("pointermove", x0 + i * 24, y0 + i * 6, 1, 0.65);
      send("pointerup", x0 + 144, y0 + 36, 0, 0);
    },
    { sel: selector, xFrac: fx, yFrac: fy },
  );

const dispatchTouchSwipe = (page, direction) =>
  page.evaluate((dir) => {
    const overlay = document.querySelector(".slide-ink-present-overlay");
    if (!overlay) throw new Error("Missing presentation overlay for swipe");
    const rect = overlay.getBoundingClientRect();
    const startX = rect.left + rect.width * (dir === "left" ? 0.72 : 0.28);
    const endX = rect.left + rect.width * (dir === "left" ? 0.28 : 0.72);
    const y = rect.top + rect.height * 0.5;
    const mk = (x) => new Touch({ identifier: 11, target: overlay, clientX: x, clientY: y, pageX: x, pageY: y });
    const send = (type, active, changed) =>
      overlay.dispatchEvent(
        new TouchEvent(type, { bubbles: true, cancelable: true, touches: active, targetTouches: active, changedTouches: changed }),
      );
    const [tStart, tMid, tEnd] = [mk(startX), mk((startX + endX) * 0.5), mk(endX)];
    send("touchstart", [tStart], [tStart]);
    send("touchmove", [tMid], [tMid]);
    send("touchend", [], [tEnd]);
  }, direction);

async function measureSlideKeyLatency(page, steps = 8) {
  const samples = [];
  for (let i = 0; i < steps; i++) {
    await page.waitForTimeout(180);
    samples.push(
      await page.evaluate(async () => {
        const overlay = document.querySelector(".slide-ink-present-overlay");
        const target = Number(overlay?.dataset.slide ?? 0) + 1;
        const t0 = performance.now();
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
        await new Promise((done, fail) => {
          const deadline = performance.now() + 3000;
          const tick = () => {
            const c = overlay?.querySelector(".slide-ink-present-pdf-canvas");
            if (Number(overlay?.dataset.slide ?? 0) === target && c && c.width > 0 && c.height > 0) return done();
            if (performance.now() > deadline) return fail(new Error(`Timed out waiting for slide ${target}`));
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
        return Number((performance.now() - t0).toFixed(2));
      }),
    );
  }
  const sorted = samples.slice().sort((a, b) => a - b);
  return {
    samples,
    min: sorted[0] ?? 0,
    median: sorted[Math.floor(sorted.length / 2)] ?? 0,
    p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0,
    max: sorted.at(-1) ?? 0,
  };
}

async function readCanvasRgba(page, selector) {
  const res = await page.evaluate((sel) => {
    const c = document.querySelector(sel);
    const ctx = c instanceof HTMLCanvasElement && c.width > 0 && c.height > 0 ? c.getContext("2d") : null;
    if (!ctx) return null;
    const bytes = new Uint8Array(ctx.getImageData(0, 0, c.width, c.height).data.buffer);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { width: c.width, height: c.height, b64: btoa(binary) };
  }, selector);
  return res ? { width: res.width, height: res.height, data: Buffer.from(res.b64, "base64") } : null;
}

function diffCanvases(a, b, { compositeWhite = false, tol = 2 } = {}) {
  const [w, h] = [Math.min(a.width, b.width), Math.min(a.height, b.height)];
  const comp = (c, alpha) => (compositeWhite ? Math.round((c * alpha + 255 * (255 - alpha)) / 255) : c);
  let [diffPixels, nonEmpty, maxDiff] = [0, 0, 0];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [pi, ai] = [(y * a.width + x) * 4, (y * b.width + x) * 4];
      const [pA, aA] = [a.data[pi + 3], b.data[ai + 3]];
      if (pA > 10) nonEmpty++;
      const d = Math.max(
        Math.abs(comp(a.data[pi], pA) - comp(b.data[ai], aA)),
        Math.abs(comp(a.data[pi + 1], pA) - comp(b.data[ai + 1], aA)),
        Math.abs(comp(a.data[pi + 2], pA) - comp(b.data[ai + 2], aA)),
        Math.abs(pA - aA),
      );
      if (d > maxDiff) maxDiff = d;
      if (d > tol) diffPixels++;
    }
  }
  return { diffPixels, nonEmpty, maxDiff };
}

const readJsonRetry = (p) => poll(() => readSlideJson(p), { timeoutMs: 5000, intervalMs: 50, label: p });

withSession(
  "present",
  async ({ browser, page, vaultDir, pdfBytes, deckId }) => {
    const screenshots = [];
    const wait = (ms) => page.waitForTimeout(ms);
    const waitSel = (sel, timeout = 10000) => page.waitForSelector(sel, { timeout });
    const present = (mode, waitSelArg) =>
      presentDeck(page, { preferredMode: mode, disableNativeFullscreen: true }, waitSelArg);
    const barClick = (action) => page.click(`.slide-ink-present-bar [data-present-action="${action}"]`);
    const overlaySlide = () => page.locator(OVERLAY).getAttribute("data-slide");
    const notesText = async () => ((await page.locator('[data-role="speaker-notes"]').textContent()) ?? "").trim();
    const bodyText = (p) => p.evaluate(() => document.body.innerText || "");
    const slideJson = (id, n) =>
      readJsonRetry(resolve(vaultDir, "Slide Ink", id, `slide-${String(n).padStart(4, "0")}.json`));
    const waitDataset = (p, sel, key, val) =>
      p.waitForFunction(({ s, k, v }) => document.querySelector(s)?.dataset[k] === v, { s: sel, k: key, v: val }, { timeout: 5000 });
    const presentDuring = async ({ action, waitMs = 250, staysMsg, strokePos = [0.3, 0.3], beforeStroke, waitExitFn }) => {
      await present("single", OVERLAY);
      await action();
      await wait(waitMs);
      if (staysMsg) assert.equal(await page.locator(OVERLAY).count(), 1, staysMsg);
      if (beforeStroke) await beforeStroke();
      await dispatchPenStroke(page, OVERLAY_HOST, ...strokePos);
      await wait(200);
      if (waitExitFn) {
        await page.keyboard.press("Escape");
        await page.waitForFunction(waitExitFn, undefined, { timeout: 8000 });
      } else {
        await exitPresent(page, OVERLAY);
      }
    };

    await page.evaluate(() => {
      const nodeRequire = window.require;
      const remote = nodeRequire("@electron/remote");
      const primary = remote.screen.getPrimaryDisplay();
      const screen = { getAllDisplays: () => [primary], getPrimaryDisplay: () => primary, on: () => undefined, removeListener: () => undefined };
      const proxy = new Proxy(remote, { get: (target, key) => (key === "screen" ? screen : target[key]) });
      window.require = (id) => (id === "@electron/remote" ? proxy : nodeRequire(id));
    });
    await setViewport(page, 1366, 1024);
    await collapseSplits(page);
    await openDeck(page, "Deck60.pdf");
    await waitSel('[data-action="present-deck"]');
    await waitSel('[data-action="export-deck"]');

    await setViewport(page, 376, 812, 250);
    const headerBoxes = await page.evaluate(() => {
      const rect = (sel) => {
        const r = document.querySelector(sel)?.getBoundingClientRect();
        return r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } : null;
      };
      return {
        present: rect('[data-action="present-deck"]'),
        exportBtn: rect('[data-action="export-deck"]'),
        report: rect('[data-action="report-feedback"]'),
        viewportW: window.innerWidth,
      };
    });
    assert.ok(headerBoxes.present && headerBoxes.exportBtn, "Header actions should be visible at 376px");
    assert.ok(
      headerBoxes.present.right <= headerBoxes.exportBtn.left + 1 ||
        headerBoxes.exportBtn.right <= headerBoxes.present.left + 1,
      `Present and Export header buttons must not overlap at 376px: ${JSON.stringify(headerBoxes)}`,
    );
    assert.ok(
      headerBoxes.present.left >= 0 &&
        headerBoxes.exportBtn.left >= 0 &&
        headerBoxes.present.right <= headerBoxes.viewportW + 1 &&
        headerBoxes.exportBtn.right <= headerBoxes.viewportW + 1,
      `Header buttons must stay within 376px viewport: ${JSON.stringify(headerBoxes)}`,
    );

    screenshots.push(
      ...(await captureThemedSizes(page, SCREENSHOT_DIR, {
        sizes: [[376, 812]],
        nameFor: (t) => `deck-header-${t}-376x812.png`,
        waitMs: 0,
      })),
    );

    await setTheme(page, "light", 200);
    await setViewport(page, 1366, 1024, 250);

    await page.keyboard.press("PageDown");
    await wait(120);
    await page.keyboard.press("PageDown");
    await waitIndicator(page, "3 / 60");

    assert.equal((await deckMeta(page)).isPresenting, false);
    await execCommand(page, "slide-ink:present-deck");
    await waitSel(`${OVERLAY}[data-slide="3"]`);
    await page.waitForFunction(
      () => {
        const c = document.querySelector(".slide-ink-present-overlay .slide-ink-present-pdf-canvas");
        return Boolean(c && c.width > 0 && c.height > 0);
      },
      undefined,
      { timeout: 10000 },
    );
    assert.equal((await deckMeta(page)).isPresenting, true, "DeckView.isPresenting() must be true while presenting");

    const latency = await measureSlideKeyLatency(page, 8);
    assert.equal(await overlaySlide(), "11", "8 ArrowRight steps from slide 3 should reach slide 11");

    for (const [key, expected] of [
      ["ArrowLeft", "10"],
      ["PageDown", "11"],
      ["PageUp", "10"],
      ["Space", "11"],
      ["Home", "1"],
      ["End", "60"],
    ]) {
      await page.keyboard.press(key);
      assert.equal(await overlaySlide(), expected);
    }

    await page.mouse.move(400, 400);
    await barClick("prev");
    assert.equal(await overlaySlide(), "59");
    await barClick("next");
    assert.equal(await overlaySlide(), "60");

    await dispatchTouchSwipe(page, "right");
    assert.equal(await overlaySlide(), "59", "Swipe right should move to previous slide");
    await dispatchTouchSwipe(page, "left");
    assert.equal(await overlaySlide(), "60", "Swipe left should move to next slide");

    for (const k of ["2", "5", "Enter"]) await page.keyboard.press(k);
    assert.equal(await overlaySlide(), "25", "Number jump 25 + Enter should jump to slide 25");

    for (const [key, expected] of [["b", "true"], [".", "false"]]) {
      await page.keyboard.press(key);
      assert.equal(await page.locator(OVERLAY).getAttribute("data-black-screen"), expected);
    }

    await page.keyboard.press("Meta+p");
    await wait(150);
    assert.equal(await page.locator(".prompt").count(), 0, "Obsidian command palette shortcut must be swallowed while presenting");

    await dispatchPenStroke(page, OVERLAY_HOST);
    await wait(600);
    assert.equal(await overlaySlide(), "25", "Pencil stroke must not change the slide");

    await page.mouse.move(500, 500);
    await barClick("pen");
    await barClick("pen");
    await waitSel(".slide-ink-present-style-popover", 5000);
    await page.click('.slide-ink-present-style-popover [data-pen-preset="1"]');
    const opCtrl = page.locator('.slide-ink-present-style-popover [data-control="opacity"]');
    await opCtrl.fill("65");
    await opCtrl.dispatchEvent("input");
    await barClick("pen");

    await drawMouseStroke(page, OVERLAY_HOST, { relX0: 0.76, relY0: 0.32, relX1: 0.94, relY1: 0.44 });
    await wait(150);
    await barClick("pencil");
    await drawMouseStroke(page, OVERLAY_HOST, { relX0: 0.45, relY0: 0.55, relX1: 0.63, relY1: 0.67 });
    await wait(150);
    assert.equal(await overlaySlide(), "25", "Mouse ink stroke near right edge must not change the slide");

    const penSettingsAfter = await page.evaluate(() => {
      const s = window.app.plugins.plugins["slide-ink"].getSettings();
      return { selectedPenIndex: s.selectedPenIndex, pen1Opacity: s.penPresets[1].opacity, activeTool: s.activeTool };
    });
    assert.deepEqual(penSettingsAfter, { selectedPenIndex: 1, pen1Opacity: 0.65, activeTool: "pencil" });

    const getPresentStrokes = (slide) =>
      page.evaluate(
        (s) => window.app.plugins.plugins["slide-ink"].getActivePresentation()?.deck?.slideInks?.get(s)?.strokes?.length ?? 0,
        slide,
      );
    assert.equal(await getPresentStrokes(25), 3, "Expected 3 strokes (Pen + Pen2 + Pencil) on slide 25");

    await page.keyboard.press("l");
    assert.equal(await page.locator(OVERLAY).getAttribute("data-present-tool"), "laser");
    const frameBox = await page.locator(".slide-ink-present-slide-frame").boundingBox();
    assert.ok(frameBox, "Expected slide frame box for laser");
    await dragMouse(
      page,
      frameBox.x + frameBox.width * 0.35,
      frameBox.y + frameBox.height * 0.4,
      frameBox.x + frameBox.width * 0.55,
      frameBox.y + frameBox.height * 0.5,
      { steps: 1, waitMs: 60 },
    );
    const laserRendered = await page.evaluate(() => {
      const c = document.querySelector('.slide-ink-present-overlay [data-role="laser-overlay"]');
      const data =
        c instanceof HTMLCanvasElement && c.width > 0 && c.height > 0
          ? c.getContext("2d")?.getImageData(0, 0, c.width, c.height).data
          : null;
      if (!data) return false;
      for (let i = 3; i < data.length; i += 16) if (data[i] > 10) return true;
      return false;
    });
    assert.equal(laserRendered, true, "Laser canvas should paint red dot and trail");
    assert.equal(await getPresentStrokes(25), 3, "Laser must leave zero ink strokes");
    await page.keyboard.press("l");

    const cacheSize = await page.evaluate(
      () => window.app.plugins.plugins["slide-ink"].getActivePresentation()?.slideCache?.getCacheSize?.() ?? 0,
    );
    assert.ok(cacheSize > 0 && cacheSize <= 3, `Expected at most 3 cached full-size slides, got ${cacheSize}`);

    screenshots.push(
      ...(await captureThemedSizes(page, SCREENSHOT_DIR, {
        sizes: [[1366, 1024], [951, 669], [376, 812]],
        nameFor: (t, w, h) => `single-${t}-${w}x${h}.png`,
        waitMs: 150,
        afterResize: async (w, h) => {
          await wait(300);
          await page.evaluate(() => {
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
          });
          await page.mouse.move(Math.round(w * 0.5), Math.round(h * 0.5));
        },
      })),
    );

    await setViewport(page, 1366, 1024);
    await page.mouse.move(600, 500);
    await barClick("overview");
    await waitSel(".slide-ink-overview", 5000);
    await page.mouse.move(10, 10);
    await wait(500);
    const overviewStats = await page.evaluate(() => ({
      cards: document.querySelectorAll(".slide-ink-overview-card").length,
      loaded: document.querySelectorAll(".slide-ink-overview-card.is-loaded").length,
    }));
    assert.equal(overviewStats.cards, 60, "Overview should list all 60 slides");
    assert.ok(overviewStats.loaded > 0 && overviewStats.loaded < 60, `Overview should render lazily, got ${overviewStats.loaded}`);

    for (const theme of ["light", "dark"]) {
      await setTheme(page, theme, 200);
      await takeShot(page, SCREENSHOT_DIR, `overview-${theme}.png`, screenshots);
    }

    await page.click('[data-overview-slide="13"]');
    await waitGone(page, ".slide-ink-overview");
    assert.equal(await overlaySlide(), "13");
    await exitPresent(page, OVERLAY);
    await waitIndicator(page, "13 / 60", { timeout: 8000 });

    const slide25Data = await slideJson(deckId, 25);
    assert.equal(slide25Data.strokes.length, 3, "Ink written while presenting must be saved to slide-0025.json");
    assert.equal((await deckMeta(page, { slideKey: 25 })).strokes, 3, "DeckView must hold the ink written while presenting");

    const SECRET_NOTE = "SECRET_PRESENTER_NOTE_DO_NOT_LEAK";
    const pagesBefore = browser.contexts()[0].pages().length;
    await page.evaluate((secretText) => {
      const plugin = window.app.plugins.plugins["slide-ink"];
      const { view } = window.app.workspace.getLeavesOfType("slide-ink-deck")[0];
      plugin.presentDeckView(view, {
        preferredMode: "dual",
        disableNativeFullscreen: true,
        notes: { hasNotes: () => true, getNotes: (slide) => (slide === 13 ? secretText : null) },
      });
    }, SECRET_NOTE);
    await waitSel(`${PRESENTER}[data-slide="13"]`);
    const audiencePage = await findPageWith(browser, '[data-present-role="audience"]', 10000);
    assert.ok(browser.contexts()[0].pages().length > pagesBefore, "Audience popout page should open");
    await setViewport(audiencePage, 1280, 720, 250);
    await audiencePage.waitForFunction(
      () => {
        const el = document.querySelector('[data-present-role="audience"]');
        const c = el?.querySelector(".slide-ink-present-pdf-canvas");
        return el?.dataset.slide === "13" && Boolean(c && c.width > 0);
      },
      undefined,
      { timeout: 10000 },
    );

    assert.equal(await notesText(), SECRET_NOTE);
    assert.equal((await bodyText(audiencePage)).includes(SECRET_NOTE), false, "Audience window must never contain speaker notes text");

    await page.evaluate(() => {
      const ctrl = window.app.plugins.plugins["slide-ink"].getActivePresentation();
      const strokes = [
        {
          id: "000000001-pxpen001",
          tool: "pen",
          color: "#dc2626",
          width: 7,
          pressure: false,
          opacity: 0.55,
          points: [120, 140, 0.5, 0, 420, 140, 0.5, 20],
        },
        {
          id: "000000002-pxhl0002",
          tool: "highlighter",
          color: "#facc15",
          width: 24,
          pressure: false,
          opacity: 0.34,
          points: [260, 80, 0.5, 0, 260, 260, 0.5, 20],
        },
        {
          id: "000000003-pxpenc03",
          tool: "pencil",
          color: "#2c2c2e",
          width: 9,
          pressure: true,
          opacity: 0.9,
          points: [140, 240, 0.4, 0, 260, 250, 0.7, 16, 420, 230, 0.5, 32],
        },
      ];
      ctrl.handleInkChange(13, { added: strokes, removed: [] });
      ctrl.inkStage.setStrokes(13, ctrl.deck.slideInks.get(13).strokes);
    });
    await wait(200);

    const presFrameInfo = await page.evaluate(() => {
      const r = document.querySelector(".slide-ink-presenter-root .slide-ink-present-slide-frame").getBoundingClientRect();
      return { cssW: Math.round(r.width), cssH: Math.round(r.height) };
    });
    await setViewport(audiencePage, presFrameInfo.cssW, presFrameInfo.cssH + 4, 200);
    const audDeltaW = await audiencePage.evaluate((targetW) => {
      const r = document.querySelector('[data-present-role="audience"] .slide-ink-present-stage').getBoundingClientRect();
      return Math.round(targetW - r.width);
    }, presFrameInfo.cssW);
    if (audDeltaW !== 0) await setViewport(audiencePage, presFrameInfo.cssW + audDeltaW, presFrameInfo.cssH + audDeltaW + 8, 250);

    const [presDry, audDry] = await Promise.all([
      readCanvasRgba(page, `${PRESENTER} .slide-ink-present-ink-host canvas`),
      readCanvasRgba(audiencePage, '[data-role="audience-ink"] canvas'),
    ]);
    assert.ok(presDry && audDry, "Both presenter and audience ink canvases must exist");
    assert.ok(
      Math.abs(audDry.width - presDry.width) <= 2 && Math.abs(audDry.height - presDry.height) <= 2,
      `Audience (${audDry.width}x${audDry.height}) and presenter (${presDry.width}x${presDry.height}) ink canvas dimensions should match`,
    );
    const dryCmp = diffCanvases(presDry, audDry, { tol: 2 });
    assert.ok(dryCmp.nonEmpty > 500, `Expected visible ink pixels, got ${dryCmp.nonEmpty}`);
    assert.ok(
      audDry.width === presDry.width && audDry.height === presDry.height
        ? dryCmp.diffPixels === 0
        : dryCmp.diffPixels / Math.max(1, dryCmp.nonEmpty) < 0.01,
      `Presenter and audience dry ink pixels must match (diffs=${dryCmp.diffPixels}, nonEmpty=${dryCmp.nonEmpty}, dims=${presDry.width}x${presDry.height} vs ${audDry.width}x${audDry.height})`,
    );

    await page.click('.slide-ink-presenter-header [data-present-action="pencil"]');
    const presBox = await page.locator(`${PRESENTER} .slide-ink-present-ink-host`).boundingBox();
    assert.ok(presBox);
    await page.mouse.move(presBox.x + presBox.width * 0.2, presBox.y + presBox.height * 0.72);
    await page.mouse.down();
    await page.mouse.move(presBox.x + presBox.width * 0.65, presBox.y + presBox.height * 0.76, { steps: 8 });
    await wait(1200);
    const [presLive, audLive] = await Promise.all([
      readCanvasRgba(page, `${PRESENTER} .slide-ink-present-ink-host canvas`),
      readCanvasRgba(audiencePage, '[data-role="audience-live-ink"]'),
    ]);
    assert.ok(presLive && audLive, "Live mirror canvas must be active during writing");
    const liveCmp = diffCanvases(presLive, audLive, { compositeWhite: true, tol: 6 });
    assert.ok(liveCmp.nonEmpty > dryCmp.nonEmpty, "Wet pencil stroke must add live ink pixels");
    assert.equal(
      liveCmp.diffPixels,
      0,
      `Live wet ink on audience mirror must match presenter (diffs=${liveCmp.diffPixels}, maxDiff=${liveCmp.maxDiff}, nonEmpty=${liveCmp.nonEmpty})`,
    );
    await page.mouse.up();
    await wait(150);

    await setViewport(audiencePage, 1280, 720, 250);
    for (const theme of ["light", "dark"]) {
      await setTheme(page, theme, 250);
      await takeShot(page, SCREENSHOT_DIR, `presenter-${theme}.png`, screenshots);
      await audiencePage.evaluate((t) => {
        document.body.classList.toggle("theme-dark", t === "dark");
        document.body.classList.toggle("theme-light", t !== "dark");
      }, theme);
      await audiencePage.waitForTimeout(150);
      await takeShot(audiencePage, SCREENSHOT_DIR, `audience-${theme}.png`, screenshots);
    }

    await page.keyboard.press("ArrowRight");
    await waitDataset(audiencePage, '[data-present-role="audience"]', "slide", "14");
    for (const expected of ["true", "false"]) {
      await page.keyboard.press("b");
      await waitDataset(audiencePage, '[data-present-role="audience"]', "blackScreen", expected);
    }
    await page.click('[data-present-action="timer-toggle"]');
    await page.click('[data-present-action="timer-reset"]');
    assert.equal((await page.locator('[data-role="presenter-timer"]').textContent())?.trim(), "00:00");
    await exitPresent(page, PRESENTER);

    await present("dual", PRESENTER);
    assert.equal(await notesText(), "No notes for this deck");
    await exitPresent(page, PRESENTER);

    await presentDuring({
      action: async () => {
        const docPlusOne = await PDFDocument.load(pdfBytes);
        docPlusOne.addPage([720, 450]);
        await writeFile(resolve(vaultDir, "Deck60.pdf"), await docPlusOne.save());
        await wait(500);
        await deckCall(page, "reloadOpenPdfIfChanged");
      },
      waitMs: 300,
      staysMsg: "Rewriting PDF on disk while presenting must not tear down active presentation",
      strokePos: [0.3, 0.3],
    });

    const modalBtn = page.locator(".modal-container button", { hasText: /Keep|Carry/i }).first();
    if (await modalBtn.waitFor({ state: "visible", timeout: 4000 }).then(() => true).catch(() => false)) {
      await modalBtn.click();
    }
    await waitIndicator(page, "/ 61", { suffix: true, timeout: 12000 });

    const { deckId: renamedDeckId, currentSlide: renameSlide } = await deckMeta(page);
    await presentDuring({
      action: () =>
        page.evaluate(async () => {
          const file = window.app.vault.getAbstractFileByPath("Deck60.pdf");
          if (file) await window.app.fileManager.renameFile(file, "Deck60-Renamed.pdf");
        }),
      waitMs: 200,
      strokePos: [0.35, 0.45],
    });
    assert.ok((await slideJson(renamedDeckId, renameSlide)).strokes.length >= 1, "Ink must still save after renaming deck while presenting");

    const restarted = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["slide-ink"];
      const { view } = window.app.workspace.getLeavesOfType("slide-ink-deck")[0];
      const opts = { preferredMode: "single", disableNativeFullscreen: true };
      plugin.presentDeckView(view, opts);
      const first = plugin.getActivePresentation();
      const ended = first.exit();
      plugin.presentDeckView(view, opts);
      await ended;
      await new Promise((done) => setTimeout(done, 200));
      const second = plugin.getActivePresentation();
      const result = Boolean(second && second !== first && document.querySelector(".slide-ink-present-overlay"));
      await second?.exit();
      return result;
    });
    assert.equal(restarted, true, "Presenting again while the last session is still closing must work");

    const closeStartSlide = (await deckMeta(page)).currentSlide;
    await presentDuring({
      action: () =>
        page.evaluate(() => {
          window.app.workspace.getLeavesOfType("slide-ink-deck")[0].detach();
          const ctrl = window.app.plugins.plugins["slide-ink"].getActivePresentation();
          ctrl.syncSlideDisplay();
          ctrl.syncSlideDisplay();
        }),
      waitMs: 250,
      staysMsg: "Closing DeckView while presenting must keep presentation running",
      beforeStroke: () => page.keyboard.press("ArrowRight"),
      strokePos: [0.3, 0.5],
    });
    assert.ok((await slideJson(renamedDeckId, closeStartSlide + 1)).strokes.length >= 1, "Ink written after DeckView closed while presenting must still be saved");
    const countAnnots = async () =>
      (await PDFDocument.load(await readFile(resolve(vaultDir, "Deck60-Renamed.pdf"))))
        .getPage(closeStartSlide)
        .node.Annots()?.size() ?? 0;
    await poll(async () => (await countAnnots()) >= 1, { timeoutMs: 8000, label: "PDF annotation" }).catch(() => undefined);
    assert.ok((await countAnnots()) >= 1, "Ink written after DeckView closed while presenting must reach the PDF");

    const delDoc = await PDFDocument.create();
    delDoc.addPage([720, 450]);
    delDoc.addPage([720, 450]);
    await page.evaluate(async (b64) => {
      const arr = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const created = await window.app.vault.createBinary("DeleteMe.pdf", arr.buffer);
      await window.app.plugins.plugins["slide-ink"].openFileInSlideInk(created, false);
    }, Buffer.from(await delDoc.save()).toString("base64"));
    await waitSel(SLIDE1_HOST, 15000);
    const deleteDeckId = (await deckMeta(page)).deckId;
    await presentDuring({
      action: () =>
        page.evaluate(async () => {
          const file = window.app.vault.getAbstractFileByPath("DeleteMe.pdf");
          if (file) await window.app.vault.delete(file);
        }),
      waitMs: 300,
      staysMsg: "Deleting deck file while presenting must keep loaded slides visible",
      strokePos: [0.4, 0.4],
      waitExitFn: () =>
        !document.querySelector(".slide-ink-present-overlay") &&
        window.app.plugins.plugins["slide-ink"].getActivePresentation() === null,
    });
    assert.ok((await slideJson(deleteDeckId, 1)).strokes.length >= 1, "Ink written after deleting deck file while presenting must still be saved");

    const PPTX_NOTE_1_TOKEN = "PPTX_NOTE_SLIDE_1_SECRET";
    const PPTX_HIDDEN_TOKEN = "HIDDEN_SLIDE_NOTE_MUST_NOT_APPEAR";
    const PPTX_NOTE_3_TOKEN = "PPTX_NOTE_SLIDE_3_CLOSING";
    const longSlide1Paragraphs = [
      `${PPTX_NOTE_1_TOKEN}: Welcome everyone to the architecture walkthrough.\nPause for three seconds after introducing the title.`,
      "Remind the audience that every diagram on this slide reflects measured numbers from the quarterly benchmark run rather than projected targets.",
      "Walk through the ingestion pipeline from left to right, pointing out why selective decompression keeps memory flat on large decks.",
      "Highlight the difference between single-screen mirroring and dual-display presenter consoles on macOS.",
      "Call out the privacy boundary: audience windows receive only slide number, ink strokes, laser trail, and black screen state.",
      "Mention the live ink workflow with Apple Pencil and explain how strokes wait until the end of the talk before writing into the PDF.",
      "Transition cue: check the timer at the top left, keep this opening under three minutes, and preview slide two on the right.",
      "Extra detail for Q&A: if asked about hidden slides, explain that LibreOffice omits hidden slides when producing the converted PDF, so speaker notes follow the exact same visible-slide mapping.",
      "Final reminder before advancing: ask whether the back row can read the axis labels clearly.",
    ];
    const pptxBytes = buildPptx([
      { fileName: "slide3.xml", rId: "rId2", sldId: 256, notesFile: "notesSlide3.xml", notesParagraphs: longSlide1Paragraphs, includeNotesExtras: true },
      { fileName: "slide1.xml", rId: "rId3", sldId: 257, hidden: true, notesFile: "notesSlide1.xml", notesParagraphs: [PPTX_HIDDEN_TOKEN], includeNotesExtras: true },
      { fileName: "slide4.xml", rId: "rId4", sldId: 258 },
      {
        fileName: "slide2.xml",
        rId: "rId5",
        sldId: 259,
        notesFile: "notesSlide2.xml",
        notesParagraphs: [`${PPTX_NOTE_3_TOKEN}: Wrap up with Q & A <"live">`, "Thank the audience and share the repository link."],
        includeNotesExtras: true,
      },
    ]);
    const pptxShaBefore = sha256(pptxBytes);
    const talkPdfBytes = await buildLabeledPdf(["Opening Architecture", "Pipeline Overview", "Summary and Questions"], {
      height: 405,
      subtitleFn: (i, n) => `Converted PowerPoint slide ${i + 1} of ${n}`,
    });

    const [pptxAbsPath, talkPdfAbsPath] = [resolve(vaultDir, "TalkNotes.pptx"), resolve(vaultDir, "TalkNotes.pptx.pdf")];
    await writeFile(pptxAbsPath, pptxBytes);
    await writeFile(talkPdfAbsPath, talkPdfBytes);
    const nowSec = Date.now() / 1000;
    await utimes(pptxAbsPath, nowSec - 10, nowSec - 10);
    await utimes(talkPdfAbsPath, nowSec - 2, nowSec - 2);

    await setTheme(page, "light", 200);
    await setViewport(page, 1366, 1024);
    await openDeck(page, "TalkNotes.pptx", { extraPaths: ["TalkNotes.pptx.pdf"] });
    await present("dual", `${PRESENTER}[data-slide="1"]`);
    const pptxAudiencePage = await findPageWith(browser, '[data-present-role="audience"]', 10000);
    await page.waitForFunction(
      (token) => (document.querySelector('[data-role="speaker-notes"]')?.textContent ?? "").includes(token),
      PPTX_NOTE_1_TOKEN,
      { timeout: 10000 },
    );

    const notesSlide1Info = await page.evaluate(() => {
      const notesEl = document.querySelector('[data-role="speaker-notes"]');
      const rect = (sel) => {
        const r = document.querySelector(sel)?.getBoundingClientRect();
        return r ? { width: r.width, height: r.height } : null;
      };
      notesEl.scrollTop = 140;
      return {
        text: notesEl.textContent ?? "",
        fontSize: window.getComputedStyle(notesEl).fontSize,
        dataFontSize: notesEl.dataset.notesFontSize,
        scrollHeight: notesEl.scrollHeight,
        clientHeight: notesEl.clientHeight,
        scrollTopAfterScroll: notesEl.scrollTop,
        decBox: rect('[data-present-action="notes-font-decrease"]'),
        incBox: rect('[data-present-action="notes-font-increase"]'),
      };
    });
    assert.ok(notesSlide1Info.text.includes(PPTX_NOTE_1_TOKEN));
    assert.ok(notesSlide1Info.text.includes("Pause for three seconds after introducing the title."));
    assertNoLeaks(notesSlide1Info.text, ["SLIDE_NUM_99", "HEADER_TEXT_EXCLUDE", "FOOTER_TEXT_EXCLUDE", PPTX_HIDDEN_TOKEN], "Speaker notes");
    assert.ok(
      notesSlide1Info.scrollHeight > notesSlide1Info.clientHeight,
      `Long notes must overflow and scroll (scrollHeight=${notesSlide1Info.scrollHeight}, clientHeight=${notesSlide1Info.clientHeight})`,
    );
    assert.ok(notesSlide1Info.scrollTopAfterScroll > 0, "Notes panel must scroll");
    for (const [box, label] of [[notesSlide1Info.decBox, "A-"], [notesSlide1Info.incBox, "A+"]]) {
      assert.ok(box?.width >= 44 && box?.height >= 44, `${label} button must be at least 44x44px: ${JSON.stringify(box)}`);
    }

    const setNotesScroll = (top) =>
      page.evaluate((v) => {
        const el = document.querySelector('[data-role="speaker-notes"]');
        if (el) el.scrollTop = v;
      }, top);
    await setNotesScroll(0);
    for (const theme of ["light", "dark"]) {
      await setTheme(page, theme, 250);
      await takeShot(page, SCREENSHOT_DIR, `presenter-notes-${theme}.png`, screenshots);
    }
    await setTheme(page, "light", 200);

    const readNotesFont = () =>
      page.evaluate(() => {
        const el = document.querySelector('[data-role="speaker-notes"]');
        return { computed: window.getComputedStyle(el).fontSize, attr: el.dataset.notesFontSize };
      });
    await page.click('[data-present-action="notes-font-increase"]');
    await page.click('[data-present-action="notes-font-increase"]');
    assert.deepEqual(await readNotesFont(), { computed: "20px", attr: "20" });
    assertNoLeaks(await bodyText(pptxAudiencePage), [PPTX_NOTE_1_TOKEN, PPTX_HIDDEN_TOKEN], "Audience slide 1");

    await setNotesScroll(100);
    await page.keyboard.press("ArrowRight");
    await waitSel(`${PRESENTER}[data-slide="2"]`, 5000);
    const slide2NotesInfo = await page.evaluate(() => {
      const el = document.querySelector('[data-role="speaker-notes"]');
      return { text: (el?.textContent ?? "").trim(), scrollTop: el?.scrollTop ?? -1 };
    });
    assert.deepEqual(slide2NotesInfo, { text: "No notes for this slide", scrollTop: 0 });

    await page.keyboard.press("ArrowRight");
    await waitSel(`${PRESENTER}[data-slide="3"]`, 5000);
    const slide3NotesText = await notesText();
    assert.ok(slide3NotesText.includes(PPTX_NOTE_3_TOKEN));
    assert.ok(slide3NotesText.includes('Wrap up with Q & A <"live">'));
    assert.equal(slide3NotesText.includes(PPTX_HIDDEN_TOKEN), false);
    assert.equal((await bodyText(pptxAudiencePage)).includes(PPTX_NOTE_3_TOKEN), false);
    await exitPresent(page, PRESENTER);

    await present("dual", PRESENTER);
    const rememberedFontSize = await readNotesFont();
    assert.equal(rememberedFontSize.attr, "20", "Notes text size must be remembered between talks");
    assert.equal(rememberedFontSize.computed, "20px");
    await page.click('[data-present-action="notes-font-decrease"]');
    assert.equal((await readNotesFont()).attr, "18");
    await exitPresent(page, PRESENTER);

    assertNoLeaks((await readActivityLog(page)).serialized, [PPTX_NOTE_1_TOKEN, PPTX_NOTE_3_TOKEN, PPTX_HIDDEN_TOKEN], "Activity log");
    const pptxShaAfter = await sha256File(pptxAbsPath);
    assert.equal(pptxShaAfter, pptxShaBefore, "Source .pptx file must never be modified");

    const futureSec = Date.now() / 1000 + 30;
    await utimes(pptxAbsPath, futureSec, futureSec);
    await wait(400);
    await present("dual", PRESENTER);
    await wait(400);
    const staleNotesText = await notesText();
    assert.equal(staleNotesText, "No notes for this deck", "Changed .pptx after conversion must show empty notes message");
    await exitPresent(page, PRESENTER);

    console.log(
      JSON.stringify({
        suite: "e2e-present",
        deckId,
        cacheSize,
        keyToVisibleMs: latency,
        overviewStats,
        slide25SavedStrokes: slide25Data.strokes.length,
        audienceSynced: true,
        audienceNotesLeaked: false,
        audienceDryPixelDiffs: dryCmp.diffPixels,
        audienceLivePixelDiffs: liveCmp.diffPixels,
        pptxSpeakerNotes: {
          loadedInBackground: true,
          hiddenSlideSkipped: true,
          notesScrolled: true,
          fontSizeRemembered: rememberedFontSize.attr,
          sourceUnchanged: pptxShaAfter === pptxShaBefore,
          staleSourceIgnored: staleNotesText === "No notes for this deck",
          activityLogLeaked: false,
        },
        lifecycleChecks: {
          postponedReloadTo61: true,
          renameKeptInk: true,
          closeViewKeptInk: true,
          deleteFileKeptInk: true,
        },
        screenshots,
      }),
    );
  },
  { shotDir: SCREENSHOT_DIR },
);
