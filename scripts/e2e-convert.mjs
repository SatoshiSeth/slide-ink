import assert from "node:assert/strict";
import { access, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { buildLabeledPdf, buildPptx } from "./e2e-fixtures.mjs";
import {
  SLIDE1_HOST,
  assertNoLeaks,
  closeDecks,
  deckMeta,
  drawMouseStroke,
  openDeck,
  readActivityLog,
  waitIndicator,
} from "./e2e-page.mjs";
import {
  assertBytesEqual,
  sha256,
  sleep,
  waitForFile,
  withSession,
} from "./e2e-setup.mjs";

function readSourceLine(pdfBytes) {
  const head = Buffer.from(pdfBytes).subarray(0, 256).toString("latin1");
  return head.split(/\r?\n/)[1] ?? "";
}

async function fileExists(absPath) {
  try {
    await access(absPath);
    return true;
  } catch {
    return false;
  }
}

withSession(
  "convert",
  async ({ page, vaultDir, extra: { talkV1Bytes, foreignPdfBytes } }) => {
    await page.setViewportSize({ width: 1200, height: 820 });

    await openDeck(page, "Talk.pptx");
    await waitIndicator(page, "1 / 2");

    const talkPdfPath = resolve(vaultDir, "Talk.pptx.pdf");
    const firstPdfBytes = await waitForFile(talkPdfPath);
    assert.equal(readSourceLine(firstPdfBytes), `%SlideInkSource ${sha256(talkV1Bytes)}`);
    assertBytesEqual(await readFile(resolve(vaultDir, "Talk.pptx")), talkV1Bytes, "Source .pptx must stay unchanged");

    await drawMouseStroke(page, SLIDE1_HOST, { offsetY: 110, steps: 8 });
    await page.waitForTimeout(300);
    const beforeClose = await deckMeta(page);
    assert.equal(beforeClose.strokes, 1);
    assert.ok(beforeClose.deckId);

    await closeDecks(page, { flush: true, drain: true });

    await openDeck(page, "Talk.pptx");
    await waitIndicator(page, "1 / 2");
    const reopened = await deckMeta(page);
    assert.equal(reopened.deckId, beforeClose.deckId, "Reopening unchanged .pptx must keep the same deck id");
    assert.equal(reopened.strokes, 1, "Ink must still be there after close and reopen");

    await closeDecks(page, { flush: true, drain: true });

    const talkV2Bytes = buildPptx(
      ["Updated Slide One", "Updated Slide Two", "Added Slide Three"],
      { themeName: "ConvertE2E", fullTheme: true },
    );
    await writeFile(resolve(vaultDir, "Talk.pptx"), talkV2Bytes);
    await sleep(500);

    await openDeck(page, "Talk.pptx", {
      waitSelector: '[data-testid="slide-ink-carry-ink-modal"]',
      waitTimeoutMs: 15000,
      fireAndForget: true,
    });
    await page.click('[data-testid="carry-ink-keep-btn"]');
    await page.waitForSelector(SLIDE1_HOST, { timeout: 15000 });
    await waitIndicator(page, "1 / 3");

    const afterChange = await deckMeta(page);
    assert.notEqual(afterChange.deckId, beforeClose.deckId, "Changed source must create a new deck id");
    assert.equal(afterChange.slideCount, 3);
    assert.equal(afterChange.strokes, 1, "Carrying ink over must preserve drawn strokes");

    const secondPdfBytes = await readFile(talkPdfPath);
    assert.equal(readSourceLine(secondPdfBytes), `%SlideInkSource ${sha256(talkV2Bytes)}`);

    await closeDecks(page, { flush: true, drain: true });
    const bytesBeforeRename = await readFile(talkPdfPath);

    await page.evaluate(async () => {
      const file = window.app.vault.getAbstractFileByPath("Talk.pptx");
      if (!file) throw new Error("Talk.pptx missing before rename");
      await window.app.fileManager.renameFile(file, "RenamedTalk.pptx");
    });

    const renamedPdfPath = resolve(vaultDir, "RenamedTalk.pptx.pdf");
    const renamedPdfBytes = await waitForFile(renamedPdfPath, 10000);
    assert.equal(await fileExists(talkPdfPath), false, "Old Talk.pptx.pdf must move on rename");
    assertBytesEqual(renamedPdfBytes, bytesBeforeRename, "Moved PDF must keep exact bytes");

    await openDeck(page, "RenamedTalk.pptx");
    await waitIndicator(page, "1 / 3");
    const afterRename = await deckMeta(page);
    assert.equal(afterRename.deckId, afterChange.deckId);
    assert.equal(afterRename.strokes, 1);

    await closeDecks(page, { flush: true, drain: true });

    await openDeck(page, "Broken.pptx", {
      waitSelector: '[data-testid="retry-convert-btn"]',
      waitTimeoutMs: 10000,
    });
    const errorText = (await page.locator(".slide-ink-status-card").textContent()) ?? "";
    assert.ok(errorText.includes("Try again"), `Expected Try again button in error card: ${errorText}`);
    assert.equal(await fileExists(resolve(vaultDir, "Broken.pptx.pdf")), false);

    await openDeck(page, "Foreign.pptx");
    await waitIndicator(page, "1 / 1");
    assertBytesEqual(
      await readFile(resolve(vaultDir, "Foreign.pptx.pdf")),
      foreignPdfBytes,
      "Foreign PDF must never be overwritten",
    );

    const log = await readActivityLog(page);
    const convEvents = log.events.filter((e) => e.type === "pptx_converted");
    assert.ok(convEvents.some((e) => e.ok === true), "Expected successful pptx_converted event");
    assert.ok(
      convEvents.some((e) => e.ok === false && e.errorCode === "damaged"),
      "Expected failed damaged pptx_converted event",
    );
    assertNoLeaks(log.serialized, ["Talk", "RenamedTalk", "Broken", "Foreign"], "Activity log");

    console.log(
      JSON.stringify({
        suite: "e2e-convert",
        firstDeckId: beforeClose.deckId,
        updatedDeckId: afterChange.deckId,
        renamedKeptDeckId: afterRename.deckId === afterChange.deckId,
        convertEvents: convEvents.length,
      }),
    );
  },
  {
    beforeLaunch: async ({ vaultDir }) => {
      const talkV1Bytes = buildPptx(["Slide One", "Slide Two"], {
        themeName: "ConvertE2E",
        fullTheme: true,
      });
      await writeFile(resolve(vaultDir, "Talk.pptx"), talkV1Bytes);
      await writeFile(resolve(vaultDir, "Broken.pptx"), "damaged pptx bytes");

      const foreignPptxBytes = buildPptx(["Foreign Source"], {
        themeName: "ConvertE2E",
        fullTheme: true,
      });
      const foreignPdfBytes = await buildLabeledPdf(["Existing User PDF"], { height: 405 });
      await writeFile(resolve(vaultDir, "Foreign.pptx"), foreignPptxBytes);
      await writeFile(resolve(vaultDir, "Foreign.pptx.pdf"), foreignPdfBytes);

      return { talkV1Bytes, foreignPdfBytes };
    },
  },
);
