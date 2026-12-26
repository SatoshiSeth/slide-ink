import assert from "node:assert/strict";
import {
  SLIDE1_CANVAS,
  SLIDE1_HOST,
  drawMouseStroke,
  exitPresent,
  openDeck,
  openPopover,
  presentDeck,
} from "./e2e-page.mjs";
import { findPageWith, poll, withSession } from "./e2e-setup.mjs";

const POPOVER = ".slide-ink-popover";
const OVERLAY = ".slide-ink-present-overlay";

withSession("windows", async ({ page, browser }) => {
  const moveDeck = (toPopout) =>
    page.evaluate((popout) => {
      const { workspace } = window.app;
      const leaf = workspace.getLeavesOfType("slide-ink-deck")[0];
      if (popout) {
        workspace.moveLeafToPopout(leaf);
        return;
      }
      const target = workspace.getMostRecentLeaf(workspace.rootSplit).parent;
      leaf.parent.removeChild(leaf);
      target.insertChild(-1, leaf);
      target.selectTab(leaf);
      workspace.setActiveLeaf(leaf, { focus: true });
    }, toPopout);
  const strokes = () =>
    page.evaluate(() => {
      const { view } = window.app.workspace.getLeavesOfType("slide-ink-deck")[0];
      return view.slideInks.get(1)?.strokes.length ?? 0;
    });
  const inkPixels = (target) =>
    target.evaluate((selector) => {
      const canvas = document.querySelector(selector);
      const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
      let count = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i] > 0) count++;
      return count;
    }, SLIDE1_CANVAS);

  const drawAndCheck = async (target, offsetY, expected, where) => {
    const before = await inkPixels(target);
    await target.click('[data-tool="eraser"]');
    await target.click('[data-tool="pen-1"]');
    await drawMouseStroke(target, SLIDE1_HOST, { offsetY });
    await poll(async () => (await strokes()) === expected, { label: `${expected} strokes ${where}` });
    await poll(async () => (await inkPixels(target)) > before + 100, { label: `new ink shown ${where}` });
    await openPopover(target, '[data-tool="pen-1"]');
    await target.keyboard.press("Escape");
    await poll(async () => (await target.locator(POPOVER).count()) === 0, { label: `Escape ${where}` });
  };
  const presentAndCheck = async (target, where) => {
    await presentDeck(page, { preferredMode: "single", disableNativeFullscreen: true });
    await target.waitForSelector(`${OVERLAY}[data-slide="1"]`, { timeout: 10000 });
    await target.keyboard.press("ArrowRight");
    await target.waitForSelector(`${OVERLAY}[data-slide="2"]`, { timeout: 5000 });
    assert.equal(await target.locator(OVERLAY).count(), 1, `One slide show ${where}`);
    await exitPresent(target);
  };

  await openDeck(page, "Deck60.pdf", { settleMs: 400 });
  await drawAndCheck(page, 90, 1, "in the main window");

  await moveDeck(true);
  const popout = await findPageWith(browser, SLIDE1_HOST);
  assert.notEqual(popout, page, "The deck must be in its own window");
  await popout.waitForTimeout(800);
  await drawAndCheck(popout, 130, 2, "in the second window");
  await presentAndCheck(popout, "in the second window");

  await moveDeck(false);
  await page.waitForSelector(SLIDE1_HOST, { timeout: 10000 });
  await popout.close().catch(() => undefined);
  await page.waitForTimeout(800);
  await drawAndCheck(page, 170, 3, "back in the main window");
  await presentAndCheck(page, "back in the main window");
  console.log(JSON.stringify({ suite: "e2e-windows", strokes: await strokes() }));
});
