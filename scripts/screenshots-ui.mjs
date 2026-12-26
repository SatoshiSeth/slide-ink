import { basename, resolve } from "node:path";
import { SLIDE1_HOST, captureThemedSizes, collapseSplits, openDeck, openPopover, pluginCall } from "./e2e-page.mjs";
import { withSession } from "./e2e-setup.mjs";

const OUT = resolve(process.argv[2] ?? ".test-vault/screenshots");
const SIZES = [[1366, 1024], [1024, 1366], [507, 1024]];

withSession(
  "screenshots-ui",
  async ({ page }) => {
    const results = [];
    await page.setViewportSize({ width: 1366, height: 1024 });
    await page.evaluate(() => window.app.emulateMobile(true));
    await page.waitForTimeout(1500);
    await page.waitForFunction(
      () => Boolean(window.app?.workspace?.layoutReady && window.app.workspace.rootSplit && window.app?.plugins?.plugins?.["slide-ink"]),
      undefined,
      { timeout: 20000 },
    );
    await openDeck(page, "Deck60.pdf", { waitTimeoutMs: 20000 });
    await collapseSplits(page);

    for (const theme of ["light", "dark"]) {
      const shots = await captureThemedSizes(page, OUT, {
        themes: [theme],
        sizes: SIZES,
        nameFor: (t, w, h) => `deck-${t}-${w}x${h}.png`,
        waitMs: 400,
      });
      results.push(...shots.map((p) => basename(p)));
      await page.setViewportSize({ width: 1024, height: 1366 });
      await openPopover(page, '[data-tool="pen-0"]');
      const name = `popover-${theme}.png`;
      await page.screenshot({ path: resolve(OUT, name) });
      results.push(name);
      await page.click('[data-tool="pen-0"]');
    }

    await page.setViewportSize({ width: 1024, height: 1366 });
    const box = await page.locator(SLIDE1_HOST).boundingBox();
    await page.waitForTimeout(1500);
    const before = await page.screenshot({ clip: box, path: resolve(OUT, "outside-tap-before.png") });
    await openPopover(page, '[data-tool="pen-1"]');
    const [tx, ty] = [box.x + box.width * 0.5, box.y + box.height * 0.6];
    await page.mouse.move(tx, ty);
    await page.mouse.down();
    for (let i = 1; i <= 5; i++) await page.mouse.move(tx + i * 20, ty + i * 4);
    await page.mouse.up();
    await page.waitForTimeout(300);
    const open = await page.evaluate(() => document.querySelectorAll(".slide-ink-popover").length);
    const after = await page.screenshot({ clip: box, path: resolve(OUT, "outside-tap-after.png") });
    results.push(`popover closed by outside tap: ${open === 0}, stray ink: ${!before.equals(after)}`);

    await pluginCall(page, "openPencilTestView");
    await page.waitForSelector('[data-testid="ink-slide-host"]', { timeout: 15000 });
    const pencilShots = await captureThemedSizes(page, OUT, {
      sizes: SIZES,
      nameFor: (t, w, h) => `pencil-${t}-${w}x${h}.png`,
      waitMs: 400,
    });
    results.push(...pencilShots.map((p) => basename(p)));

    console.log(`Screenshots in ${OUT}`);
    for (const r of results) console.log(`  ${r}`);
  },
  { shotDir: OUT },
);
