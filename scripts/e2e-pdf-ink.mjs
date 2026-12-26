import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PDFDocument } from "pdf-lib";
import { OBJECT_PNG_BASE64, expectPdfObjects, makeSampleSlideObjects } from "./e2e-fixtures.mjs";
import {
  SLIDE1_HOST,
  assertNoLeaks,
  attachSlideObjects,
  closeDecks,
  collapseSplits,
  deckCall,
  deckMeta,
  drawMouseStroke,
  exportDeck,
  openDeck,
  openSettingsTab,
  readActivityLog,
  removeInkFromPdf,
  setViewport,
  takeShot,
} from "./e2e-page.mjs";
import { assertBytesEqual, assertBytesPrefix, sleep, withSession } from "./e2e-setup.mjs";

const SHOT_DIR = resolve(".test-vault/pdf-ink-screenshots");
const PDF_VIEWER_CANVAS = '.workspace-leaf-content[data-type="pdf"] .page[data-page-number="1"] canvas';
const drawHorizontalStroke = (page, selector, relY) =>
  drawMouseStroke(page, selector, { relX0: 0.16, relY0: relY, relX1: 0.78, relY1: relY, steps: 10, wave: 6, waveCycles: 0.5 });

const countCanvasColors = (page, canvasSelector, { y0r = 0, y1r = 1, mode = "rb" } = {}) =>
  page.evaluate(
    ({ sel, y0Ratio, y1Ratio, kind }) => {
      const canvas = document.querySelector(sel);
      const empty = kind === "mc" ? { magenta: 0, cyan: 0 } : { red: 0, blue: 0 };
      if (!canvas) return { found: false, ...empty, width: 0, height: 0 };
      const { width, height } = canvas;
      if (width === 0 || height === 0) return { found: true, ...empty, width, height };
      const y0 = Math.max(0, Math.floor(height * y0Ratio));
      const y1 = Math.min(height, Math.ceil(height * y1Ratio));
      const data = canvas.getContext("2d").getImageData(0, y0, width, Math.max(1, y1 - y0)).data;
      const out = { ...empty };
      for (let i = 0; i < data.length; i += 4) {
        const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
        if (kind === "mc") {
          if (r > 180 && g < 95 && b > 110) out.magenta++;
          if (r < 40 && g > 130 && g < 200 && b > 165) out.cyan++;
        } else {
          if (r > 180 && g < 85 && b < 85) out.red++;
          if (b > 170 && r < 90 && g < 120) out.blue++;
        }
      }
      return { found: true, ...out, width, height };
    },
    { sel: canvasSelector, y0Ratio: y0r, y1Ratio: y1r, kind: mode },
  );

async function waitForCanvasColors(page, opts, ready, timeoutMs = 2500) {
  const start = Date.now();
  let last = null;
  while (Date.now() < start + timeoutMs) {
    last = await countCanvasColors(page, PDF_VIEWER_CANVAS, opts);
    if (ready(last)) return { ...last, elapsedMs: Date.now() - start };
    await sleep(100);
  }
  return { ...last, elapsedMs: Date.now() - start };
}

withSession(
  "pdf-ink",
  async ({ browser, page, vaultDir, pdfPath, pdfBytes, deckId }) => {
    const origBuf = Buffer.from(pdfBytes);
    const screenshots = [];
    const openPdfLeaf = (split = false) =>
      page.evaluate(async (isSplit) => {
        const leaf = isSplit
          ? window.app.workspace.getLeaf("split")
          : window.app.workspace.getLeavesOfType("slide-ink-deck")[0];
        await leaf.setViewState({ type: "pdf", active: true, state: { file: "Deck60.pdf" } });
        if (isSplit) window.app.workspace.revealLeaf(leaf);
      }, split);

    await setViewport(page, 1440, 860);
    await collapseSplits(page);

    const vaultJournalId = await page.evaluate(() => window.app.plugins.plugins["slide-ink"].pdfJournalVaultId);
    assert.match(vaultJournalId, /^[0-9a-f]{32}$/, "Expected per-vault journal id");

    await openDeck(page, "Deck60.pdf");
    await page.click('[data-tool="pen-2"]');
    await drawHorizontalStroke(page, SLIDE1_HOST, 0.55);
    await page.waitForTimeout(150);

    const switchStartMs = Date.now();
    await openPdfLeaf(false);
    const sameTabPdfViewer = await waitForCanvasColors(
      page,
      { y0r: 0.4, y1r: 0.85 },
      (c) => c.found && c.width > 100 && c.red >= 80,
      2500,
    );
    const sameTabAppearMs = Date.now() - switchStartMs;
    assert.ok(
      sameTabPdfViewer.red >= 80,
      `Ink must appear by itself within 2s after switching same tab to PDF view, got ${JSON.stringify(sameTabPdfViewer)}`,
    );
    assert.ok(sameTabAppearMs <= 2500, `Same-tab ink appearance took ${sameTabAppearMs}ms`);

    const finalAfterFirstWrite = await readFile(pdfPath);
    assert.ok(finalAfterFirstWrite.byteLength > origBuf.byteLength, "PDF should contain appended ink");
    assertBytesPrefix(finalAfterFirstWrite, origBuf, "Original PDF bytes must remain an identical prefix");
    await takeShot(page, SHOT_DIR, "obsidian-viewer-after-write.png", screenshots);

    await page.evaluate(async () => {
      const splitLeaf = window.app.workspace.getLeaf("split");
      await splitLeaf.setViewState({ type: "slide-ink-deck", active: true, state: { file: "Deck60.pdf" } });
      window.app.workspace.revealLeaf(splitLeaf);
    });
    await page.waitForSelector(SLIDE1_HOST, { timeout: 15000 });
    await page.waitForTimeout(400);

    const reopenPdfCanvasColors = await countCanvasColors(
      page,
      '.slide-ink-slide[data-slide="1"] .slide-ink-pdf-canvas',
      { y0r: 0.4, y1r: 0.85 },
    );
    assert.equal(
      reopenPdfCanvasColors.red,
      0,
      `Slide Ink PDF base canvas must NOT render our own annotation (avoid double ink), got ${JSON.stringify(reopenPdfCanvasColors)}`,
    );
    const reopenState = await deckMeta(page);
    assert.equal(reopenState.deckId, deckId);
    assert.equal(reopenState.strokes, 1);

    await deckCall(page, "selectPen", 1);
    await drawHorizontalStroke(page, SLIDE1_HOST, 0.72);
    await page.waitForTimeout(150);

    const sideBySideCloseMs = await page.evaluate(() => {
      const t0 = performance.now();
      window.app.workspace.getLeavesOfType("slide-ink-deck")[0].detach();
      return performance.now() - t0;
    });
    assert.ok(sideBySideCloseMs < 250, `Closing deck must not freeze UI, took ${sideBySideCloseMs}ms`);

    const sideBySidePdfViewer = await waitForCanvasColors(
      page,
      { y0r: 0.4, y1r: 0.85 },
      (c) => c.found && c.width > 100 && c.red >= 80 && c.blue >= 80,
      2500,
    );
    assert.ok(
      sideBySidePdfViewer.red >= 80 && sideBySidePdfViewer.blue >= 80,
      `Side-by-side Obsidian PDF viewer must auto-refresh with both red and blue ink within 2s, got ${JSON.stringify(sideBySidePdfViewer)}`,
    );
    await takeShot(page, SHOT_DIR, "obsidian-viewer-after-edit.png", screenshots);

    await openDeck(page, "Deck60.pdf");
    await removeInkFromPdf(page);
    await page.waitForTimeout(400);
    assertBytesEqual(await readFile(pdfPath), origBuf, "Remove ink command must restore exact original PDF bytes");

    await closeDecks(page, { drain: true });
    assertBytesEqual(await readFile(pdfPath), origBuf, "Closing an opted-out deck must NOT write ink back");

    await openDeck(page, "Deck60.pdf");
    assert.equal((await deckMeta(page)).strokes, 2, "Ink must remain stored in Slide Ink after removing from PDF");

    const toggleSetting = async (shotName) => {
      const sp = await openSettingsTab(page, browser, '[data-testid="settings-pdf-ink-toggle"]');
      if (shotName) await takeShot(sp, SHOT_DIR, shotName, screenshots);
      await sp.click('[data-testid="settings-pdf-ink-toggle"]');
      await page.waitForTimeout(200);
    };
    await toggleSetting("settings-pdf-ink.png");
    assert.equal(
      await page.evaluate(() => window.app.plugins.plugins["slide-ink"].getSettings().writeInkToPdf),
      false,
      "Settings toggle should turn writeInkToPdf off",
    );
    await page.evaluate(() => window.app.setting.close());
    await closeDecks(page, { drain: true });
    assertBytesEqual(await readFile(pdfPath), origBuf, "With setting OFF, PDF must remain untouched on close");

    await toggleSetting(null);
    await page.evaluate(() => window.app.setting.close());

    await openDeck(page, "Deck60.pdf");
    await deckCall(page, "setZoomCentered", 1.5);
    await deckCall(page, "jumpSlide", 2);
    await page.waitForTimeout(400);
    const readViewPos = () =>
      page.evaluate(() => {
        const view = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view;
        return {
          slide: view.currentSlide,
          zoom: Number(view.zoom.toFixed(2)),
          loadSession: view.loadSession,
          hasModal: Boolean(document.querySelector(".modal-container")),
        };
      });
    const beforeDevice2 = await readViewPos();
    await writeFile(pdfPath, finalAfterFirstWrite);
    await page.waitForTimeout(900);
    const afterDevice2 = await readViewPos();
    assert.equal(afterDevice2.loadSession, beforeDevice2.loadSession, "Appended-only change from second device must not reload open deck");
    assert.equal(afterDevice2.slide, beforeDevice2.slide, "Position must be preserved");
    assert.equal(afterDevice2.zoom, beforeDevice2.zoom, "Zoom must be preserved");
    assert.equal(afterDevice2.hasModal, false, "Must not ask Carry Ink Over modal");

    await deckCall(page, "triggerPdfInkSync", "manual");
    await closeDecks(page, { drain: true });
    const expectedCompleteBytes = await readFile(pdfPath);
    assert.ok(expectedCompleteBytes.byteLength > origBuf.byteLength);

    await page.evaluate(
      async ({ completeBase64, origLen, dbName }) => {
        const full = Uint8Array.from(atob(completeBase64), (c) => c.charCodeAt(0));
        const hexSha = async (buf) =>
          Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", buf)), (b) => b.toString(16).padStart(2, "0")).join("");
        const [expectedHash, originalHash] = [await hexSha(full), await hexSha(full.slice(0, origLen))];
        await new Promise((done, fail) => {
          const req = indexedDB.open(dbName, 1);
          req.onupgradeneeded = () => {
            if (!req.result.objectStoreNames.contains("pendingWrites")) req.result.createObjectStore("pendingWrites", { keyPath: "pdfPath" });
          };
          req.onsuccess = () => {
            const tx = req.result.transaction("pendingWrites", "readwrite");
            tx.objectStore("pendingWrites").put({
              pdfPath: "Deck60.pdf",
              bytes: full.buffer,
              expectedLength: full.byteLength,
              expectedHash,
              baseHash: originalHash,
              originalLength: origLen,
              originalHash,
              baseMtimeMs: Date.now() - 5000,
              createdAt: Date.now(),
            });
            tx.oncomplete = () => done();
            tx.onerror = () => fail(tx.error);
          };
          req.onerror = () => fail(req.error);
        });
      },
      { completeBase64: expectedCompleteBytes.toString("base64"), origLen: origBuf.byteLength, dbName: `slide-ink-pdf-write-journal-${vaultJournalId}` },
    );

    const truncatedInsideOriginal = expectedCompleteBytes.subarray(0, Math.floor(origBuf.byteLength * 0.4));
    await writeFile(pdfPath, truncatedInsideOriginal);
    assert.equal((await readFile(pdfPath)).byteLength, truncatedInsideOriginal.byteLength);

    await openDeck(page, "Deck60.pdf");
    assertBytesEqual(
      await readFile(pdfPath),
      expectedCompleteBytes,
      "Interrupted write truncated inside original part must recover byte-for-byte on reopen",
    );

    await attachSlideObjects(page, {
      deckPath: "Deck60.pdf",
      imageFile: "e2e-objects.png",
      pngBase64: OBJECT_PNG_BASE64,
      objects: makeSampleSlideObjects("e2e-pdf-object", "e2e-objects.png"),
      syncPdf: true,
    });
    await openPdfLeaf(true);

    const objectPixels = await waitForCanvasColors(page, { mode: "mc" }, (c) => c.found && c.magenta >= 40 && c.cyan >= 20, 3000);
    assert.ok(
      objectPixels.found && objectPixels.magenta >= 40 && objectPixels.cyan >= 20,
      `Picture and text box must appear in the written PDF annotation, got ${JSON.stringify(objectPixels)}`,
    );

    const exportedPath = await exportDeck(page, "pdf");
    assert.ok(exportedPath, "PDF export with objects must create a file");
    await expectPdfObjects(await readFile(resolve(vaultDir, exportedPath)), {
      exactImages: [2, "Exported PDF must embed the picture once and rasterize the non-Latin text"],
      includes: [["Object caption", "Exported PDF must contain the text box text"]],
    });

    await page.evaluate(() => {
      for (const leaf of window.app.workspace.getLeavesOfType("pdf")) leaf.detach();
    });

    const timings = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["slide-ink"];
      const dId = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view.getDeckId();
      for (let s = 1; s <= 10; s++) {
        const strokes = Array.from({ length: 100 }, (_, k) => ({
          id: `${(1700000000000 + s * 10000 + k).toString(36).padStart(9, "0")}-t${String(s).padStart(2, "0")}k${String(k).padStart(4, "0")}`,
          tool: k % 10 === 0 ? "highlighter" : "pen",
          color: k % 10 === 0 ? "#facc15" : "#1c1c1e",
          width: k % 10 === 0 ? 14 : 2.2,
          pressure: true,
          points: Array.from({ length: 12 }, (_, p) => [20 + p * 8 + (k % 10) * 50, 30 + Math.floor(k / 10) * 35 + (p % 2) * 3, 0.5, p * 8]).flat(),
        }));
        await plugin.storage.saveSlideInk(dId, "Deck60.pdf", { version: 1, slide: s, size: { width: 720, height: 450 }, strokes, deleted: [] });
      }
      const t0 = performance.now();
      const res = await plugin.pdfInkCoordinator.syncDeckInkToPdf({ pdfPath: "Deck60.pdf", deckId: dId, hadLocalInkChange: true, trigger: "manual" });
      return { write60Slide1000StrokesMs: Number((performance.now() - t0).toFixed(1)), res };
    });
    assert.equal(timings.res.status, "written");

    const bigDoc = await PDFDocument.create();
    bigDoc.addPage([720, 450]).node.set(
      bigDoc.context.obj("Big50MB"),
      bigDoc.context.register(bigDoc.context.stream(new Uint8Array(50 * 1024 * 1024))),
    );
    await writeFile(resolve(vaultDir, "Big50MB.pdf"), await bigDoc.save({ useObjectStreams: false }));

    const timing50Mb = await page.evaluate(async () => {
      const deadline = Date.now() + 8000;
      let file = null;
      while (Date.now() < deadline && !(file = window.app.vault.getAbstractFileByPath("Big50MB.pdf"))) {
        await new Promise((r) => setTimeout(r, 150));
      }
      if (!file) throw new Error("Big50MB.pdf not indexed");
      const plugin = window.app.plugins.plugins["slide-ink"];
      const hashBuf = await crypto.subtle.digest("SHA-256", await window.app.vault.readBinary(file));
      const bigDeckId = Array.from(new Uint8Array(hashBuf), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
      await plugin.updateSettings((s) => {
        s.largePdfApprovedDecks = [...(s.largePdfApprovedDecks ?? []), bigDeckId];
      });
      await plugin.storage.saveSlideInk(bigDeckId, "Big50MB.pdf", {
        version: 1,
        slide: 1,
        size: { width: 720, height: 450 },
        strokes: [{ id: "000000001-big50mb1", tool: "pen", color: "#dc2626", width: 3, pressure: false, points: [40, 40, 0.5, 0, 300, 180, 0.5, 16] }],
        deleted: [],
      });
      const t0 = performance.now();
      const res = await plugin.pdfInkCoordinator.syncDeckInkToPdf({ pdfPath: "Big50MB.pdf", deckId: bigDeckId, hadLocalInkChange: true, trigger: "manual" });
      return { write50MbMs: Number((performance.now() - t0).toFixed(1)), res };
    });
    assert.equal(timing50Mb.res.status, "written");

    const logCheck = await readActivityLog(page);
    assert.ok(logCheck.types.includes("pdf_ink_written"));
    assert.ok(logCheck.types.includes("pdf_ink_recovered"));
    assertNoLeaks(logCheck.serialized, ["Deck60", "Big50MB", deckId], "Activity log");

    console.log(
      JSON.stringify({
        suite: "e2e-pdf-ink",
        deckId,
        sameTabAppearMs,
        sameTabPdfViewer,
        sideBySideCloseMs: Number(sideBySideCloseMs.toFixed(1)),
        sideBySidePdfViewer,
        reopenPdfCanvasColors,
        removeExactBytesMatch: true,
        settingOffPreservedBytes: true,
        secondDeviceNoReload: true,
        interruptedWriteRecovered: true,
        write60Slide1000StrokesMs: timings.write60Slide1000StrokesMs,
        write50MbMs: timing50Mb.write50MbMs,
        objectPixels,
        objectsPdfExport: exportedPath,
        screenshots,
      }),
    );
  },
  { shotDir: SHOT_DIR },
);
