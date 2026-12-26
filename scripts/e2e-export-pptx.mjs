import assert from "node:assert/strict";
import { readFile, utimes, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import {
  OBJECT_PNG_BASE64,
  buildLabeledPdf,
  buildPptx,
  expectPdfObjects,
  expectPptxParts,
  makeSampleSlideObjects,
} from "./e2e-fixtures.mjs";
import {
  SLIDE1_HOST,
  assertNoLeaks,
  attachSlideObjects,
  drawMouseStroke,
  execCommand,
  exportDeck,
  openDeck,
  readActivityLog,
  setTheme,
  takeShot,
} from "./e2e-page.mjs";
import { assertBytesEqual, waitForFile, withSession } from "./e2e-setup.mjs";

const SHOT_DIR = resolve(".test-vault/pptx-e2e-screenshots");

withSession(
  "export-pptx",
  async ({ page, vaultDir, extra: { srcPptxPath, srcPptxBytes } }) => {
    const screenshots = [];
    await page.setViewportSize({ width: 1200, height: 820 });
    await openDeck(page, "LectureDeck.pptx", { extraPaths: ["LectureDeck.pptx.pdf"], settleMs: 400 });

    const stroke = (offsetY) => drawMouseStroke(page, SLIDE1_HOST, { offsetX: 10, offsetY, dx: 180, dy: 0, wave: 20 });
    await page.click('[data-tool="highlighter"]');
    await stroke(100);
    await page.click('[data-tool="pen-2"]');
    await stroke(160);
    await page.waitForTimeout(300);

    const exportBtn = page.locator('[data-action="export-deck"]').first();
    await exportBtn.waitFor({ state: "visible", timeout: 10000 });
    await exportBtn.click();

    const menuItems = page.locator(".menu .menu-item");
    await menuItems.first().waitFor({ state: "visible", timeout: 5000 });
    const menuTexts = await menuItems.allTextContents();
    assert.ok(menuTexts.some((t) => t.includes("PDF with ink")), `Missing PDF with ink option: ${JSON.stringify(menuTexts)}`);
    assert.ok(menuTexts.some((t) => t.includes("PowerPoint with ink")), `Missing PowerPoint with ink option: ${JSON.stringify(menuTexts)}`);

    await takeShot(page, SHOT_DIR, "export-menu-light.png", screenshots);
    await page.locator(".menu .menu-item", { hasText: "PowerPoint with ink" }).click();

    const annotatedOut1 = resolve(vaultDir, "LectureDeck (ink).pptx");
    expectPptxParts(await waitForFile(annotatedOut1), {
      includes: [
        ["Real Obsidian Slide One", "Original text must remain editable"],
        ['name="Slide Ink 1"', "Annotated slide must contain Slide Ink 1"],
        ['name="Slide Ink 2"', "Annotated slide must contain Slide Ink 2"],
      ],
      excludes: [["<p:grpSp>", "Ink shapes must not be wrapped in p:grpSp"]],
      hasMarker: "Exported package must carry SlideInkExport marker",
    });
    assertBytesEqual(await readFile(srcPptxPath), srcPptxBytes, "Source .pptx must never be modified");

    await execCommand(page, "slide-ink:export-pptx");
    const annotatedOut2 = resolve(vaultDir, "LectureDeck (ink) 2.pptx");
    expectPptxParts(await waitForFile(annotatedOut2), {
      includes: [['name="Slide Ink 1"', "Command export must produce annotated copy with ink"]],
    });

    await attachSlideObjects(page, {
      deckPath: "LectureDeck.pptx.pdf",
      imageFile: "e2e-magenta.png",
      pngBase64: OBJECT_PNG_BASE64,
      objects: makeSampleSlideObjects("e2e-object", "e2e-magenta.png"),
      exportPptx: true,
    });

    const objectsOut = resolve(vaultDir, "LectureDeck (ink) 3.pptx");
    const { entries: objEntries } = expectPptxParts(await waitForFile(objectsOut, 20000), {
      includes: [
        ["<p:pic>", "Object export must contain a real picture"],
        ['txBox="1"', "Object export must contain an editable text box"],
        ["Object caption", "Text box text must be editable text"],
        ["こんにちは", "Non-Latin text must stay in the editable text box"],
        ['name="Slide Ink Picture 1"', "Picture shape name missing"],
        ['name="Slide Ink Text 1"', "Text shape name missing"],
      ],
    });
    assert.ok(objEntries["ppt/media/image1.png"]?.byteLength > 40, "Picture media part missing");
    assert.ok(strFromU8(objEntries["ppt/slides/_rels/slide1.xml.rels"]).includes('Target="../media/image1.png"'), "Picture relationship missing");
    assert.ok(strFromU8(objEntries["[Content_Types].xml"]).includes('Extension="png"'), "PNG content type missing");
    assertBytesEqual(await readFile(srcPptxPath), srcPptxBytes, "Source .pptx must never be modified by object export");

    await exportDeck(page, "pdf");
    const objectsPdfOut = resolve(vaultDir, "LectureDeck.pptx (ink).pdf");
    await expectPdfObjects(await waitForFile(objectsPdfOut, 15000), {
      exactImages: [2, "Exported PDF must embed the picture once and rasterize the non-Latin text"],
      includes: [["Object caption", "Exported PDF must contain the text box text"]],
    });

    await setTheme(page, "dark", 300);
    await openDeck(page, "PictureSlides.pdf", { settleMs: 400 });
    await page.click('[data-tool="pen-1"]');
    await stroke(140);
    await page.waitForTimeout(300);

    await exportBtn.click();
    await menuItems.first().waitFor({ state: "visible", timeout: 5000 });
    await takeShot(page, SHOT_DIR, "export-menu-dark.png", screenshots);
    await page.locator(".menu .menu-item", { hasText: "PowerPoint with ink" }).click();

    const picturesOut1 = resolve(vaultDir, "PictureSlides (ink).pptx");
    const { entries: picEntries1 } = expectPptxParts(await waitForFile(picturesOut1, 20000), {
      includes: [['name="Slide Ink 1"', "Picture slide 1 must include Slide Ink 1"]],
      excludes: [["<p:grpSp>", "Picture slide ink shapes must not be grouped"]],
      hasMarker: "Picture export must carry SlideInkExport marker",
    });
    for (const s of [1, 2, 3]) assert.ok(picEntries1[`ppt/media/slide${s}.jpg`]?.byteLength > 1000, `Missing slide${s} image`);

    await execCommand(page, "slide-ink:export-pptx");
    const picturesOut2 = resolve(vaultDir, "PictureSlides (ink) 2.pptx");
    const picEntries2 = unzipSync(new Uint8Array(await waitForFile(picturesOut2, 20000)));
    assert.ok(picEntries2["ppt/media/slide1.jpg"]?.byteLength > 1000, "Command picture export missing slide1 image");

    await exportBtn.click();
    await page.locator(".menu .menu-item", { hasText: "PDF with ink" }).click();
    const pdfOut = resolve(vaultDir, "PictureSlides (ink).pdf");
    await waitForFile(pdfOut, 15000);

    const log = await readActivityLog(page);
    const exportEvents = log.events.filter((e) => e.type === "export_result");
    assert.ok(exportEvents.some((e) => e.ok && e.format === "pptx" && e.mode === "annotated"), `Expected annotated pptx export_result event, got: ${JSON.stringify(exportEvents)}`);
    assert.ok(exportEvents.some((e) => e.ok && e.format === "pptx" && e.mode === "pictures"), `Expected pictures pptx export_result event, got: ${JSON.stringify(exportEvents)}`);
    assertNoLeaks(log.serialized, ["LectureDeck", "PictureSlides"], "Activity log");

    console.log(
      JSON.stringify(
        {
          suite: "e2e-export-pptx",
          annotatedHeaderOut: annotatedOut1,
          annotatedCommandOut: annotatedOut2,
          picturesHeaderOut: picturesOut1,
          picturesCommandOut: picturesOut2,
          objectsOut,
          objectsPdfOut,
          pdfMenuOut: pdfOut,
          exportEventsCount: exportEvents.length,
          screenshots,
        },
        null,
        2,
      ),
    );
  },
  {
    nativeMenus: false,
    shotDir: SHOT_DIR,
    beforeLaunch: async ({ vaultDir }) => {
      const srcPptxBytes = buildPptx(["Real Obsidian Slide One", "Real Obsidian Slide Two"], { themeName: "E2E" });
      const srcPptxPath = resolve(vaultDir, "LectureDeck.pptx");
      const convertedPdfPath = resolve(vaultDir, "LectureDeck.pptx.pdf");
      await writeFile(srcPptxPath, srcPptxBytes);
      await writeFile(convertedPdfPath, await buildLabeledPdf(["Real Obsidian Slide One", "Real Obsidian Slide Two"], { height: 405 }));
      const earlier = new Date(Date.now() - 10_000);
      const later = new Date(Date.now() - 2_000);
      await utimes(srcPptxPath, earlier, earlier);
      await utimes(convertedPdfPath, later, later);
      await writeFile(
        resolve(vaultDir, "PictureSlides.pdf"),
        await buildLabeledPdf(["Picture Slide 1", "Picture Slide 2 Rotated", "Picture Slide 3"], { height: 405, rotatePage2: true }),
      );
      return { srcPptxPath, srcPptxBytes };
    },
  },
);
