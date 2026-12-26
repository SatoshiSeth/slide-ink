import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import { chromium } from "playwright-core";
import { buildMinimalOdp, runLibreOffice } from "./e2e-fixtures.mjs";
import { installQuietObsidian, startObsidian, watchFocus } from "./e2e-quiet-obsidian.mjs";
import { findFreePort, poll, readSlideJson, sha256File, sleep } from "./e2e-setup.mjs";
import { keepWindowsOffMainScreen, prepareTestDisplay } from "./e2e-window.mjs";

const exists = (p) => stat(p).then(() => true, () => false);
const waitForPdf = (filePath) =>
  poll(async () => (await readFile(filePath)).subarray(0, 5).toString("latin1") === "%PDF-", {
    timeoutMs: 30_000,
    intervalMs: 250,
    label: `PDF ${filePath}`,
  });
const drainHelper = (page) =>
  page.evaluate(() => window.app.plugins.getPlugin("slide-ink-helper").service.drain());

async function main() {
  const repoRoot = process.cwd();
  const vaultDir = path.resolve(repoRoot, ".test-vault", "helper");
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "slide-ink-obsidian-e2e-"));
  const userDataDir = path.join(tempRoot, "obsidian-user-data");
  const fixtureDir = path.join(tempRoot, "fixtures");
  const loProfile = path.join(tempRoot, "lo-profile");
  const pluginDir = path.join(vaultDir, ".obsidian", "plugins", "slide-ink-helper");
  const dataJsonPath = path.join(pluginDir, "data.json");
  let obsidianProc = null;
  let browser = null;

  const assertHash = async (filePath, expected, msg) => assert.equal(await sha256File(filePath), expected, msg);

  try {
    await rm(vaultDir, { recursive: true, force: true });
    for (const dir of [pluginDir, path.join(vaultDir, "Lectures"), userDataDir, fixtureDir]) {
      await mkdir(dir, { recursive: true });
    }
    for (const name of ["main.js", "manifest.json"]) {
      await copyFile(path.join(repoRoot, "dist", "slide-ink-helper", name), path.join(pluginDir, name));
    }
    await writeFile(path.join(vaultDir, ".obsidian", "community-plugins.json"), JSON.stringify(["slide-ink-helper"]));

    for (const [stem, title] of [
      ["startup", "Obsidian Startup Slide"],
      ["live", "Obsidian Live Added Slide"],
    ]) {
      const odpPath = path.join(fixtureDir, `${stem}.odp`);
      await writeFile(odpPath, buildMinimalOdp(title));
      await runLibreOffice(odpPath, "pptx", fixtureDir, loProfile);
    }

    const startupRel = `Lectures/Startup 'Deck' 日本語.pptx`;
    await copyFile(path.join(fixtureDir, "startup.pptx"), path.join(vaultDir, startupRel));
    await copyFile(path.join(fixtureDir, "startup.pptx"), path.join(vaultDir, "Protected.pptx"));
    const protectedDoc = await PDFDocument.create();
    protectedDoc.setTitle("User Authored Protected PDF");
    protectedDoc.addPage([500, 300]);
    const protectedPdfPath = path.join(vaultDir, "Protected.pptx.pdf");
    await writeFile(protectedPdfPath, await protectedDoc.save());
    const protectedHashBefore = await sha256File(protectedPdfPath);

    await writeFile(
      path.join(userDataDir, "obsidian.json"),
      JSON.stringify({ vaults: { slideinktestvault: { path: vaultDir, ts: Date.now(), open: true } } }),
    );

    await installQuietObsidian(userDataDir);
    await prepareTestDisplay();
    const port = await findFreePort();
    obsidianProc = startObsidian(userDataDir, [`--remote-debugging-port=${port}`]);
    obsidianProc.once("exit", keepWindowsOffMainScreen(obsidianProc.pid));
    obsidianProc.once("exit", watchFocus(obsidianProc));

    browser = await poll(() => chromium.connectOverCDP(`http://127.0.0.1:${port}`), {
      timeoutMs: 25_000,
      intervalMs: 300,
      label: "Obsidian helper CDP",
    });
    const page = await poll(
      async () => {
        for (const p of browser.contexts().flatMap((ctx) => ctx.pages())) {
          if (await p.evaluate(() => Boolean(window.app?.vault && window.app?.plugins)).catch(() => false)) return p;
        }
        return null;
      },
      { timeoutMs: 25_000, intervalMs: 300, label: "Obsidian helper page" },
    );

    const vaultPathInObsidian = await page.evaluate(() => window.app.vault.adapter.getBasePath());
    assert.equal(path.resolve(vaultPathInObsidian), path.resolve(vaultDir), `Obsidian opened unexpected vault: ${vaultPathInObsidian}`);

    const trustButton = page.locator("button", { hasText: "Trust author and enable plugins" });
    await trustButton.waitFor({ state: "visible", timeout: 6_000 }).then(() => trustButton.click()).catch(() => {});

    await poll(() => page.evaluate(() => Boolean(window.app.plugins.getPlugin("slide-ink-helper"))), {
      timeoutMs: 15_000,
      intervalMs: 250,
      label: "slide-ink-helper plugin",
    });

    const startupPdfPath = path.join(vaultDir, `${startupRel}.pdf`);
    await waitForPdf(startupPdfPath);
    await drainHelper(page);

    const startupRecord = (await readSlideJson(dataJsonPath)).records[`${startupRel}.pdf`];
    assert.ok(startupRecord, "Startup conversion was not recorded in data.json");
    await assertHash(protectedPdfPath, protectedHashBefore, "Protected user PDF was overwritten on startup");

    const startupPdfHash = await sha256File(startupPdfPath);
    const future = new Date(Date.now() + 60_000);
    await utimes(path.join(vaultDir, startupRel), future, future);
    await sleep(1_200);
    await drainHelper(page);
    await assertHash(startupPdfPath, startupPdfHash, "Touching unchanged source caused unnecessary PDF rewrite");

    const renamedRel = `Lectures/Week 1 'Renamed' 日本語.pptx`;
    await page.evaluate(
      async ({ oldPath, newPath }) => {
        const file = window.app.vault.getAbstractFileByPath(oldPath);
        if (!file) throw new Error(`Missing vault file: ${oldPath}`);
        await window.app.vault.rename(file, newPath);
      },
      { oldPath: startupRel, newPath: renamedRel },
    );
    await poll(() => exists(path.join(vaultDir, `${renamedRel}.pdf`)), { timeoutMs: 10_000, label: "renamed PDF" });
    await sleep(1_000);
    await drainHelper(page);
    assert.equal(await exists(startupPdfPath), false, "Old PDF still exists after source rename");
    const renamedPdfHash = await sha256File(path.join(vaultDir, `${renamedRel}.pdf`));
    assert.equal(renamedPdfHash, startupPdfHash, "PDF SHA-256 changed after source rename");
    const renamedRecord = (await readSlideJson(dataJsonPath)).records[`${renamedRel}.pdf`];
    assert.equal(renamedRecord?.convertedAt, startupRecord.convertedAt, "Source rename triggered a new conversion or failed to move record");

    const movedFolder = "Courses/Fall 2026";
    const movedRel = `${movedFolder}/Week 1 'Renamed' 日本語.pptx`;
    await page.evaluate(async (targetFolder) => {
      await window.app.vault.createFolder("Courses");
      const folder = window.app.vault.getAbstractFileByPath("Lectures");
      if (!folder) throw new Error("Missing Lectures folder");
      await window.app.vault.rename(folder, targetFolder);
    }, movedFolder);
    await poll(() => exists(path.join(vaultDir, `${movedRel}.pdf`)), { timeoutMs: 10_000, label: "moved PDF" });
    await sleep(1_000);
    await drainHelper(page);
    const movedPdfHash = await sha256File(path.join(vaultDir, `${movedRel}.pdf`));
    assert.equal(movedPdfHash, startupPdfHash, "PDF SHA-256 changed after parent folder move");
    const movedRecord = (await readSlideJson(dataJsonPath)).records[`${movedRel}.pdf`];
    assert.equal(movedRecord?.convertedAt, startupRecord.convertedAt, "Parent folder move triggered a new conversion or failed to update record");

    const liveDeckName = "Live Added Deck.pptx";
    await copyFile(path.join(fixtureDir, "live.pptx"), path.join(vaultDir, liveDeckName));
    const livePdfPath = path.join(vaultDir, `${liveDeckName}.pdf`);
    await waitForPdf(livePdfPath);
    await drainHelper(page);
    const livePdfHashBeforeAll = await sha256File(livePdfPath);

    const commandExecuted = await page.evaluate(async () => {
      const ok = window.app.commands.executeCommandById("slide-ink-helper:convert-all-files");
      await new Promise((r) => setTimeout(r, 250));
      await window.app.plugins.getPlugin("slide-ink-helper").service.drain();
      return ok;
    });
    assert.ok(commandExecuted, "Failed to execute convert-all-files command");
    await assertHash(path.join(vaultDir, `${movedRel}.pdf`), startupPdfHash, "convert-all-files rewrote an up-to-date PDF");
    await assertHash(livePdfPath, livePdfHashBeforeAll, "convert-all-files rewrote up-to-date Live Added Deck PDF");
    await assertHash(protectedPdfPath, protectedHashBefore, "Protected user PDF was overwritten by convert-all-files command");

    const finalData = await readSlideJson(dataJsonPath);
    const movedDoc = await PDFDocument.load(await readFile(path.join(vaultDir, `${movedRel}.pdf`)));
    const liveDoc = await PDFDocument.load(await readFile(livePdfPath));

    console.log(
      JSON.stringify(
        {
          ok: true,
          vault: vaultPathInObsidian,
          pluginLoaded: true,
          movedPdfPages: movedDoc.getPageCount(),
          livePdfPages: liveDoc.getPageCount(),
          recordedPdfs: Object.keys(finalData.records).sort(),
          renamePreservedSha256: renamedPdfHash === startupPdfHash,
          folderMovePreservedSha256: movedPdfHash === startupPdfHash,
          noReconvertOnRenameOrMove: movedRecord.convertedAt === startupRecord.convertedAt,
          convertAllPreservedUpToDatePdfs: true,
          protectedPdfUntouched: true,
          touchSkippedRewrite: true,
        },
        null,
        2,
      ),
    );
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (obsidianProc?.pid) {
      try {
        obsidianProc.kill("SIGTERM");
        await sleep(800);
        if (obsidianProc.exitCode === null) obsidianProc.kill("SIGKILL");
      } catch {
        void 0;
      }
    }
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    await rm(vaultDir, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
