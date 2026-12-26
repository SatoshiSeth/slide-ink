import assert from "node:assert/strict";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PDFDocument } from "pdf-lib";
import { addStyledPdfPage } from "./e2e-fixtures.mjs";
import {
  SLIDE1_HOST,
  assertNoLeaks,
  captureThemedSizes,
  closeDecks,
  closeModals,
  collapseSplits,
  deckCall,
  deckMeta,
  drawMouseStroke,
  execCommand,
  exportDeck,
  openDeck,
  readActivityLog,
  scrollEdge,
  setTheme,
  setViewport,
  takeShot,
  waitGone,
  waitIndicator,
} from "./e2e-page.mjs";
import { withSession } from "./e2e-setup.mjs";

const SHOT_DIR = resolve(".test-vault/new-deck-screenshots");
const MODAL_SIZES = [[1366, 1024], [1024, 1366], [507, 1024], [376, 812]];

async function appendSyncedPageOnDisk(pdfPath, deckId, style) {
  const raw = await readFile(pdfPath);
  const match = /%SlideInk\s+(\{[^\r\n]+\})/.exec(raw.subarray(Math.max(0, raw.length - 512)).toString("latin1"));
  let baseBytes = raw;
  if (match) {
    try {
      const rec = JSON.parse(match[1]);
      if (typeof rec.original === "number" && rec.original > 0 && rec.original < raw.length) baseBytes = raw.subarray(0, rec.original);
    } catch {
      void 0;
    }
  }
  const doc = await PDFDocument.load(baseBytes);
  addStyledPdfPage(doc, 960, 540, style);
  const saved = await doc.save();
  await writeFile(pdfPath, Buffer.concat([Buffer.from(saved), Buffer.from(`\n%SlideInk ${JSON.stringify({ id: deckId, style })}\n`, "utf8")]));
}

withSession(
  "new-deck-e2e",
  async ({ page, vaultDir }) => {
    const screenshots = [];
    await page.setViewportSize({ width: 1200, height: 840 });

    assert.equal(await page.evaluate(() => Boolean(document.querySelector('[aria-label="New deck"]'))), true, "Expected New deck ribbon icon");
    await execCommand(page, "slide-ink:new-deck");
    await page.waitForSelector('[data-testid="slide-ink-new-deck-modal"]', { timeout: 5000 });

    const modalChecks = await page.evaluate(() => {
      const modal = document.querySelector('[data-testid="slide-ink-new-deck-modal"]');
      const input = modal.querySelector('[data-testid="new-deck-name-input"]');
      const styleCards = Array.from(modal.querySelectorAll(".slide-ink-style-card"));
      return {
        defaultName: input.value,
        fontSize: Number.parseFloat(getComputedStyle(input).fontSize),
        inputHeight: Math.round(input.getBoundingClientRect().height),
        minBtnHeight: Math.min(...Array.from(modal.querySelectorAll("button"), (b) => Math.round(b.getBoundingClientRect().height))),
        styleCount: styleCards.length,
        hasSvgPreviews: styleCards.every((c) => Boolean(c.querySelector("svg"))),
      };
    });
    assert.equal(modalChecks.defaultName, "Untitled deck");
    assert.ok(modalChecks.fontSize >= 16, `Input text must be >= 16px, got ${modalChecks.fontSize}`);
    assert.ok(modalChecks.inputHeight >= 44, `Input height must be >= 44px, got ${modalChecks.inputHeight}`);
    assert.ok(modalChecks.minBtnHeight >= 44, `Buttons must be >= 44px, got ${modalChecks.minBtnHeight}`);
    assert.equal(modalChecks.styleCount, 3);
    assert.equal(modalChecks.hasSvgPreviews, true);

    await page.click('[data-testid="new-deck-style-lined"]');
    await page.waitForTimeout(150);
    const stillOpen = await page.evaluate(() => ({
      modalPresent: Boolean(document.querySelector('[data-testid="slide-ink-new-deck-modal"]')),
      linedChecked: document.querySelector('[data-testid="new-deck-style-lined"]')?.getAttribute("aria-checked") === "true",
    }));
    assert.equal(stillOpen.modalPresent, true, "Style click must not submit modal");
    assert.equal(stillOpen.linedChecked, true, "Lined style must become selected");

    screenshots.push(
      ...(await captureThemedSizes(page, SHOT_DIR, {
        sizes: MODAL_SIZES,
        nameFor: (t, w, h) => `new-deck-modal-${t}-${w}x${h}.png`,
        waitMs: 300,
        afterResize: async (w, h, theme) => {
          if (w <= 520) await collapseSplits(page);
          await page.waitForTimeout(300);
          const overflow = await page.evaluate(() => {
            const modal = document.querySelector('[data-testid="slide-ink-new-deck-modal"]');
            return modal ? modal.scrollWidth - modal.clientWidth : 0;
          });
          assert.ok(overflow <= 2, `New deck modal overflowed at ${w}x${h} (${theme}): ${overflow}px`);
        },
      })),
    );

    await setTheme(page, "light");
    await setViewport(page, 1200, 840, 250);

    await page.fill('[data-testid="new-deck-name-input"]', "Physics: Week 1 / Notes?");
    await page.click('[data-testid="new-deck-create-btn"]');
    await page.waitForSelector(SLIDE1_HOST, { timeout: 15000 });
    await page.waitForSelector('[data-testid="add-page-btn"]', { state: "visible", timeout: 5000 });

    const createdDeckInfo = {
      ...(await deckMeta(page)),
      indicator: (await page.locator('[data-role="slide-indicator"]').textContent())?.trim(),
      addBtnHeight: await page.evaluate(() => Math.round(document.querySelector('[data-testid="add-page-btn"]').getBoundingClientRect().height)),
    };
    assert.equal(createdDeckInfo.path, "Physics Week 1 Notes.pdf");
    assert.match(createdDeckInfo.deckId, /^[0-9a-f]{16}$/);
    assert.equal(createdDeckInfo.canAddPage, true);
    assert.equal(createdDeckInfo.indicator, "1 / 1");
    assert.ok(createdDeckInfo.addBtnHeight >= 44, `Add page button must be >= 44px, got ${createdDeckInfo.addBtnHeight}`);

    await deckCall(page, "setZoomCentered", 1.3);
    await page.waitForTimeout(300);
    await drawMouseStroke(page, SLIDE1_HOST, { offsetY: 90, dx: 150, dy: 26, clipScroller: true });
    await drawMouseStroke(page, SLIDE1_HOST, { offsetY: 160, offsetX: 20, dx: 150, dy: 26, clipScroller: true });
    await page.waitForTimeout(250);

    const slide1IdsBeforeAdd = (await deckMeta(page, { slideKey: 1 })).strokeIds;
    assert.equal(slide1IdsBeforeAdd.length, 2, `Expected 2 strokes on slide 1: ${JSON.stringify(slide1IdsBeforeAdd)}`);

    const addResults = await page.evaluate(() => {
      const view = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view;
      return Promise.all([view.addPage(), view.addPage(), view.addPage()]);
    });
    assert.deepEqual(addResults, [2, 3, 4], "Three rapid addPage calls must resolve in order");
    await page.waitForSelector('.slide-ink-slide[data-slide="4"] .slide-ink-ink-host', { timeout: 10000 });
    await page.waitForTimeout(400);

    const afterThree = await deckMeta(page, { slideKey: 1 });
    assert.deepEqual(
      {
        deckId: afterThree.deckId,
        slideCount: afterThree.slideCount,
        zoom: afterThree.zoom,
        canUndo: afterThree.canUndo,
        indicator: (await page.locator('[data-role="slide-indicator"]').textContent())?.trim(),
        slide1Ids: afterThree.strokeIds,
      },
      { deckId: createdDeckInfo.deckId, slideCount: 4, zoom: 1.3, canUndo: true, indicator: "4 / 4", slide1Ids: slide1IdsBeforeAdd },
    );

    await page.click('[data-tool="pen-1"]');
    await drawMouseStroke(page, '.slide-ink-slide[data-slide="4"] .slide-ink-ink-host', { offsetY: 110, offsetX: 10, dx: 150, dy: 26, clipScroller: true });
    await page.waitForTimeout(250);

    const slide4Info = await page.evaluate(async () => {
      const view = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view;
      await view.flushPendingSaves();
      const key = view.slots[3]?.pageKey;
      return { key, ids: key !== undefined ? (view.slideInks.get(key)?.strokes.map((s) => s.id) ?? []) : [] };
    });
    const slide4Key = slide4Info.key;
    const slide4IdsBeforeClose = slide4Info.ids;
    assert.ok(slide4Key >= 1_000_000_000, `Expected inserted key for slide 4, got ${slide4Key}`);
    assert.equal(slide4IdsBeforeClose.length, 1, "Expected 1 stroke on slide 4");

    await deckCall(page, "setZoomCentered", 1);
    await scrollEdge(page, true, 400);

    screenshots.push(
      ...(await captureThemedSizes(page, SHOT_DIR, {
        sizes: [[1366, 1024], [376, 812]],
        nameFor: (t, w, h) => `deck-add-page-${t}-${w}x${h}.png`,
        waitMs: 350,
        afterResize: async (w) => {
          if (w <= 520) await collapseSplits(page);
          await scrollEdge(page, true);
        },
      })),
    );

    await setTheme(page, "light");
    await setViewport(page, 1200, 840, 250);

    const assertDeckSlides = async (expectedCount, { matchPath = null, expectSameId = true } = {}) => {
      const m1 = await deckMeta(page, { slideKey: 1, matchPath });
      const m4 = await deckMeta(page, { slideKey: slide4Key, matchPath });
      if (expectSameId) assert.equal(m1.deckId, createdDeckInfo.deckId);
      else assert.notEqual(m1.deckId, createdDeckInfo.deckId);
      assert.equal(m1.slideCount, expectedCount);
      assert.deepEqual(m1.strokeIds, slide1IdsBeforeAdd);
      assert.deepEqual(m4.strokeIds, slide4IdsBeforeClose);
      return m1;
    };

    await closeDecks(page, { flush: true, waitMs: 400 });
    await openDeck(page, createdDeckInfo.path);
    await assertDeckSlides(4);

    await appendSyncedPageOnDisk(resolve(vaultDir, createdDeckInfo.path), createdDeckInfo.deckId, "lined");
    await waitIndicator(page, "/ 5", { suffix: true });
    await assertDeckSlides(5);

    const dupRelPath = "Physics Week 1 Notes copy.pdf";
    const DUP_MODAL = '[data-testid="slide-ink-duplicate-modal"]';
    await cp(resolve(vaultDir, createdDeckInfo.path), resolve(vaultDir, dupRelPath));
    const openNewLeafAsync = (relPath) => openDeck(page, relPath, { newLeaf: true, waitSelector: null, fireAndForget: true });

    await openNewLeafAsync(dupRelPath);
    await page.waitForSelector(DUP_MODAL, { timeout: 10000 });
    const dupModalCopy = await page.evaluate(() => {
      const m = document.querySelector('[data-testid="slide-ink-duplicate-modal"]');
      return {
        question: m.querySelector(".slide-ink-duplicate-question")?.textContent?.trim(),
        hint: m.querySelector(".slide-ink-duplicate-hint")?.textContent?.trim(),
        shareText: m.querySelector('[data-testid="duplicate-share-btn"]')?.textContent?.trim(),
        separateText: m.querySelector('[data-testid="duplicate-separate-btn"]')?.textContent?.trim(),
      };
    });
    assert.equal(dupModalCopy.question, "This looks like a copy of Physics Week 1 Notes.pdf. Should it have its own ink?");
    assert.ok(dupModalCopy.hint && dupModalCopy.hint.length > 0);
    assert.equal(dupModalCopy.shareText, "Share ink");
    assert.equal(dupModalCopy.separateText, "Use separate ink");

    await takeShot(page, SHOT_DIR, "duplicate-modal-light-1200x840.png", screenshots);
    await page.keyboard.press("Escape");
    await waitGone(page, DUP_MODAL);
    await page.waitForFunction(
      (origId) =>
        window.app.workspace
          .getLeavesOfType("slide-ink-deck")
          .some((l) => l.view.getDeckFile()?.path === "Physics Week 1 Notes copy.pdf" && l.view.getDeckId() === origId),
      createdDeckInfo.deckId,
      { timeout: 10000 },
    );

    await closeDecks(page, { matchPath: dupRelPath, waitMs: 250 });
    await openNewLeafAsync(dupRelPath);
    await page.waitForSelector(DUP_MODAL, { timeout: 10000 });
    await page.click('[data-testid="duplicate-share-btn"]');
    await waitGone(page, DUP_MODAL);
    await page.waitForTimeout(300);

    await closeDecks(page, { waitMs: 250 });
    for (const altPath of [createdDeckInfo.path, dupRelPath, createdDeckInfo.path, dupRelPath]) {
      await openDeck(page, altPath, { waitSelector: null, settleMs: 250 });
      const promptedAgain = await page.evaluate(() => Boolean(document.querySelector('[data-testid="slide-ink-duplicate-modal"]')));
      assert.equal(promptedAgain, false, `Share ink must be remembered when opening ${altPath}`);
    }

    const dupSeparateRelPath = "Physics Week 1 Notes separate.pdf";
    await cp(resolve(vaultDir, createdDeckInfo.path), resolve(vaultDir, dupSeparateRelPath));
    await openNewLeafAsync(dupSeparateRelPath);
    await page.waitForSelector(DUP_MODAL, { timeout: 10000 });
    await page.click('[data-testid="duplicate-separate-btn"]');
    await page.waitForFunction(
      (origId) =>
        window.app.workspace
          .getLeavesOfType("slide-ink-deck")
          .some((l) => l.view.getDeckFile()?.path === "Physics Week 1 Notes separate.pdf" && l.view.getDeckId() && l.view.getDeckId() !== origId && l.view.slots.length > 0),
      createdDeckInfo.deckId,
      { timeout: 10000 },
    );

    const dupForkInfo = await assertDeckSlides(5, { matchPath: dupSeparateRelPath, expectSameId: false });
    assert.equal(dupForkInfo.canAddPage, true);

    await closeDecks(page, { waitMs: 300 });
    const renamedRelPath = "Renamed Physics Notes.pdf";
    await page.evaluate(
      ({ oldPath, newPath }) => window.app.fileManager.renameFile(window.app.vault.getAbstractFileByPath(oldPath), newPath),
      { oldPath: createdDeckInfo.path, newPath: renamedRelPath },
    );
    await openDeck(page, renamedRelPath, { settleMs: 300 });
    assert.equal(
      await page.evaluate(() => Boolean(document.querySelector('[data-testid="slide-ink-duplicate-modal"]'))),
      false,
      "Plain rename must never ask duplicate modal",
    );
    await assertDeckSlides(5);

    const exportedPath = await exportDeck(page, "pdf");
    assert.equal(exportedPath, "Renamed Physics Notes (ink).pdf");
    const exportedBytes = await readFile(resolve(vaultDir, exportedPath));
    assert.equal((await PDFDocument.load(exportedBytes)).getPageCount(), 5);
    assert.equal(Buffer.from(exportedBytes).toString("latin1").includes("%SlideInk"), false);

    await openDeck(page, exportedPath);
    const exportedOpenCheck = {
      ...(await deckMeta(page)),
      addRowHidden: await page.evaluate(() => document.querySelector(".slide-ink-add-page-row")?.hidden ?? true),
      addBtnVisible: await page.evaluate(() => (document.querySelector('[data-testid="add-page-btn"]')?.getBoundingClientRect().height ?? 0) > 0),
    };
    assert.notEqual(exportedOpenCheck.deckId, createdDeckInfo.deckId);
    assert.equal(exportedOpenCheck.canAddPage, true);
    assert.equal(exportedOpenCheck.addRowHidden, false);
    assert.equal(exportedOpenCheck.addBtnVisible, true);
    assert.equal(exportedOpenCheck.strokes, 0);

    const openLecturesModal = async () => {
      await page.evaluate(() => void window.app.plugins.plugins["slide-ink"].openNewDeckModal(window.app.vault.getAbstractFileByPath("Lectures")));
      await page.waitForSelector('[data-testid="slide-ink-new-deck-modal"]', { timeout: 5000 });
    };
    const waitForDeckPath = (p) =>
      page.waitForFunction((expected) => window.app.workspace.getLeavesOfType("slide-ink-deck")[0]?.view?.getDeckFile()?.path === expected, p, { timeout: 10000 });

    await openLecturesModal();
    await page.click('[data-testid="new-deck-style-grid"]');
    await page.click('[data-testid="new-deck-create-btn"]');
    await waitForDeckPath("Lectures/Untitled deck.pdf");
    await page.waitForTimeout(350);
    await takeShot(page, SHOT_DIR, "grid-deck-light-1200x840.png", screenshots);

    await openLecturesModal();
    await page.click('[data-testid="new-deck-create-btn"]');
    await waitForDeckPath("Lectures/Untitled deck 2.pdf");

    await openDeck(page, "Deck60.pdf", { waitSelector: null });
    await waitIndicator(page, "1 / 60");
    assert.deepEqual(
      {
        canAddPage: (await deckMeta(page)).canAddPage,
        rowHidden: await page.evaluate(() => document.querySelector(".slide-ink-add-page-row")?.hidden ?? true),
        label: (await page.locator('[data-testid="add-page-btn"]').textContent())?.trim(),
      },
      { canAddPage: true, rowHidden: false, label: "Add slide" },
    );

    const logCheck = await readActivityLog(page);
    for (const type of ["deck_created", "slide_inserted", "duplicate_deck_forked"]) assert.ok(logCheck.types.includes(type));
    assertNoLeaks(logCheck.serialized, ["Physics", "Renamed", "Untitled deck", "Lectures", "Deck60"], "Activity log");

    await closeModals(page);
    console.log(
      JSON.stringify({
        suite: "e2e-new-deck",
        deckId: createdDeckInfo.deckId,
        dupDeckId: dupForkInfo.deckId,
        exportedPath,
        slide1Ids: slide1IdsBeforeAdd,
        slide4Ids: slide4IdsBeforeClose,
        logTypes: logCheck.types,
        screenshots,
      }),
    );
  },
  { shotDir: SHOT_DIR, beforeLaunch: ({ vaultDir }) => mkdir(resolve(vaultDir, "Lectures"), { recursive: true }) },
);
