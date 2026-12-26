import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { measureToolbarFit, openDeck, takeShot } from "./e2e-page.mjs";
import { withSession } from "./e2e-setup.mjs";

const SHOT_DIR = resolve(".test-vault", "phone-insets-screenshots");
const RAIL_PX = 83;
const CASES = [
  { name: "duo-closed-rail-right", width: 458, height: 667, insets: { right: RAIL_PX }, rail: "right" },
  { name: "duo-closed-rail-left", width: 458, height: 667, insets: { left: RAIL_PX }, rail: "left" },
  { name: "phone-portrait", width: 390, height: 844, insets: { top: 59, bottom: 34 } },
  { name: "phone-landscape", width: 844, height: 390, insets: { left: 59, right: 59, bottom: 21 } },
];

withSession(
  "phone-insets",
  async ({ page }) => {
    const screenshots = [];
    await page.setViewportSize({ width: CASES[0].width, height: CASES[0].height });
    await page.evaluate(() => localStorage.setItem("EmulateMobile", "1"));
    await page.reload();
    await page.waitForFunction(
      () => window.app?.workspace?.layoutReady && window.app.plugins.plugins["slide-ink"],
      undefined,
      { timeout: 20000 },
    );
    await openDeck(page, "Deck60.pdf", { settleMs: 500 });

    const results = [];
    for (const { name, width, height, insets, rail } of CASES) {
      await page.setViewportSize({ width, height });
      await page.evaluate(
        ([side, px, sizes]) => {
          for (const edge of ["top", "right", "bottom", "left"]) {
            document.documentElement.style.setProperty(`--test-inset-${edge}`, `${sizes[edge] ?? 0}px`);
          }
          const app = document.querySelector(".app-container");
          app.style.boxSizing = "border-box";
          app.style.paddingLeft = side === "left" ? `${px}px` : "";
          app.style.paddingRight = side === "right" ? `${px}px` : "";
        },
        [rail ?? null, RAIL_PX, insets],
      );
      await page.waitForTimeout(500);
      const fit = await measureToolbarFit(page);
      const seen = await page.evaluate(() => {
        const box = (selector) => {
          const r = document.querySelector(selector).getBoundingClientRect();
          return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top) };
        };
        const toolbar = document.querySelector(".slide-ink-toolbar");
        const controls = Array.from(toolbar.querySelectorAll("button, [data-role='slide-indicator']"), (e) =>
          e.getBoundingClientRect(),
        ).filter((r) => r.width > 0);
        return {
          view: box(".slide-ink-view"),
          slide: box('.slide-ink-slide[data-slide="1"]'),
          controls: {
            left: Math.round(Math.min(...controls.map((r) => r.left))),
            right: Math.round(Math.max(...controls.map((r) => r.right))),
            top: Math.round(Math.min(...controls.map((r) => r.top))),
          },
          padding: getComputedStyle(toolbar).padding,
        };
      });
      const shot = await takeShot(page, SHOT_DIR, `${name}.png`, screenshots);
      results.push({ name, insets, rail, width, fit, seen, shot });
    }
    console.log(JSON.stringify({ suite: "e2e-phone-insets", results: results.map(({ fit, ...r }) => ({ ...r, overlap: fit.overlap })) }, null, 1));

    for (const { name, insets, rail, width, fit, seen } of results) {
      const where = `${name}: ${JSON.stringify(seen)}`;
      assert.equal(fit.overlap, false, `Toolbar buttons overlap, ${where}`);
      assert.equal(fit.clipped, false, `Toolbar is cut off, ${where}`);
      assert.equal(fit.all44, true, `Toolbar buttons are under 44px, ${where}`);
      assert.ok(seen.controls.left >= (insets.left ?? 0), `Buttons sit under the left inset, ${where}`);
      assert.ok(seen.controls.right <= width - (insets.right ?? 0), `Buttons sit under the right inset, ${where}`);
      assert.ok(seen.controls.top >= (insets.top ?? 0), `Buttons sit under the top inset, ${where}`);
      assert.ok(seen.slide.left >= seen.view.left && seen.slide.right <= seen.view.right, `Slide is cut off, ${where}`);
      if (rail) {
        assert.ok(seen.view.right - seen.controls.right <= 12, `The right inset is counted twice, ${where}`);
        assert.ok(seen.controls.left - seen.view.left <= 12, `The left inset is counted twice, ${where}`);
      }
    }
  },
  {
    shotDir: SHOT_DIR,
    beforeLaunch: async ({ vaultDir }) => {
      const path = resolve(vaultDir, ".obsidian", "plugins", "slide-ink", "styles.css");
      const css = await readFile(path, "utf8");
      await writeFile(path, css.replace(/env\(safe-area-inset-(\w+)\)/g, "var(--test-inset-$1, 0px)"));
    },
  },
);
