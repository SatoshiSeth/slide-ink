import { launchObsidian } from "./e2e-setup.mjs";

const [userData, shotDir] = process.argv.slice(2);
const { page, close } = await launchObsidian(userData, 9341);
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
try {
  const info = await page.evaluate(async () => {
    const file = window.app.vault.getAbstractFileByPath("Practice slides.pdf");
    await window.app.plugins.plugins["slide-ink"].openFileInSlideInk(file);
    return {
      enabled: [...window.app.plugins.enabledPlugins],
      loaded: Object.keys(window.app.plugins.plugins),
      files: window.app.vault.getFiles().map((f) => f.path),
      commands: Object.values(window.app.commands.commands).map((c) => c.name).filter((n) => n.startsWith("Slide Ink")),
    };
  });
  await page.waitForSelector(".slide-ink-view canvas", { timeout: 15000 });
  await page.waitForTimeout(1500);
  const first = await page.evaluate(() => {
    const canvases = [...document.querySelectorAll(".slide-ink-view canvas")].filter((c) => c.style.touchAction !== "" && c.width > 0);
    const r = canvases[0].getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
  await page.mouse.move(first.x + first.w * 0.1, first.y + first.h * 0.35);
  await page.mouse.down();
  for (let i = 1; i <= 80; i++) {
    await page.mouse.move(first.x + first.w * (0.1 + i * 0.006), first.y + first.h * (0.35 - 0.05 * Math.sin(i / 3)));
  }
  await page.mouse.up();
  await page.waitForTimeout(2500);
  const inkFiles = await page.evaluate(async () => (await window.app.vault.adapter.list("Slide Ink")).folders);
  await page.screenshot({ path: `${shotDir}/practice.png` });
  console.log(JSON.stringify({ ...info, inkFiles, errors }, null, 1));
  if (errors.length || inkFiles.length === 0) process.exitCode = 1;
} finally {
  await close();
}
