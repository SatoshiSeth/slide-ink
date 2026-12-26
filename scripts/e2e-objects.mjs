import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expectPdfObjects, expectPptxParts } from "./e2e-fixtures.mjs";
import {
  SLIDE1_CANVAS,
  closeDecks,
  collapseSplits,
  dragMouse,
  exportDeck,
  flushDeckSaves,
  measureToolbarFit,
  openDeck,
  penStroke,
  presentDeck,
  removeInkFromPdf,
  scrollEdge,
  scrollToSlide,
  setTheme,
  setViewport,
  takeShot,
  touchDrag,
} from "./e2e-page.mjs";
import { assertBytesEqual, assertBytesPrefix, readSlideJson, waitForFile, withSession } from "./e2e-setup.mjs";

const SHOT_DIR = resolve(".test-vault/screenshots");
const WIDTHS = [1366, 951, 376];
const setWidth = (page, width) => setViewport(page, width, width <= 400 ? 740 : 860, 350);

const readDeckState = (page) =>
  page.evaluate(() => {
    const view = window.app.workspace.getLeavesOfType("slide-ink-deck")[0]?.view;
    const ink = view?.slideInks?.get(1);
    return {
      size: ink?.size ?? null,
      strokes: ink?.strokes ?? [],
      objects: (ink?.objects ?? []).map((o) => ({ ...o })),
      layers: (view?.objectsController?.getLayers() ?? []).map((l) => ({ ...l })),
      currentSlide: view?.getCurrentSlide?.() ?? 1,
      activeTool: window.app.plugins.plugins["slide-ink"].getSettings().activeTool,
    };
  });

const toClient = (box, size, x, y) => [box.x + (x / size.width) * box.width, box.y + (y / size.height) * box.height];

const sampleCanvasPixel = (page, canvasSelector, fx, fy) =>
  page.evaluate(
    ({ sel, u, v }) => {
      const c = document.querySelector(sel);
      const ctx = c?.getContext("2d");
      if (!ctx || c.width <= 0 || c.height <= 0) return null;
      const px = Math.max(0, Math.min(c.width - 1, Math.round(u * c.width)));
      const py = Math.max(0, Math.min(c.height - 1, Math.round(v * c.height)));
      return Array.from(ctx.getImageData(px, py, 1, 1).data);
    },
    { sel: canvasSelector, u: fx, v: fy },
  );

const isMagenta = (px) => Boolean(px) && px[0] > 180 && px[1] < 90 && px[2] > 120 && px[2] < 180 && px[3] > 100;
const isCream = (px) => Boolean(px) && px[0] > 235 && px[1] > 225 && px[2] < 225 && px[2] > 150 && px[3] > 100;

async function openInsertMenu(page) {
  const wide = page.locator('button[data-action="insert-image"]');
  await ((await wide.isVisible().catch(() => false)) ? wide : page.locator('button[data-action="insert"]')).click();
  await page.waitForSelector(".slide-ink-insert-popover", { timeout: 4000 });
}

async function sendEscape(page) {
  await page.evaluate(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  await page.waitForTimeout(150);
}

async function openLayersPanel(page) {
  const direct = page.locator('button[data-action="layers"]');
  if (await direct.isVisible().catch(() => false)) {
    await direct.click();
  } else {
    await openInsertMenu(page);
    await page.click('[data-insert-action="layers"]');
  }
  await page.waitForSelector('[data-testid="layers-panel"]', { timeout: 4000 });
}

async function closeLayersPanel(page) {
  const panel = page.locator('[data-testid="layers-panel"]');
  if (await panel.isVisible().catch(() => false)) await sendEscape(page);
  if (await panel.isVisible().catch(() => false)) {
    await page.evaluate(() => {
      const ctrl = window.app.workspace.getLeavesOfType("slide-ink-deck")[0]?.view?.objectsController;
      if (ctrl?.isLayersPanelOpen()) ctrl.toggleLayersPanel();
    });
    await page.waitForTimeout(150);
  }
}

async function screenshotWidths(page, name, { before, after } = {}) {
  const paths = [];
  for (const width of WIDTHS) {
    await setWidth(page, width);
    if (before) await before();
    for (const theme of ["light", "dark"]) {
      await setTheme(page, theme, 300);
      await takeShot(page, SHOT_DIR, `objects-${name}-${width}-${theme}.png`, paths);
    }
    await setTheme(page, "light", 300);
    if (after) await after();
  }
  await setWidth(page, 1366);
  return paths;
}

withSession(
  "objects",
  async ({ page, vaultDir, pdfPath, pdfBytes, deckId, extra: { slide1JsonPath, layersJsonPath, imagesDir } }) => {
    const screenshots = [];
    const wait = (ms) => page.waitForTimeout(ms);
    const cdp = await page.context().newCDPSession(page);
    await setViewport(page, 1366, 900);
    await openDeck(page, "Deck60.pdf", { waitSelector: SLIDE1_CANVAS });
    await collapseSplits(page);
    await wait(400);

    const inLayers = async (fn) => {
      await openLayersPanel(page);
      await fn();
      await closeLayersPanel(page);
    };
    const clickLayerBtn = (action, id) => page.click(`[data-layer-action="${action}"][data-layer-id="${id}"]`);
    const findObj = (st, type) => st.objects.find((o) => o.type === type);
    const findLayer = (st, id) => st.layers.find((l) => l.id === id);
    const center = (o) => [o.x + o.width / 2, o.y + o.height / 2];
    const exitActivePresentation = async () => {
      await page.evaluate(() =>
        window.app.plugins.plugins["slide-ink"].getActivePresentation()?.exit().then(() => undefined),
      );
      await wait(600);
    };

    screenshots.push(...(await screenshotWidths(page, "toolbar")));
    screenshots.push(
      ...(await screenshotWidths(page, "insert-menu", {
        before: () => openInsertMenu(page),
        after: () => sendEscape(page),
      })),
    );

    const pngDataUrl = await page.evaluate(() => {
      const c = document.createElement("canvas");
      [c.width, c.height] = [320, 200];
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#d61f8c";
      ctx.fillRect(0, 0, 320, 200);
      ctx.fillStyle = "#7c1d6f";
      ctx.fillRect(24, 24, 120, 60);
      return c.toDataURL("image/png");
    });
    const pngPath = resolve(vaultDir, "Objects Image.png");
    await writeFile(pngPath, Buffer.from(pngDataUrl.split(",")[1], "base64"));

    await setWidth(page, 1366);
    await openInsertMenu(page);
    const chooserPromise = page.waitForEvent("filechooser", { timeout: 5000 }).catch(() => null);
    await page.click('[data-insert-action="system-image"]');
    const chooser = await chooserPromise;
    if (chooser) await chooser.setFiles(pngPath);
    else await page.setInputFiles('[data-testid="image-file-input"]', pngPath);

    let state = null;
    for (const deadline = Date.now() + 8000; Date.now() < deadline; ) {
      state = await readDeckState(page);
      if (state.objects.filter((o) => o.type === "image").length === 1) break;
      await wait(120);
    }
    const imageObject = findObj(state, "image");
    assert.ok(imageObject, "Expected an image object after inserting a picture");
    const imageBytes = await readFile(resolve(imagesDir, imageObject.file)).catch(() => null);
    assert.ok(imageBytes && imageBytes.byteLength > 0, "Picture bytes should be saved by hash");
    await wait(400);

    const imageSize = (await readDeckState(page)).size;
    const sampleHost = (hostSel, x, y) => sampleCanvasPixel(page, `${hostSel} canvas`, x / imageSize.width, y / imageSize.height);
    screenshots.push(...(await screenshotWidths(page, "image-selected")));

    let notesLayer = null;
    await inLayers(async () => {
      await page.click('[data-layer-action="add"]');
      await wait(250);
      state = await readDeckState(page);
      assert.equal(state.layers.length, 2, "Adding a layer should create a second layer");
      notesLayer = state.layers.find((l) => l.id !== "layer-1");
      assert.ok(notesLayer, "Expected a new layer id");
      await clickLayerBtn("rename", notesLayer.id);
      const renameInput = page.locator(`[data-layer-rename="${notesLayer.id}"]`);
      await renameInput.fill("Notes");
      await renameInput.press("Enter");
      await wait(200);
    });

    await page.click('button[data-tool="text"]');
    const slideBox = await page.locator('.slide-ink-slide[data-slide="1"]').first().boundingBox();
    assert.ok(slideBox, "Expected slide 1 box");
    await page.mouse.click(...toClient(slideBox, imageSize, 70, 60));
    await page.waitForSelector('[data-testid="text-box-editor"]', { timeout: 5000 });
    await page.fill('[data-testid="text-box-textarea"]', "Layered notes");
    for (const action of ["bold", "font-serif", "size-inc", "align-center", "bullets", "background"]) {
      await page.click(`[data-format-action="${action}"]`);
    }
    await page.click('[data-bg="#fef9c3"]');
    await wait(200);
    screenshots.push(...(await screenshotWidths(page, "text-editor")));

    await page.click('[data-format-action="done"]');
    await wait(400);
    state = await readDeckState(page);
    const textObject = findObj(state, "text");
    assert.ok(textObject, "Expected a text object after finishing the editor");
    assert.deepEqual(
      {
        text: textObject.text,
        font: textObject.font,
        bold: textObject.bold,
        bullets: textObject.bullets,
        background: textObject.background,
        layer: textObject.layer,
      },
      { text: "Layered notes", font: "serif", bold: true, bullets: true, background: "#fef9c3", layer: notesLayer.id },
    );
    screenshots.push(...(await screenshotWidths(page, "text-selected")));

    await page.keyboard.press("Escape");
    await page.click('button[data-tool="select"]');
    const [imageNow, textNow] = [findObj(state, "image"), findObj(state, "text")];
    const [ix, iy] = toClient(slideBox, imageSize, ...center(imageNow));
    const [tx, ty] = toClient(slideBox, imageSize, textNow.x + textNow.width * 0.9, textNow.y + textNow.height * 0.5);
    await page.mouse.click(tx, ty);
    await page.keyboard.down("Shift");
    await page.mouse.click(ix, iy);
    await page.keyboard.up("Shift");
    const selected = await page.evaluate(() =>
      window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view.selectionController.getActiveSelection(),
    );
    assert.equal(selected?.selection.ids.length, 2, "Shift-click should select the image and the text box");

    await dragMouse(page, ix, iy, ix + 60, iy + 30, { holdEndMs: 80, waitMs: 400 });
    state = await readDeckState(page);
    const [movedImage, movedText] = [findObj(state, "image"), findObj(state, "text")];
    assert.ok(movedImage.x > imageNow.x + 20, "Group move should move the image");
    assert.ok(movedText.x > textNow.x + 20, "Group move should move the text box");
    assert.equal(movedImage.origin, imageNow.id, "Moved image should keep origin");
    assert.equal(movedText.origin, textNow.id, "Moved text should keep origin");

    await page.keyboard.press("Escape");
    await page.mouse.click(...toClient(slideBox, imageSize, ...center(movedImage)));
    await wait(200);
    const imageBeforeResize = findObj(await readDeckState(page), "image");
    const scale = slideBox.width / imageSize.width;
    const [seX, seY] = toClient(
      slideBox,
      imageSize,
      imageBeforeResize.x + imageBeforeResize.width,
      imageBeforeResize.y + imageBeforeResize.height,
    );
    await dragMouse(page, seX, seY, seX + 60, seY + 36, { holdEndMs: 80, waitMs: 400 });
    let imageAfterResize = findObj(await readDeckState(page), "image");
    assert.ok(
      imageAfterResize.width > imageBeforeResize.width + 20 / scale,
      `Resize should widen the image (${imageBeforeResize.width} -> ${imageAfterResize.width})`,
    );

    const [rotX, rotY] = toClient(
      slideBox,
      imageSize,
      imageAfterResize.x + imageAfterResize.width / 2,
      imageAfterResize.y - Math.max(16, 28 / scale),
    );
    await dragMouse(page, rotX, rotY, rotX + 70, rotY + 40, { holdEndMs: 80, waitMs: 400 });
    imageAfterResize = findObj(await readDeckState(page), "image");
    assert.ok(Math.abs(imageAfterResize.rotation ?? 0) > 3, "Rotate handle should rotate the image");
    screenshots.push(...(await screenshotWidths(page, "image-handles")));

    await setWidth(page, 376);
    const rawNarrow = await measureToolbarFit(page, { includeBar: true });
    const narrowMetrics = {
      toolbarOverflow: rawNarrow.toolbarOverflow,
      toolbarSingleRow: rawNarrow.singleRow,
      toolbarAll44: rawNarrow.all44,
      barVisible: rawNarrow.barVisible,
      barInBounds: rawNarrow.barInBounds,
      barAll44: rawNarrow.barAll44,
    };
    for (const [k, expected, label] of [
      ["toolbarOverflow", false, "Toolbar overflowed at 376px"],
      ["toolbarSingleRow", true, "Toolbar wrapped at 376px"],
      ["toolbarAll44", true, "Toolbar buttons under 44px"],
      ["barVisible", true, "Selection bar missing at 376px"],
      ["barInBounds", true, "Selection bar clipped at 376px"],
      ["barAll44", true, "Selection bar buttons under 44px"],
    ]) {
      assert.equal(narrowMetrics[k], expected, `${label}: ${JSON.stringify(narrowMetrics)}`);
    }
    await setWidth(page, 1366);
    await page.keyboard.press("Escape");

    screenshots.push(
      ...(await screenshotWidths(page, "layers", {
        before: () => openLayersPanel(page),
        after: () => closeLayersPanel(page),
      })),
    );

    const toggleHide = () =>
      inLayers(async () => {
        await clickLayerBtn("toggle-hide", notesLayer.id);
        await wait(300);
      });
    await toggleHide();
    state = await readDeckState(page);
    assert.equal(findLayer(state, notesLayer.id)?.hidden, true, "Layer hide should be saved");
    const deckHostSel = '.slide-ink-slide[data-slide="1"] .slide-ink-ink-host';
    const textCenter = { x: movedText.x + movedText.width * 0.85, y: movedText.y + movedText.height * 0.12 };
    const hiddenPixel = await sampleHost(deckHostSel, textCenter.x, textCenter.y);
    assert.equal(isCream(hiddenPixel), false, `Hidden layer text must not paint (${JSON.stringify(hiddenPixel)})`);

    await toggleHide();
    const shownPixel = await sampleHost(deckHostSel, textCenter.x, textCenter.y);
    assert.equal(isCream(shownPixel), true, `Visible layer text must paint (${JSON.stringify(shownPixel)})`);

    await inLayers(async () => {
      await page.click(`.slide-ink-layer-row[data-layer-id="${notesLayer.id}"] .slide-ink-layer-main`);
      await clickLayerBtn("toggle-lock", notesLayer.id);
      await wait(250);
    });

    await page.keyboard.press("1");
    const beforeBlocked = await readDeckState(page);
    await penStroke(cdp, page, [
      [slideBox.x + slideBox.width * 0.7, slideBox.y + slideBox.height * 0.75],
      [slideBox.x + slideBox.width * 0.78, slideBox.y + slideBox.height * 0.8],
    ]);
    await wait(300);
    assert.equal((await readDeckState(page)).strokes.length, beforeBlocked.strokes.length, "Locked layer must not accept ink");
    const noticeText = await page.locator(".notice").last().textContent().catch(() => "");
    assert.ok((noticeText ?? "").toLowerCase().includes("locked"), `Locked layer should show a quiet message (${noticeText})`);

    await inLayers(async () => {
      await clickLayerBtn("toggle-lock", notesLayer.id);
      await wait(250);
      await clickLayerBtn("move-down", notesLayer.id);
      await wait(250);
      const reordered = await readDeckState(page);
      assert.ok(
        (findLayer(reordered, notesLayer.id)?.order ?? 0) < (findLayer(reordered, "layer-1")?.order ?? 0),
        "Move down should change layer order",
      );
    });

    await inLayers(async () => {
      await clickLayerBtn("delete", notesLayer.id);
      await page.waitForSelector('[data-testid="layers-panel"]');
      const confirm = page.locator('[data-modal-action="confirm-delete-layer"]');
      if (await confirm.isVisible().catch(() => false)) await confirm.click();
      await wait(400);
      state = await readDeckState(page);
      assert.equal(findLayer(state, notesLayer.id)?.deleted, true, "Layer delete should be saved");
      assert.equal(state.objects.filter((o) => o.type === "text").length, 0, "Deleting a layer removes its text box");
    });

    await page.click('button[data-tool="select"]');
    await page.keyboard.press("Meta+z");
    await wait(600);
    state = await readDeckState(page);
    assert.equal(findLayer(state, notesLayer.id)?.deleted, undefined, "Undo restores the layer");
    const restoredText = findObj(state, "text");
    assert.ok(restoredText, "Undo restores the deleted text box");
    assert.equal(restoredText.origin, textNow.id, "Restored text keeps origin");
    assert.notEqual(restoredText.id, textNow.id, "Restored text gets a new id");

    await flushDeckSaves(page);
    await wait(400);
    const savedInk = await readSlideJson(slide1JsonPath);
    const savedLayers = await readSlideJson(layersJsonPath);
    assert.ok(
      savedInk.objects.some((o) => o.type === "text" && o.origin === textNow.id),
      "Restored object should be saved with its origin",
    );
    assert.equal(
      findLayer(savedLayers, notesLayer.id)?.deleted,
      undefined,
      "Restored layer should be saved without a deleted flag",
    );

    await closeDecks(page, { waitMs: 250 });
    await openDeck(page, "Deck60.pdf", { newLeaf: true, waitSelector: SLIDE1_CANVAS, settleMs: 500 });
    const reopened = await readDeckState(page);
    assert.equal(reopened.layers.length, 2, "Both layers should exist after reopening");
    assert.notEqual(findLayer(reopened, notesLayer.id)?.deleted, true, "Restored layer survives reopening");
    assert.ok(
      reopened.objects.some((o) => o.type === "text" && o.origin === textNow.id),
      "Restored text box survives reopening",
    );

    await toggleHide();
    await presentDeck(
      page,
      { preferredMode: "single", disableNativeFullscreen: true },
      '.slide-ink-present-overlay[data-present-mode="single"] .slide-ink-present-ink-host canvas',
    );
    await wait(500);

    const [visibleImage, hiddenTextBox] = [findObj(reopened, "image"), findObj(reopened, "text")];
    const presentHostSel = '.slide-ink-present-overlay[data-present-mode="single"] .slide-ink-present-ink-host';
    const imagePresentPixel = await sampleHost(presentHostSel, ...center(visibleImage));
    assert.equal(isMagenta(imagePresentPixel), true, `Presenting should show images (${JSON.stringify(imagePresentPixel)})`);
    const textPresentPixel = await sampleHost(
      presentHostSel,
      hiddenTextBox.x + hiddenTextBox.width * 0.85,
      hiddenTextBox.y + hiddenTextBox.height * 0.12,
    );
    assert.equal(isCream(textPresentPixel), false, `Presenting must hide hidden text boxes (${JSON.stringify(textPresentPixel)})`);

    const overlayBox = await page.locator(".slide-ink-present-overlay[data-present-mode='single']").boundingBox();
    const [holdX, holdY] = [overlayBox.x + overlayBox.width / 2, overlayBox.y + overlayBox.height / 2];
    await touchDrag(cdp, page, Array.from({ length: 7 }, (_, i) => [holdX + i * 8, holdY + i * 4]), { holdStartMs: 600 });
    await wait(200);
    await exitActivePresentation();
    const afterPresent = await readDeckState(page);
    assert.equal(findObj(afterPresent, "image").id, visibleImage.id, "Presenting must not pick up or move objects");

    await scrollToSlide(page, 8, 400);
    await presentDeck(page, { preferredMode: "single", disableNativeFullscreen: true }, ".slide-ink-present-ink-host canvas");
    await page.mouse.move(400, 300);
    await page.mouse.move(420, 320);
    await page.click('.slide-ink-present-bar [data-present-action="overview"]');
    await page.waitForSelector(".slide-ink-overview", { timeout: 5000 });
    await page.locator('[data-overview-slide="1"]').scrollIntoViewIfNeeded();
    await page.waitForSelector('[data-overview-slide="1"].is-loaded', { timeout: 10000 });
    const [cx, cy] = center(visibleImage);
    const overviewPixel = await sampleCanvasPixel(
      page,
      '[data-overview-slide="1"] .slide-ink-overview-ink',
      cx / imageSize.width,
      cy / imageSize.height,
    );
    assert.equal(
      isMagenta(overviewPixel),
      true,
      `The overview should load pictures of slides that were not opened (${JSON.stringify(overviewPixel)})`,
    );
    await exitActivePresentation();
    await scrollEdge(page, false, 500);

    await inLayers(async () => {
      await page.click('.slide-ink-layer-row[data-layer-id="layer-1"] .slide-ink-layer-main');
      await wait(200);
    });

    await page.click('button[data-tool="text"]');
    await page.mouse.click(...toClient(slideBox, imageSize, 430, 330));
    await page.waitForSelector('[data-testid="text-box-editor"]', { timeout: 5000 });
    await page.fill('[data-testid="text-box-textarea"]', "Visible caption");
    await page.click('[data-format-action="done"]');
    await wait(400);
    state = await readDeckState(page);
    const visibleText = state.objects.find((o) => o.type === "text" && o.text === "Visible caption");
    assert.ok(visibleText, "Expected a visible text box on layer 1");
    assert.equal(visibleText.layer, "layer-1");
    assert.equal(findLayer(state, notesLayer.id)?.hidden, true, "Notes layer stays hidden");
    await flushDeckSaves(page);
    await wait(300);

    const pdfExportPath = await exportDeck(page, "pdf");
    assert.ok(pdfExportPath, "PDF export with objects must create a file");
    await expectPdfObjects(await waitForFile(resolve(vaultDir, pdfExportPath), 60000), {
      minImages: [1, "Exported PDF must embed the picture"],
      includes: [["Visible caption", "Exported PDF must contain the visible text box"]],
      excludes: [["Layered notes", "Exported PDF must leave out the hidden layer text"]],
    });

    const pptxExportPath = (await exportDeck(page, "pptx"))?.path ?? null;
    assert.ok(pptxExportPath, "PPTX export with objects must create a file");
    const { entries: pptxEntries } = expectPptxParts(await waitForFile(resolve(vaultDir, pptxExportPath), 60000), {
      includes: [
        ["<p:pic>", "Exported PPTX must contain a real picture"],
        ['txBox="1"', "Exported PPTX must contain an editable text box"],
        ["Visible caption", "Exported PPTX must contain the visible text box"],
      ],
      excludes: [["Layered notes", "Exported PPTX must leave out the hidden layer text"]],
    });
    assert.ok(
      Object.keys(pptxEntries).some((name) => name.startsWith("ppt/media/object")),
      "Exported PPTX must embed the picture bytes",
    );

    await page.keyboard.press("1");
    await penStroke(cdp, page, [
      [slideBox.x + slideBox.width * 0.62, slideBox.y + slideBox.height * 0.62],
      [slideBox.x + slideBox.width * 0.72, slideBox.y + slideBox.height * 0.66],
    ]);
    await flushDeckSaves(page);
    await wait(650);
    await page.evaluate(async () => {
      await window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view.triggerPdfInkSync("manual");
      await window.app.plugins.plugins["slide-ink"].pdfInkCoordinator.drain();
    });
    await wait(500);
    const pdfWithInk = await readFile(pdfPath);
    const originalBytes = Buffer.from(pdfBytes);
    assert.notEqual(Buffer.compare(pdfWithInk, originalBytes), 0, "Writing ink must change the deck PDF");
    assertBytesPrefix(pdfWithInk, originalBytes, "Writing ink must keep the original PDF bytes as the prefix");

    await removeInkFromPdf(page);
    await wait(500);
    assertBytesEqual(await readFile(pdfPath), originalBytes, "Remove ink must restore the exact original PDF bytes");

    console.log(
      JSON.stringify({
        suite: "e2e-objects",
        deckId,
        image: { file: visibleImage.file, bytes: imageBytes.byteLength },
        text: { font: textObject.font, background: textObject.background, layer: textObject.layer },
        textOrigin: restoredText.origin,
        layers: afterPresent.layers.map((l) => ({ id: l.id, name: l.name, hidden: l.hidden, order: l.order })),
        presenting: { imageVisible: true, hiddenTextHidden: true, pickedUp: false },
        narrowMetrics,
        exports: { pdf: pdfExportPath, pptx: pptxExportPath, inkWritten: true, removedExact: true },
        screenshots,
      }),
    );
  },
  {
    shotDir: SHOT_DIR,
    beforeLaunch: async ({ vaultDir, deckId }) => {
      const inkDir = resolve(vaultDir, "Slide Ink", deckId);
      const slide1JsonPath = resolve(inkDir, "slide-0001.json");
      await mkdir(inkDir, { recursive: true });
      await writeFile(
        slide1JsonPath,
        JSON.stringify({ version: 1, slide: 1, size: { width: 720, height: 450 }, strokes: [], deleted: [] }),
      );
      return { slide1JsonPath, layersJsonPath: resolve(inkDir, "layers.json"), imagesDir: resolve(inkDir, "images") };
    },
  },
);
