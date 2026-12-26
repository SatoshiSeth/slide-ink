import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  SLIDE1_CANVAS,
  SLIDE1_HOST,
  closeDecks,
  collapseSplits,
  deckMeta,
  flushDeckSaves,
  interpolateLine,
  measureToolbarFit,
  openDeck,
  penStroke,
  scrollEdge,
  scrollToSlide,
  setTheme,
  setViewport,
  takeShot,
  touchDrag,
} from "./e2e-page.mjs";
import { readSlideJson, waitForSlideJson, withSession } from "./e2e-setup.mjs";

const SHOT_DIR = resolve(".test-vault/screenshots");
const BAR = '[data-testid="selection-action-bar"]';

withSession(
  "select",
  async ({ page, extra: { slide1JsonPath } }) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await page.setViewportSize({ width: 1280, height: 860 });

    await openDeck(page, "Deck60.pdf", { waitSelector: SLIDE1_CANVAS });
    await collapseSplits(page);
    await page.waitForTimeout(350);

    const wait = (ms) => page.waitForTimeout(ms);
    const getBox = async (sel) => {
      const box = await page.locator(sel).first().boundingBox();
      assert.ok(box, `Expected box for ${sel}`);
      return box;
    };
    const getScrollTop = () => page.evaluate(() => document.querySelector(".slide-ink-scroller").scrollTop);
    const barVisible = () => page.locator(BAR).isVisible();
    const waitSlide1 = async (predicate, label) => {
      await flushDeckSaves(page);
      return waitForSlideJson(slide1JsonPath, predicate, label);
    };
    const box = await getBox(SLIDE1_HOST);
    const toClient = (b) => (u, v) => [b.x + u * b.width, b.y + v * b.height];
    const pt = toClient(box);

    await page.keyboard.press("1");
    await wait(80);
    for (const [a, b] of [
      [[0.14, 0.34], [0.14, 0.42]],
      [[0.165, 0.34], [0.165, 0.42]],
      [[0.14, 0.38], [0.165, 0.38]],
      [[0.45, 0.34], [0.45, 0.42]],
      [[0.475, 0.34], [0.475, 0.42]],
    ]) {
      await penStroke(cdp, page, [pt(...a), pt(...b)]);
    }

    const initial = await waitSlide1((d) => d.strokes.length === 5, "5 initial strokes");
    await wait(550);
    const avgX = (list) => list.reduce((acc, s) => acc + s.points[0], 0) / list.length;
    const word1AvgXBefore = avgX(initial.strokes.slice(0, 3));
    const word2AvgXBefore = avgX(initial.strokes.slice(3, 5));

    const scrollBeforeHold = await getScrollTop();
    await touchDrag(cdp, page, interpolateLine(pt(0.15, 0.38), pt(0.27, 0.52), 10), {
      holdStartMs: 580,
      onAfterHold: async () => assert.equal(await barVisible(), false, "Action bar should hide while actively dragging"),
    });
    const scrollDuringDrag = await getScrollTop();
    assert.ok(Math.abs(scrollDuringDrag - scrollBeforeHold) <= 2, `Finger hold-drag must not scroll (before=${scrollBeforeHold}, during=${scrollDuringDrag})`);
    await wait(150);
    assert.equal(await barVisible(), true, "Selection bar must appear after finger lift");

    const afterFingerDrag = await waitSlide1((d) => d.strokes.length === 5 && d.deleted.length >= 3, "finger drag committed");
    const sortedByX = afterFingerDrag.strokes.slice().sort((a, b) => a.points[0] - b.points[0]);
    const word1AvgXAfter = avgX(sortedByX.slice(0, 3));
    const word2AvgXAfter = avgX(sortedByX.slice(3, 5));
    assert.ok(word1AvgXAfter > word1AvgXBefore + 50, `Word 1 should move right (${word1AvgXBefore} -> ${word1AvgXAfter})`);
    assert.ok(Math.abs(word2AvgXAfter - word2AvgXBefore) < 5, `Word 2 must stay put (${word2AvgXBefore} -> ${word2AvgXAfter})`);

    await page.keyboard.press("Escape");
    await wait(100);
    assert.equal(await barVisible(), false, "Escape should clear selection");

    await penStroke(cdp, page, interpolateLine(pt(0.45, 0.38), pt(0.55, 0.48), 8), { holdStartMs: 580, stepMs: 16 });
    const afterPenHold = await waitSlide1((d) => d.strokes.length === 5 && d.deleted.length >= 5, "pen hold move without extra dot");
    assert.equal(afterPenHold.strokes.length, 5, "Pencil hold pickup must not leave a mark");
    assert.equal(await barVisible(), true, "Selection bar must stay after a Pencil drag");

    await page.keyboard.press("Escape");
    await wait(80);
    await penStroke(cdp, page, [pt(0.55, 0.47), pt(0.62, 0.49)], { stepMs: 4 });
    await waitSlide1((d) => d.strokes.length === 6, "quick pen stroke over ink");
    assert.equal(await barVisible(), false, "Quick pen stroke over ink must pick up nothing");

    const [palmPenX, palmPenY] = pt(0.75, 0.3);
    const [palmTouchX, palmTouchY] = pt(0.55, 0.48);
    const sendPen = (type, buttons, force) =>
      cdp.send("Input.dispatchMouseEvent", {
        type,
        x: palmPenX,
        y: palmPenY,
        button: "left",
        buttons,
        clickCount: 1,
        pointerType: "pen",
        force,
      });
    await sendPen("mousePressed", 1, 0.6);
    await touchDrag(cdp, page, [[palmTouchX, palmTouchY]], { id: 7, holdStartMs: 580 });
    await sendPen("mouseReleased", 0, 0);
    await wait(100);
    assert.equal(await barVisible(), false, "Resting palm while Pencil is down must pick up nothing");
    await wait(550);

    const [rawFlickX, rawFlickY] = pt(0.27, 0.52);
    const sb = await page.evaluate(() => {
      const r = document.querySelector(".slide-ink-scroller").getBoundingClientRect();
      return { left: r.left, top: r.top, right: Math.min(r.right, window.innerWidth), bottom: Math.min(r.bottom, window.innerHeight) };
    });
    const flickX = Math.max(sb.left + 20, Math.min(sb.right - 20, rawFlickX));
    const flickY = Math.max(sb.top + 40, Math.min(sb.bottom - 40, rawFlickY));
    const scrollBeforeFlick = await getScrollTop();
    await touchDrag(cdp, page, Array.from({ length: 13 }, (_, i) => [flickX, flickY - i * 18]), { id: 9 });
    await wait(300);
    const scrollAfterFlick = await getScrollTop();
    assert.ok(scrollAfterFlick > scrollBeforeFlick + 20, `Finger flick over ink must still scroll (${scrollBeforeFlick} -> ${scrollAfterFlick})`);
    assert.equal(await barVisible(), false, "Finger flick over ink must not pick up anything");

    const [tfX, tfY] = pt(0.27, 0.52);
    await touchDrag(cdp, page, Array.from({ length: 11 }, (_, i) => [[tfX - 40, tfY + i * 14], [tfX + 40, tfY + i * 14]]), { id: 11 });
    await wait(300);
    const scrollAfterTwoFinger = await getScrollTop();
    assert.ok(scrollAfterTwoFinger < scrollAfterFlick - 20, `Two-finger pan over ink must scroll back (${scrollAfterFlick} -> ${scrollAfterTwoFinger})`);

    await scrollEdge(page, false, 250);

    await page.keyboard.press("s");
    await wait(120);
    assert.equal(await page.locator('[data-tool="select"]').getAttribute("aria-pressed"), "true", "Shortcut S should activate Select tool");

    const freshBox = await getBox(SLIDE1_HOST);
    const ptFresh = toClient(freshBox);
    await penStroke(cdp, page, [ptFresh(0.2, 0.4), ptFresh(0.68, 0.4), ptFresh(0.68, 0.66), ptFresh(0.2, 0.66), ptFresh(0.2, 0.4)], { stepMs: 12 });
    await wait(150);
    assert.equal(await barVisible(), true, "Loop select should show selection action bar");

    const shotDesktopLight = await takeShot(page, SHOT_DIR, "select-desktop-light.png");
    await page.click(`${BAR} [data-action="group"]`);
    await wait(150);
    assert.equal(await page.locator(`${BAR} [data-action="ungroup"]`).count(), 1, "Group button should toggle to Ungroup after grouping");

    await page.click(`${BAR} [data-action="color"]`);
    await wait(150);
    const shotDesktopColorLight = await takeShot(page, SHOT_DIR, "select-desktop-color-light.png");
    await page.click('[data-testid="selection-color-popover"] [data-color="#1d4ed8"]');
    await wait(150);

    await setTheme(page, "dark");
    const shotDesktopDark = await takeShot(page, SHOT_DIR, "select-desktop-dark.png");
    await setTheme(page, "light");

    const afterGroup = await waitSlide1((d) => d.strokes.some((s) => Boolean(s.group) && s.color === "#1d4ed8"), "grouped and recolored strokes");
    const groupedStrokes = afterGroup.strokes.filter((s) => Boolean(s.group));
    const groupCount = groupedStrokes.length;
    assert.ok(groupCount >= 4, `Expected at least 4 grouped strokes, got ${groupCount}`);
    const minGroupX = (d) => Math.min(...d.strokes.filter((s) => Boolean(s.group)).map((s) => s.points[0]));
    const groupMinXBefore = minGroupX(afterGroup);

    await page.keyboard.press("Escape");
    await wait(100);
    const memberClientX = freshBox.x + (groupedStrokes[0].points[0] / 720) * freshBox.width;
    const memberClientY = freshBox.y + (groupedStrokes[0].points[1] / 450) * freshBox.height;
    await touchDrag(cdp, page, Array.from({ length: 9 }, (_, i) => [memberClientX + i * 10, memberClientY + i * 4]), { id: 21, holdStartMs: 580 });
    await wait(150);

    const afterGroupMove = await waitSlide1(
      (d) => d.strokes.filter((s) => Boolean(s.group)).length === groupCount && minGroupX(d) > groupMinXBefore + 30,
      "group moved by holding one member",
    );
    const movedGroupMinX = minGroupX(afterGroupMove);
    assert.ok(movedGroupMinX > groupMinXBefore + 30, "All group members should move together");

    await page.keyboard.press("Shift+ArrowRight");
    await wait(120);
    const afterNudge = await waitSlide1((d) => minGroupX(d) > movedGroupMinX + 8, "Shift+ArrowRight nudge");
    const nudgedMinX = minGroupX(afterNudge);

    await page.click('[data-action="undo"]');
    await wait(150);
    const afterUndoNudge = await waitSlide1((d) => Math.abs(minGroupX(d) - movedGroupMinX) < 3, "undo nudge");
    assert.ok(afterUndoNudge.strokes.length === afterNudge.strokes.length);

    await page.click('[data-action="redo"]');
    await wait(150);
    await waitSlide1((d) => Math.abs(minGroupX(d) - nudgedMinX) < 3, "redo nudge");

    await setViewport(page, 420, 820, 450);
    const phoneBox = await getBox(SLIDE1_HOST);
    const phoneStroke = (await readSlideJson(slide1JsonPath)).strokes.find((s) => Boolean(s.group));
    await page.mouse.click(phoneBox.x + (phoneStroke.points[0] / 720) * phoneBox.width, phoneBox.y + (phoneStroke.points[1] / 450) * phoneBox.height);
    await wait(200);

    const raw376 = await measureToolbarFit(page, { includeBar: true, minSize: 44 });
    const metrics376 = {
      toolbarWidth: raw376.toolbarWidth,
      toolbarOverflow: raw376.scrollWidth > raw376.clientWidth + 1,
      toolbarSingleRow: raw376.singleRow,
      toolbarAll44: raw376.btnMetrics.every((b) => b.w >= 44 && b.h >= 44),
      barVisible: raw376.barVisible,
      barInBounds: raw376.barInBounds,
      barAll44: raw376.barBtns.every((b) => b.w >= 44 && b.h >= 44),
      barWidth: raw376.barWidth,
      tbBtns: raw376.btnMetrics.map(({ id, w, h, top, bottom }) => ({ id, w, h, top, bottom })),
      barBtns: raw376.barBtns.map(({ id, w, h }) => ({ id, w, h })),
    };
    for (const [k, expected, msg] of [
      ["toolbarOverflow", false, `Toolbar overflowed at 376px: ${JSON.stringify(metrics376)}`],
      ["toolbarSingleRow", true, `Toolbar wrapped at 376px: ${JSON.stringify(metrics376)}`],
      ["toolbarAll44", true, `Toolbar buttons < 44px: ${JSON.stringify(metrics376)}`],
      ["barVisible", true, `Action bar not visible at 376px: ${JSON.stringify(metrics376)}`],
      ["barInBounds", true, `Action bar clipped at 376px: ${JSON.stringify(metrics376)}`],
      ["barAll44", true, `Action bar buttons < 44px: ${JSON.stringify(metrics376)}`],
    ]) {
      assert.equal(metrics376[k], expected, msg);
    }

    const shotPhoneLight = await takeShot(page, SHOT_DIR, "select-phone-376-light.png");
    await setTheme(page, "dark");
    const shotPhoneDark = await takeShot(page, SHOT_DIR, "select-phone-376-dark.png");
    await setTheme(page, "light");

    await setViewport(page, 1280, 860, 350);
    await closeDecks(page, { waitMs: 200 });
    await openDeck(page, "Deck60.pdf", { newLeaf: true, waitSelector: SLIDE1_CANVAS, settleMs: 400 });

    const reopenedCheck = await page.evaluate(() => {
      const strokes = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view.slideInks.get(1)?.strokes ?? [];
      const gs = strokes.filter((s) => Boolean(s.group));
      return { total: strokes.length, grouped: gs.length, minX: gs.length ? Math.min(...gs.map((s) => s.points[0])) : -1 };
    });
    assert.equal(reopenedCheck.grouped, groupCount, "Grouped strokes must survive deck reopen");
    assert.ok(Math.abs(reopenedCheck.minX - nudgedMinX) < 3, `Moved ink position must persist after reopen (${reopenedCheck.minX} vs ${nudgedMinX})`);

    await scrollToSlide(page, 3);
    await page.waitForSelector('.slide-ink-slide[data-slide="3"] .slide-ink-ink-host canvas', { timeout: 15000 });
    await page.waitForTimeout(500);

    await page.click('[data-tool="select"]');
    const box3 = await getBox('.slide-ink-slide[data-slide="3"] .slide-ink-ink-host');
    const [s3x, s3y] = [box3.x + (160 / 720) * box3.width, box3.y + (125 / 450) * box3.height];
    await page.mouse.click(s3x, s3y);
    await page.waitForTimeout(150);
    assert.equal(await barVisible(), true, "Selecting stroke on 1,000-stroke slide should show action bar");

    await page.evaluate(() => {
      window.__dragFrameDurations = [];
      const origRaf = window.requestAnimationFrame.bind(window);
      window.__nextFrame = () => new Promise((done) => origRaf(() => done()));
      window.__restoreRaf = () => {
        window.requestAnimationFrame = origRaf;
      };
      window.requestAnimationFrame = (cb) =>
        origRaf((ts) => {
          const t0 = performance.now();
          cb(ts);
          window.__dragFrameDurations.push(performance.now() - t0);
        });
    });

    await page.mouse.move(s3x, s3y);
    await page.mouse.down();
    for (let i = 1; i <= 30; i++) {
      await page.mouse.move(s3x + i * 4, s3y + i * 2);
      await page.evaluate(() => window.__nextFrame());
    }
    await page.mouse.up();
    await page.waitForTimeout(150);

    const dragTimings = await page.evaluate(() => {
      window.__restoreRaf?.();
      const samples = (window.__dragFrameDurations || []).slice(1).sort((a, b) => a - b);
      const pick = (q) => (samples.length ? samples[Math.min(samples.length - 1, Math.floor(samples.length * q))] : 0);
      return { count: samples.length, p50Ms: Number(pick(0.5).toFixed(3)), p95Ms: Number(pick(0.95).toFixed(3)), maxMs: Number((samples.at(-1) ?? 0).toFixed(3)) };
    });
    assert.ok(dragTimings.count >= 10, `Expected >= 10 measured drag frames, got ${dragTimings.count}`);
    assert.ok(dragTimings.p95Ms < 8, `1,000-stroke drag p95 frame time too high: ${JSON.stringify(dragTimings)}`);

    const slide3AfterDrag = await deckMeta(page, { slideKey: 3 });
    assert.equal(slide3AfterDrag.strokes, 1000, "1,000 strokes should remain on slide 3");
    assert.ok(slide3AfterDrag.deleted >= 1, "Dragged stroke on 1,000-stroke slide must have committed a move");

    await page.keyboard.press("Meta+d");
    await page.waitForTimeout(120);
    const afterDup = await deckMeta(page, { slideKey: 3 });
    assert.ok(afterDup.strokes > 1000, `Cmd+D should duplicate selection (${afterDup.strokes})`);

    await page.keyboard.press("Backspace");
    await page.waitForTimeout(120);
    assert.equal((await deckMeta(page, { slideKey: 3 })).strokes, 1000, "Backspace should delete duplicated selection");

    const slideBeforeArrow = await page.locator('[data-role="slide-indicator"]').textContent();
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(180);
    const slideAfterArrow = await page.locator('[data-role="slide-indicator"]').textContent();
    assert.notEqual(slideAfterArrow, slideBeforeArrow, `ArrowDown should advance slide when nothing is selected (${slideBeforeArrow} -> ${slideAfterArrow})`);

    console.log(
      JSON.stringify({
        suite: "e2e-select",
        fingerHoldDrag: true,
        penHoldWithoutMark: true,
        quickPenNoPickup: true,
        palmNoPickup: true,
        fingerFlickScrolls: true,
        twoFingerPanWorks: true,
        loopSelectGroupMove: true,
        undoRedo: true,
        reopenPersists: true,
        metrics376,
        dragTimings1000: dragTimings,
        screenshots: [shotDesktopLight, shotDesktopColorLight, shotDesktopDark, shotPhoneLight, shotPhoneDark],
      }),
    );
  },
  {
    shotDir: SHOT_DIR,
    beforeLaunch: async ({ vaultDir, deckId }) => {
      const inkDir = resolve(vaultDir, "Slide Ink", deckId);
      await mkdir(inkDir, { recursive: true });
      const denseStrokes = Array.from({ length: 1000 }, (_, i) => {
        const sx = 30 + (i % 25) * 26;
        const sy = 25 + Math.floor(i / 25) * 10;
        return {
          id: `${String(100000 + i).padStart(9, "0")}-dense00001`,
          tool: i % 10 === 0 ? "pencil" : "pen",
          color: i % 5 === 0 ? "#1d4ed8" : "#1c1c1e",
          width: 2,
          pressure: false,
          opacity: 1,
          points: Array.from({ length: 6 }, (_, k) => [sx + k * 3.5, sy + (k % 2) * 3, 0.5, k * 8]).flat(),
        };
      });
      await writeFile(
        resolve(inkDir, "slide-0003.json"),
        JSON.stringify({ version: 1, slide: 3, size: { width: 720, height: 450 }, strokes: denseStrokes, deleted: [] }),
      );
      return { slide1JsonPath: resolve(inkDir, "slide-0001.json") };
    },
  },
);
