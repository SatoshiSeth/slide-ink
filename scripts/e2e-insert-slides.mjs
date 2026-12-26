import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { OBJECT_PNG_BASE64, buildLabeledPdf, buildPptx, extractPdfPageTexts } from "./e2e-fixtures.mjs";
import {
  attachSlideObjects,
  closeDecks,
  deckCall,
  deckMeta,
  drawMouseStroke,
  exportDeck,
  flushDeckSaves,
  measureToolbarFit,
  openDeck,
  presentDeck,
  scrollEdge,
  scrollToSlide,
  setTheme,
  setViewWidth,
  takeShot,
  waitGone,
  waitIndicator,
} from "./e2e-page.mjs";
import { assertBytesPrefix, readSlideJson, sha16, waitForFile, withSession } from "./e2e-setup.mjs";

const SHOT_DIR = resolve(".test-vault/insert-slides-screenshots");
const ALL_TOOLBAR_WIDTHS = [332, 376, 420, 475, 476, 520, 679, 680, 720, 951, 1366];
const SHOT_WIDTHS = [376, 700, 951, 1366];

async function buildEncryptedOwnerPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  doc.addPage([720, 450]).drawText("Encrypted Slide", { x: 60, y: 240, size: 22, font, color: rgb(0.1, 0.1, 0.1) });
  const text = Buffer.from(await doc.save({ useObjectStreams: false })).toString("latin1");
  const idHex = "0123456789abcdef0123456789abcdef";
  const pad = Buffer.from("28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a", "hex");
  const pBuf = Buffer.alloc(4);
  pBuf.writeInt32LE(-4, 0);
  const rc4 = (key, data) => {
    const s = Uint8Array.from({ length: 256 }, (_, i) => i);
    for (let i = 0, j = 0; i < 256; i++) {
      j = (j + s[i] + key[i % key.length]) & 255;
      [s[i], s[j]] = [s[j], s[i]];
    }
    const out = Buffer.alloc(data.length);
    for (let i = 0, a = 0, b = 0; i < data.length; i++) {
      a = (a + 1) & 255;
      b = (b + s[a]) & 255;
      [s[a], s[b]] = [s[b], s[a]];
      out[i] = data[i] ^ s[(s[a] + s[b]) & 255];
    }
    return out;
  };
  const md5 = (buf) => createHash("md5").update(buf).digest().subarray(0, 5);
  const O = rc4(md5(pad), pad);
  const U = rc4(md5(Buffer.concat([pad, O, pBuf, Buffer.from(idHex, "hex")])), pad);
  const patched = text.replace(
    /trailer\s*<<([\s\S]*?)>>/,
    `trailer\n<<$1/ID [<${idHex}><${idHex}>] /Encrypt << /Filter /Standard /V 1 /R 2 /Length 40 /P -4 /O <${O.toString("hex")}> /U <${U.toString("hex")}> >> >>`,
  );
  return new Uint8Array(Buffer.from(patched, "latin1"));
}

async function drawMouseStrokeOnSlide(page, position, offsetY = 140) {
  await scrollToSlide(page, position, 250);
  await drawMouseStroke(page, `.slide-ink-slide[data-slide="${position}"] .slide-ink-ink-host`, {
    offsetX: 10,
    offsetY,
    dx: 160,
    dy: 0,
    steps: 8,
    wave: 14,
    clipScroller: true,
  });
  await page.waitForTimeout(200);
}

const countNonTransparentInkPixels = (page, position) =>
  page.evaluate((pos) => {
    const card = document.querySelector(`.slide-ink-slide[data-slide="${pos}"]`);
    if (!card) return -1;
    let count = 0;
    for (const c of card.querySelectorAll(".slide-ink-ink-host canvas")) {
      if (c.width === 0 || c.height === 0) continue;
      const tmp = document.createElement("canvas");
      tmp.width = c.width;
      tmp.height = c.height;
      const ctx = tmp.getContext("2d");
      if (!ctx) continue;
      ctx.drawImage(c, 0, 0);
      const data = ctx.getImageData(0, 0, tmp.width, tmp.height).data;
      for (let i = 3; i < data.length; i += 4) if (data[i] > 16) count++;
    }
    return count;
  }, position);

const readDeckOrder = async (page) => (await deckMeta(page)).order;

async function expectIndicator(page, text) {
  await waitIndicator(page, text);
  await page.waitForTimeout(400);
  assert.equal(
    (await page.locator('[data-role="slide-indicator"]').textContent())?.trim(),
    text,
    "The current slide must not change once scrolling settles",
  );
}

async function insertFromPlusMenu(page, action, expectedLabel) {
  await page.click('button[data-action="insert"]');
  const row = page.locator(`[data-insert-action="${action}"]`);
  assert.equal((await row.textContent())?.trim(), expectedLabel);
  await row.click();
}

async function checkNarrowPaneInserts(page) {
  await setViewWidth(page, 376, 860);
  await scrollEdge(page, false, 400);
  const before = await readDeckOrder(page);
  const total = before.length;
  await expectIndicator(page, `1 / ${total}`);

  for (const [action, label, expected] of [
    ["add-slide-before", "Add slide before 1", `1 / ${total + 1}`],
    ["add-slide-after", "Add slide after 1", `2 / ${total + 2}`],
    ["add-slide-after", "Add slide after 2", `3 / ${total + 3}`],
  ]) {
    await insertFromPlusMenu(page, action, label);
    await expectIndicator(page, expected);
  }
  const after = await readDeckOrder(page);
  assert.deepEqual(after.slice(3), before, "Existing slides must keep their order");
  assert.ok(after.slice(0, 3).every((key) => key >= 1_000_000_000 && !before.includes(key)));

  await page.click('button[data-tool="eraser"]');
  await page.locator('.slide-ink-slide[data-slide="4"]').click({ position: { x: 40, y: 40 } });
  await expectIndicator(page, `4 / ${total + 3}`);

  for (let left = 2; left >= 0; left--) {
    await page.click('button[data-action="undo"]');
    await waitIndicator(page, `/ ${total + left}`, { suffix: true });
  }
  assert.deepEqual(await readDeckOrder(page), before);
}

withSession(
  "insert-slides",
  async ({ page, vaultDir, extra: { importedOrigBytes, importedPath, importedDeckId } }) => {
    const screenshots = [];
    await page.setViewportSize({ width: 1366, height: 900 });
    await openDeck(page, "Imported.pdf", { settleMs: 350 });

    await page.click('[data-tool="pen-2"]');
    await drawMouseStrokeOnSlide(page, 2, 160);
    await drawMouseStrokeOnSlide(page, 3, 160);

    await attachSlideObjects(page, {
      deckPath: "Imported.pdf",
      imageFile: "e2e-pin.png",
      pngBase64: OBJECT_PNG_BASE64,
      flush: true,
      objects: [
        { slide: 2, id: "obj-img-slide-2", type: "image", file: "e2e-pin.png", x: 80, y: 220, width: 120, height: 90 },
        {
          slide: 3,
          id: "obj-txt-slide-3",
          type: "text",
          text: "Kept on original slide 3",
          font: "sans",
          size: 20,
          color: "#15803d",
          x: 100,
          y: 240,
          width: 280,
          height: 60,
        },
      ],
    });

    const clickAddSlide = async (action, expectedIndicator) => {
      await page.click('button[data-action="add-slide"]');
      await page.waitForSelector('[data-testid="add-slide-popover"]', { timeout: 5000 });
      await page.click(`[data-insert-action="${action}"]`);
      await waitIndicator(page, expectedIndicator);
    };

    await scrollEdge(page, false, 250);
    await clickAddSlide("add-slide-before", "1 / 4");
    await scrollToSlide(page, 2, 250);
    await clickAddSlide("add-slide-after", "3 / 5");
    await scrollEdge(page, true, 250);
    assert.equal((await page.locator('[data-testid="add-page-btn"]').textContent())?.trim(), "Add slide");
    await page.click('[data-testid="add-page-btn"]');
    await waitIndicator(page, "6 / 6");

    const orderAfterThree = await page.evaluate(() => {
      const view = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view;
      return {
        order: view.getPageOrder(),
        slide2ObjIds: view.slideInks.get(2)?.objects?.map((o) => o.id) ?? [],
        slide3ObjIds: view.slideInks.get(3)?.objects?.map((o) => o.id) ?? [],
      };
    });
    assert.equal(orderAfterThree.order.length, 6);
    assert.ok([0, 2, 5].every((i) => orderAfterThree.order[i] >= 1_000_000_000));
    assert.deepEqual([orderAfterThree.order[1], orderAfterThree.order[3], orderAfterThree.order[4]], [1, 2, 3]);
    assert.deepEqual(orderAfterThree.slide2ObjIds, ["obj-img-slide-2"]);
    assert.deepEqual(orderAfterThree.slide3ObjIds, ["obj-txt-slide-3"]);

    const blankMiddlePixels = await countNonTransparentInkPixels(page, 3);
    await scrollToSlide(page, 4, 350);
    const shiftedSlide2Pixels = await countNonTransparentInkPixels(page, 4);
    await scrollToSlide(page, 5, 350);
    const shiftedSlide3Pixels = await countNonTransparentInkPixels(page, 5);
    assert.equal(blankMiddlePixels, 0, "Inserted blank slide should have 0 ink pixels before drawing");
    assert.ok(shiftedSlide2Pixels > 50, `Shifted original slide 2 must keep visible pixels, got ${shiftedSlide2Pixels}`);
    assert.ok(shiftedSlide3Pixels > 50, `Shifted original slide 3 must keep visible pixels, got ${shiftedSlide3Pixels}`);

    const endKey = orderAfterThree.order[5];
    await drawMouseStrokeOnSlide(page, 6, 150);
    await flushDeckSaves(page);
    const endInkPixels = await countNonTransparentInkPixels(page, 6);
    assert.ok(endInkPixels > 20, `Drawn ink on new slide must appear, got ${endInkPixels}`);
    const endSlideJson = await readSlideJson(resolve(vaultDir, "Slide Ink", importedDeckId, `slide-${endKey}.json`));
    assert.equal(endSlideJson.slide, endKey);
    assert.equal(endSlideJson.strokes.length, 1);

    await page.click('[data-action="undo"]');
    await page.waitForTimeout(250);
    await page.click('[data-action="undo"]');
    await waitIndicator(page, "/ 5", { suffix: true });
    await page.click('[data-action="redo"]');
    await waitIndicator(page, "/ 6", { suffix: true });
    assert.equal((await readDeckOrder(page))[5], endKey, "Redo must restore the exact same page key");
    await page.click('[data-action="redo"]');
    await page.waitForTimeout(250);

    const quickPair = await page.evaluate(() => {
      const view = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view;
      return Promise.all([view.insertSlide(2), view.insertSlide(2)]);
    });
    assert.ok(quickPair[0] >= 1_000_000_000 && quickPair[1] >= 1_000_000_000);
    assert.notEqual(quickPair[0], quickPair[1]);
    await waitIndicator(page, "/ 8", { suffix: true });

    const writePagesConflict = (key, after, offsetMs) =>
      writeFile(
        resolve(vaultDir, "Slide Ink", importedDeckId, "pages 2.json"),
        JSON.stringify(
          {
            version: 1,
            basePages: 3,
            pages: [{ key, after, style: "blank", width: 720, height: 450, insertedAt: Date.now() + offsetMs, updatedAt: Date.now() + offsetMs }],
          },
          null,
          2,
        ),
      );
    const openConflictKey = 1_000_000_801;
    await writePagesConflict(openConflictKey, 3, 5000);
    await page.waitForFunction(
      (k) => window.app.workspace.getLeavesOfType("slide-ink-deck")[0]?.view?.getPageOrder()?.includes(k),
      openConflictKey,
      { timeout: 10000 },
    );

    const assertImportedTexts = (texts, label) => {
      assert.equal(texts.length, 9, label);
      for (const [idx, expected] of [
        [3, "Imported Slide One"],
        [5, "Imported Slide Two"],
        [6, "Imported Slide Three"],
      ]) {
        assert.ok(texts[idx].includes(expected));
      }
    };
    const exportedPdfRel = await exportDeck(page, "pdf");
    assert.equal(exportedPdfRel, "Imported (ink).pdf");
    const exportedPdfTexts = await extractPdfPageTexts(await readFile(resolve(vaultDir, exportedPdfRel)));
    assertImportedTexts(exportedPdfTexts);
    assert.equal(exportedPdfTexts[0], "");

    await closeDecks(page, { flush: true, drain: true, waitMs: 350 });

    const diskAfterClose = await readFile(importedPath);
    assertBytesPrefix(diskAfterClose, importedOrigBytes, "PDF on disk must keep original bytes as exact prefix");
    assertImportedTexts(await extractPdfPageTexts(diskAfterClose), "PDF on disk must contain all 9 slides in order");

    const removeOutcome = await page.evaluate(() =>
      window.app.plugins.plugins["slide-ink"].pdfInkCoordinator.removeInkFromPdf({ pdfPath: "Imported.pdf" }),
    );
    assert.ok(
      removeOutcome.status === "removed" || removeOutcome.status === "unchanged",
      `Unexpected removeInkFromPdf outcome: ${JSON.stringify(removeOutcome)}`,
    );
    const diskAfterRemove = await readFile(importedPath);
    assertBytesPrefix(diskAfterRemove, importedOrigBytes, "Original bytes prefix must remain intact after removing ink");
    assert.equal(
      (await PDFDocument.load(diskAfterRemove)).getPageCount(),
      9,
      "Removing ink must keep all inserted slides in the PDF",
    );

    const closedConflictKey = 1_000_000_802;
    await writePagesConflict(closedConflictKey, 0, 9000);
    await openDeck(page, "Imported.pdf", { settleMs: 350 });
    const orderAfterReopen = await readDeckOrder(page);
    assert.equal(orderAfterReopen.length, 10);
    assert.equal(orderAfterReopen[0], closedConflictKey);

    await openDeck(page, "TalkNotes.pptx", { settleMs: 350 });
    const pptxInsertedKey = await deckCall(page, "insertSlide", 2);
    assert.ok(pptxInsertedKey >= 1_000_000_000);
    await drawMouseStrokeOnSlide(page, 2, 130);
    await drawMouseStrokeOnSlide(page, 3, 130);
    await flushDeckSaves(page);

    const exportedPptxRel = await exportDeck(page, "pptx");
    assert.equal(exportedPptxRel?.slideCount, 3);
    const outZip = unzipSync(new Uint8Array(await waitForFile(resolve(vaultDir, exportedPptxRel.path))));
    const sldIds = [...strFromU8(outZip["ppt/presentation.xml"]).matchAll(/<p:sldId\b[^>]*r:id="(rId\d+)"/g)].map((m) => m[1]);
    assert.equal(sldIds.length, 3, "Exported PPTX must have 3 slides in presentation order");
    const presRels = strFromU8(outZip["ppt/_rels/presentation.xml.rels"]);
    const orderedSlideXmls = sldIds.map((rid) => {
      const m = new RegExp(`Id="${rid}"[^>]*Target="([^"]+)"`).exec(presRels);
      assert.ok(m?.[1], `Missing rel target for ${rid}`);
      return strFromU8(outZip[`ppt/${m[1]}`]);
    });
    assert.ok(orderedSlideXmls[0].includes("PPTX Slide One"));
    assert.ok(!orderedSlideXmls[1].includes("PPTX Slide Two"));
    assert.ok(orderedSlideXmls[2].includes("PPTX Slide Two"));

    await presentDeck(page, { preferredMode: "dual", disableNativeFullscreen: true }, '[data-present-role="presenter"]');
    await page.waitForFunction(
      () => document.querySelector('[data-role="speaker-notes"]')?.textContent?.includes("Notes for slide"),
      undefined,
      { timeout: 10000 },
    );

    const readSpeakerNote = async () => (await page.locator('[data-role="speaker-notes"]').textContent())?.trim();
    await page.click('[data-present-action="overview"]');
    await page.waitForSelector('[data-role="slide-overview"]', { timeout: 5000 });
    assert.equal(await page.locator(".slide-ink-overview-card").count(), 3, "Overview must display all 3 slides");
    await page.click('.slide-ink-overview-card[data-overview-slide="2"]');
    await page.waitForTimeout(250);
    assert.equal(await readSpeakerNote(), "No notes for this slide");

    for (const [clicks, expected] of [
      [["next"], "Notes for slide two"],
      [["prev", "prev"], "Notes for slide one"],
    ]) {
      for (const action of clicks) await page.click(`[data-present-action="${action}"]`);
      await page.waitForTimeout(250);
      assert.equal(await readSpeakerNote(), expected);
    }

    await page.click('[data-present-action="next"]');
    await page.click('[data-present-action="next"]');
    await page.waitForTimeout(200);
    await page.click('[data-present-action="exit"]');
    await waitGone(page, '[data-present-role="presenter"]', 8000);
    const meta = await deckMeta(page);
    assert.deepEqual({ slide: meta.currentSlide, pageKey: meta.pageKey }, { slide: 3, pageKey: 2 });

    await openDeck(page, "Deck60.pdf", { settleMs: 350 });
    const rotatedSizeCheck = await page.evaluate(async () => {
      const view = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view;
      const key = await view.insertSlide(3);
      return { key, width: Math.round(view.slots[2].size.width), height: Math.round(view.slots[2].size.height) };
    });
    assert.ok(rotatedSizeCheck.key >= 1_000_000_000);
    assert.equal(rotatedSizeCheck.width, 450, "Inserted slide after rotated page 2 must match displayed width 450");
    assert.equal(rotatedSizeCheck.height, 720, "Inserted slide after rotated page 2 must match displayed height 720");

    await openDeck(page, "Legacy013.pdf", { settleMs: 350 });
    const legacyCheck = await page.evaluate(async () => {
      const view = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view;
      const snap = () => ({
        order: view.getPageOrder(),
        s1: view.slideInks.get(1)?.strokes.map((s) => s.id) ?? [],
        s2: view.slideInks.get(2)?.strokes.map((s) => s.id) ?? [],
      });
      const before = snap();
      const key = await view.insertSlide(2);
      return { before, key, after: snap() };
    });
    assert.deepEqual(legacyCheck.before, { order: [1, 2], s1: ["000000001-legacy001"], s2: ["000000002-legacy002"] });
    assert.deepEqual(legacyCheck.after, {
      order: [1, legacyCheck.key, 2],
      s1: ["000000001-legacy001"],
      s2: ["000000002-legacy002"],
    });

    for (const [file, expectedToken, refuseMsg] of [
      ["Encrypted.pdf", "password protected", "Encrypted PDF must refuse insertSlide"],
      ["ReadOnly.pdf", "read-only", "Read-only PDF must refuse insertSlide"],
    ]) {
      await openDeck(page, file, { settleMs: 350 });
      const res = await page.evaluate(async () => {
        const view = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view;
        const key = await view.insertSlide(2);
        return { key, count: view.slots.length, notices: Array.from(document.querySelectorAll(".notice"), (n) => n.textContent?.trim() ?? "") };
      });
      assert.equal(res.key, null, refuseMsg);
      assert.equal(res.count, 1);
      assert.ok(
        res.notices.some((t) => t.toLowerCase().includes(expectedToken)),
        `Expected ${expectedToken} notice, got ${JSON.stringify(res.notices)}`,
      );
    }

    await openDeck(page, "Imported.pdf", { settleMs: 350 });
    await page.evaluate(() => {
      for (const el of document.querySelectorAll(".notice")) el.remove();
    });
    for (const width of ALL_TOOLBAR_WIDTHS) {
      await setViewWidth(page, width, 840);
      const fit = await measureToolbarFit(page);
      for (const [k, expected, label] of [
        ["overlap", false, "Toolbar overlapped"],
        ["clipped", false, "Toolbar clipped"],
        ["all44", true, "Toolbar buttons < 44px"],
        ["singleRow", true, "Toolbar wrapped"],
      ]) {
        assert.equal(fit[k], expected, `${label} at ${width}px: ${JSON.stringify(fit)}`);
      }
      if (width >= 740) {
        assert.equal(fit.hasAddSlideBtn, true, `Wide toolbar must show add-slide button at ${width}px`);
      } else {
        assert.equal(fit.hasAddSlideBtn, false, `Compact toolbar must not show add-slide button at ${width}px`);
        assert.equal(fit.hasInsertBtn, true, `Compact toolbar must show + insert button at ${width}px`);
      }
    }

    await checkNarrowPaneInserts(page);

    for (const theme of ["light", "dark"]) {
      await setTheme(page, theme);
      for (const width of SHOT_WIDTHS) {
        await setViewWidth(page, width, 860);
        const isWide = width >= 740;
        await page.click(isWide ? 'button[data-action="add-slide"]' : 'button[data-action="insert"]');
        const popSel = isWide ? '[data-testid="add-slide-popover"]' : '[data-testid="insert-popover"]';
        await page.waitForSelector(popSel, { timeout: 5000 });
        const popMetrics = await page.evaluate((sel) => {
          const tb = document.querySelector(".slide-ink-toolbar").getBoundingClientRect();
          const pop = document.querySelector(sel);
          const popRect = pop.getBoundingClientRect();
          const rows = Array.from(pop.querySelectorAll("button.slide-ink-menu-row-btn"));
          return {
            inBounds: popRect.left >= tb.left - 1 && popRect.right <= tb.right + 1,
            allRows44: rows.every((r) => r.getBoundingClientRect().height >= 43.5),
            firstTwo: rows.slice(0, 2).map((r) => r.textContent?.trim()),
            hasDivider: Boolean(pop.querySelector(".slide-ink-popover-divider")),
          };
        }, popSel);
        assert.equal(popMetrics.inBounds, true, `Popover out of bounds at ${width}px (${theme})`);
        assert.equal(popMetrics.allRows44, true, `Popover rows < 44px at ${width}px (${theme})`);
        const shownNumber = (await page.locator('[data-role="slide-indicator"]').textContent())?.trim().split(" / ")[0];
        assert.deepEqual(popMetrics.firstTwo, [`Add slide before ${shownNumber}`, `Add slide after ${shownNumber}`]);
        if (!isWide) assert.equal(popMetrics.hasDivider, true, `Expected divider in + popover at ${width}px`);

        await takeShot(page, SHOT_DIR, `popover-${theme}-${width}px.png`, screenshots);
        await page.keyboard.press("Escape");
        await waitGone(page, popSel, 3000);
        await takeShot(page, SHOT_DIR, `new-slide-${theme}-${width}px.png`, screenshots);
      }
    }

    console.log(
      JSON.stringify({
        suite: "e2e-insert-slides",
        importedOrderCount: orderAfterReopen.length,
        pptxExportMode: exportedPptxRel.mode,
        rotatedSize: rotatedSizeCheck,
        widthsChecked: ALL_TOOLBAR_WIDTHS,
        screenshots,
      }),
    );
  },
  {
    nativeMenus: false,
    shotDir: SHOT_DIR,
    beforeLaunch: async ({ vaultDir }) => {
      const writeDeckMeta = async (deckId, extra) => {
        const dir = resolve(vaultDir, "Slide Ink", deckId);
        await mkdir(dir, { recursive: true });
        await writeFile(
          resolve(dir, "deck.json"),
          JSON.stringify({ version: 1, deckId, updatedAt: new Date().toISOString(), ...extra }, null, 2),
        );
        return dir;
      };

      const importedOrigBytes = await buildLabeledPdf(["Imported Slide One", "Imported Slide Two", "Imported Slide Three"]);
      const importedPath = resolve(vaultDir, "Imported.pdf");
      await writeFile(importedPath, importedOrigBytes);
      const importedDeckId = sha16(importedOrigBytes);

      const pptxBytes = buildPptx(
        [
          { title: "PPTX Slide One", notes: "Notes for slide one" },
          { title: "PPTX Slide Two", notes: "Notes for slide two" },
        ],
        { themeName: "E2E" },
      );
      const pptxPdfBytes = await buildLabeledPdf(["PPTX Slide One", "PPTX Slide Two"], { height: 405 });
      const pptxPath = resolve(vaultDir, "TalkNotes.pptx");
      const pptxPdfPath = resolve(vaultDir, "TalkNotes.pptx.pdf");
      await writeFile(pptxPath, pptxBytes);
      await writeFile(pptxPdfPath, pptxPdfBytes);
      const earlier = new Date(Date.now() - 10_000);
      const later = new Date(Date.now() - 2_000);
      await utimes(pptxPath, earlier, earlier);
      await utimes(pptxPdfPath, later, later);
      await writeDeckMeta(sha16(pptxPdfBytes), { deckPath: "TalkNotes.pptx.pdf", sourcePath: "TalkNotes.pptx" });

      const legacyBytes = await buildLabeledPdf(["Legacy 0.1.3 One", "Legacy 0.1.3 Two"]);
      await writeFile(resolve(vaultDir, "Legacy013.pdf"), legacyBytes);
      const legacyDir = await writeDeckMeta(sha16(legacyBytes), { deckPath: "Legacy013.pdf" });
      for (const [slide, id, color, points] of [
        [1, "000000001-legacy001", "#dc2626", [80, 120, 0.5, 0, 260, 180, 0.5, 16]],
        [2, "000000002-legacy002", "#1d4ed8", [90, 140, 0.5, 0, 280, 200, 0.5, 16]],
      ]) {
        await writeFile(
          resolve(legacyDir, `slide-000${slide}.json`),
          JSON.stringify({
            version: 1,
            slide,
            size: { width: 720, height: 450 },
            strokes: [{ id, tool: "pen", color, width: 3, pressure: false, points }],
            deleted: [],
          }),
        );
      }

      await writeFile(resolve(vaultDir, "Encrypted.pdf"), await buildEncryptedOwnerPdf());
      const readOnlyPath = resolve(vaultDir, "ReadOnly.pdf");
      await writeFile(readOnlyPath, await buildLabeledPdf(["Read Only Slide"]));
      await chmod(readOnlyPath, 0o444);
      return { importedOrigBytes, importedPath, importedDeckId, readOnlyPath };
    },
    onFinally: ({ extra }) => chmod(extra.readOnlyPath, 0o644).catch(() => undefined),
  },
);
