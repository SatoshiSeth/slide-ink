import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { deckMeta, execCommand, takeShot, waitGone } from "./e2e-page.mjs";
import { withSession } from "./e2e-setup.mjs";

const SHOT_DIR = resolve(".test-vault", "new-menus-screenshots");
const LIST = ".workspace-leaf.mod-active .empty-state-action-list";
const PILL = `${LIST} .slide-ink-new-tab-deck`;
const MODAL = ".modal .slide-ink-style-label";

withSession(
  "new-menus",
  async ({ page, vaultDir }) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    const openNewTab = async () => {
      await execCommand(page, "workspace:new-tab");
      await page.waitForSelector(PILL, { timeout: 5000 });
    };
    const closeModal = async () => {
      await page.keyboard.press("Escape");
      await waitGone(page, MODAL);
    };

    await openNewTab();
    const labels = await page.$$eval(`${LIST} .text-button-label`, (els) => els.map((el) => el.textContent));
    assert.deepEqual(labels, ["New note", "New base", "New canvas", "New deck", "Go to file"]);
    const look = await page.$$eval(`${LIST} > *`, (els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect();
        const icon = el.querySelector("svg").getBoundingClientRect();
        return [r.left, r.width, r.height, icon.width, icon.left].map(Math.round).join(",");
      }),
    );
    assert.equal(new Set(look).size, 1, `New deck must match Obsidian's own buttons: ${look.join(" | ")}`);
    await takeShot(page, SHOT_DIR, "desktop.png");
    await page.focus(PILL);
    await page.keyboard.press("Enter");
    await page.waitForSelector(MODAL, { timeout: 5000 });
    await closeModal();

    await page.evaluate(() => window.app.plugins.disablePlugin("slide-ink"));
    assert.equal(await page.locator(".slide-ink-new-tab-deck").count(), 0);
    await page.evaluate(() => window.app.plugins.enablePlugin("slide-ink"));
    await page.waitForSelector(PILL, { timeout: 5000 });
    assert.equal(await page.locator(PILL).count(), 1);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => localStorage.setItem("EmulateMobile", "1"));
    await page.reload();
    await page.waitForFunction(
      () => window.app?.workspace?.layoutReady && window.app.plugins.plugins["slide-ink"],
      undefined,
      { timeout: 20000 },
    );
    await page.waitForTimeout(800);
    await openNewTab();
    await takeShot(page, SHOT_DIR, "phone-new-tab.png");

    for (const theme of ["light", "dark"]) {
      await page.evaluate((name) => {
        document.body.classList.toggle("theme-dark", name === "dark");
        document.body.classList.toggle("theme-light", name === "light");
        window.app.mobileNavbar.createNewMenu().showAtPosition({ x: 300, y: 700 });
      }, theme);
      await page.waitForSelector(".menu .menu-item-title", { timeout: 5000 });
      await page.waitForTimeout(600);
      const titles = await page.$$eval(".menu .menu-item-title", (els) => els.map((el) => el.textContent));
      assert.deepEqual(titles, ["Note", "Base", "Canvas", "Deck"]);
      await takeShot(page, SHOT_DIR, `phone-plus-${theme}.png`);
      await page.locator(".menu .menu-item", { hasText: "Deck" }).click();
      await page.waitForSelector(MODAL, { timeout: 5000 });
      await waitGone(page, ".menu");
      if (theme === "light") await closeModal();
    }
    await page.locator(".modal button", { hasText: "Create" }).click();
    await page.waitForSelector(".slide-ink-slide .slide-ink-ink-host", { timeout: 15000 });
    const created = (await deckMeta(page)).path;
    assert.ok(existsSync(resolve(vaultDir, created)), `Expected ${created} on disk`);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ suite: "e2e-new-menus", created }));
  },
  { shotDir: SHOT_DIR },
);
