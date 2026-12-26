import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { PDFDocument, StandardFonts, degrees, rgb } from "pdf-lib";
import { chromium } from "playwright-core";
import { installQuietObsidian, startObsidian, watchFocus } from "./e2e-quiet-obsidian.mjs";
import { keepWindowsOffMainScreen, prepareTestDisplay } from "./e2e-window.mjs";

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const sha16 = (bytes) => sha256(bytes).slice(0, 16);
export const sha256File = async (filePath) => sha256(await readFile(filePath));

export async function poll(fn, { timeoutMs = 6000, intervalMs = 150, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

export const waitForFile = (absPath, timeoutMs = 15000) =>
  poll(
    async () => {
      const bytes = await readFile(absPath);
      return bytes.byteLength > 0 ? bytes : null;
    },
    { timeoutMs, intervalMs: 150, label: `file: ${absPath}` },
  );

export const readSlideJson = async (jsonPath) => JSON.parse(await readFile(jsonPath, "utf8"));

export const waitForSlideJson = (jsonPath, predicate, label, timeoutMs = 6000) =>
  poll(
    async () => {
      const parsed = await readSlideJson(jsonPath);
      return predicate(parsed) ? parsed : null;
    },
    { timeoutMs, intervalMs: 120, label },
  );

export function assertBytesEqual(actual, expected, msg) {
  assert.equal(Buffer.compare(Buffer.from(actual), Buffer.from(expected)), 0, msg);
}

export function assertBytesPrefix(actual, prefix, msg) {
  const a = Buffer.from(actual);
  const p = Buffer.from(prefix);
  assert.equal(Buffer.compare(a.subarray(0, p.byteLength), p), 0, msg);
}

export function runScript(fn) {
  Promise.resolve()
    .then(fn)
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

export function withSession(runName, fn, { nativeMenus, shotDir, beforeLaunch, onFinally } = {}) {
  runScript(async () => {
    if (shotDir) await mkdir(shotDir, { recursive: true });
    const vault = await prepareIsolatedVault(runName, { nativeMenus });
    const extra = beforeLaunch ? await beforeLaunch(vault) : undefined;
    const session = await launchObsidian(vault.userDataDir);
    try {
      await fn({ ...vault, ...session, extra });
    } finally {
      if (onFinally) await onFinally({ ...vault, extra });
      await session.close();
    }
  });
}

export async function generateSixtySlidePdf(outPath) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const bodyFont = await doc.embedFont(StandardFonts.Helvetica);
  const accents = [rgb(0.11, 0.31, 0.85), rgb(0.08, 0.5, 0.35), rgb(0.65, 0.16, 0.16)];
  const rots = { 2: 90, 5: 180, 8: 270 };

  for (let i = 1; i <= 60; i++) {
    const rot = rots[i % 10] ?? 0;
    const hasCropOffset = i % 6 === 0;
    const page = doc.addPage([720, 450]);
    if (hasCropOffset) page.setCropBox(24, 24, 672, 402);
    if (rot) page.setRotation(degrees(rot));

    const accent = accents[i % 3];
    page.drawRectangle({ x: 36, y: 350, width: 648, height: 54, color: accent });
    page.drawText(`Slide ${i} of 60`, { x: 56, y: 368, size: 24, font, color: rgb(1, 1, 1) });
    const cropLabel = hasCropOffset ? "CropBox offset (24,24)" : "Standard box";
    page.drawText(`Rotation: ${rot} deg  |  ${cropLabel}`, {
      x: 56,
      y: 280,
      size: 16,
      font: bodyFont,
      color: rgb(0.15, 0.15, 0.18),
    });
    page.drawRectangle({
      x: 56,
      y: 80,
      width: 608,
      height: 160,
      borderColor: accent,
      borderWidth: 1.5,
      color: rgb(0.97, 0.98, 0.99),
    });
    page.drawText(`Lecture notes area for slide ${i}`, {
      x: 76,
      y: 160,
      size: 14,
      font: bodyFont,
      color: rgb(0.35, 0.38, 0.44),
    });
  }

  const bytes = await doc.save();
  await writeFile(outPath, bytes);
  return bytes;
}

export async function prepareIsolatedVault(runName, { nativeMenus } = {}) {
  const root = resolve(".test-vault", `${runName}${process.env.E2E_RUN_SUFFIX ?? ""}`);
  const vaultDir = resolve(root, "vault");
  const userDataDir = resolve(root, "user-data");
  const pluginDir = resolve(vaultDir, ".obsidian", "plugins", "slide-ink");

  await rm(root, { recursive: true, force: true });
  await mkdir(pluginDir, { recursive: true });
  await mkdir(userDataDir, { recursive: true });

  for (const name of ["main.js", "manifest.json", "styles.css"]) {
    await cp(resolve("dist/slide-ink", name), resolve(pluginDir, name));
  }
  await writeFile(
    resolve(vaultDir, ".obsidian", "community-plugins.json"),
    JSON.stringify(["slide-ink"], null, 2),
  );
  const appConfig = { restrictedMode: false, theme: "moonstone" };
  if (nativeMenus !== undefined) appConfig.nativeMenus = nativeMenus;
  await writeFile(resolve(vaultDir, ".obsidian", "app.json"), JSON.stringify(appConfig, null, 2));
  await writeFile(
    resolve(userDataDir, "obsidian.json"),
    JSON.stringify({ vaults: { [`e2e-${runName}`]: { path: vaultDir, ts: Date.now(), open: true } } }, null, 2),
  );

  const pdfPath = resolve(vaultDir, "Deck60.pdf");
  const pdfBytes = await generateSixtySlidePdf(pdfPath);
  await writeFile(resolve(vaultDir, "Demo.pptx"), "placeholder pptx bytes");

  return { root, vaultDir, userDataDir, pdfPath, pdfBytes, deckId: sha16(pdfBytes) };
}

export async function findFreePort() {
  const server = createServer();
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

export async function findPageWith(browser, selector, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const candidate of browser.contexts().flatMap((context) => context.pages())) {
      if ((await candidate.locator(selector).count().catch(() => 0)) > 0) return candidate;
    }
    await sleep(100);
  }
  throw new Error(`No Obsidian window shows ${selector}`);
}

function stopWithParent(child) {
  const stop = () => child.kill("SIGKILL");
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  const onSignal = () => process.exit(1);
  process.once("exit", stop);
  for (const signal of signals) process.once(signal, onSignal);
  child.once("exit", () => {
    process.off("exit", stop);
    for (const signal of signals) process.off(signal, onSignal);
  });
}

export async function launchObsidian(userDataDir) {
  await installQuietObsidian(userDataDir);
  await prepareTestDisplay();
  const port = await findFreePort();
  const child = startObsidian(userDataDir, [
    `--remote-debugging-port=${port}`,
    "--no-first-run",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
  ]);

  stopWithParent(child);
  const releaseWindows = keepWindowsOffMainScreen(child.pid);
  const stopWatchingFocus = watchFocus(child);

  await poll(
    async () => {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      return res.ok ? res.json() : null;
    },
    { timeoutMs: 25000, intervalMs: 250, label: `Obsidian CDP on port ${port}` },
  );
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);

  const page = await poll(
    async () => {
      for (const candidate of browser.contexts().flatMap((ctx) => ctx.pages())) {
        if (await candidate.evaluate(() => Boolean(window.app?.plugins)).catch(() => false)) return candidate;
      }
      return null;
    },
    { timeoutMs: 25000, intervalMs: 250, label: "Obsidian vault window" },
  );

  await page.evaluate(() => {
    const win = window.require("@electron/remote").getCurrentWindow();
    win.setMinimumSize(1366, 900);
    win.setSize(1366, 900);
    window.focus = () => {};
  });

  const modalTrustBtn = page.locator("button", { hasText: /Trust author/i }).first();
  if (await modalTrustBtn.waitFor({ state: "visible", timeout: 6000 }).then(() => true).catch(() => false)) {
    await modalTrustBtn.click();
  }

  await page.evaluate(async () => {
    const plugins = window.app?.plugins;
    if (!plugins) return;
    if (typeof plugins.setEnable === "function") await plugins.setEnable(true);
    if (typeof plugins.loadManifests === "function") await plugins.loadManifests();
    if (!plugins.plugins?.["slide-ink"] && typeof plugins.enablePlugin === "function") {
      await plugins.enablePlugin("slide-ink");
    }
  });

  await page.waitForFunction(
    () => Boolean(window.app?.workspace?.layoutReady && window.app?.plugins?.plugins?.["slide-ink"]),
    undefined,
    { timeout: 15000 },
  );

  await page.evaluate(() => {
    window.app?.setting?.close?.();
    for (const el of document.querySelectorAll(".modal-container :is(.modal-close-button, .modal-header-button)")) {
      el.click();
    }
  });
  await page.waitForFunction(() => !document.querySelector(".modal-container"), undefined, {
    timeout: 5000,
  });

  console.error(
    await page.evaluate(() => document.title.match(/Obsidian v?[\d.]+$/)?.[0] ?? "Obsidian version unknown"),
  );

  const close = async () => {
    releaseWindows();
    stopWatchingFocus();
    await browser.close().catch(() => undefined);
    try {
      child.kill("SIGTERM");
    } catch {
      void 0;
    }
    await sleep(500);
    try {
      if (child.exitCode === null) child.kill("SIGKILL");
    } catch {
      void 0;
    }
  };

  return { browser, page, child, close };
}
