import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { buildLabeledPdf } from "./e2e-fixtures.mjs";
import { SLIDE1_HOST, closeDecks, deckMeta, drawMouseStroke, openDeck, waitIndicator } from "./e2e-page.mjs";
import { withSession } from "./e2e-setup.mjs";

withSession(
  "undo-history",
  async ({ page }) => {
    const button = (action) => page.locator(`button[data-action="${action}"]`);
    const strokes = async () => (await deckMeta(page)).strokes;
    const press = async (action, expected) => {
      assert.equal(await button(action).isDisabled(), false, `${action} must be available`);
      await button(action).click();
      await page.waitForTimeout(120);
      assert.equal(await strokes(), expected, `Strokes after ${action}`);
    };

    await openDeck(page, "Deck60.pdf", { settleMs: 400 });
    await page.click('[data-tool="pen-1"]');
    await drawMouseStroke(page, SLIDE1_HOST, { offsetY: 90 });
    await drawMouseStroke(page, SLIDE1_HOST, { offsetY: 150 });
    assert.equal(await strokes(), 2);

    await openDeck(page, "Other.pdf", { settleMs: 400 });
    assert.equal(await button("undo").isDisabled(), true, "Another deck must not offer this deck's undo");
    await openDeck(page, "Deck60.pdf", { settleMs: 400 });
    await press("undo", 1);
    await press("undo", 0);
    await press("redo", 1);

    await openDeck(page, "Other.pdf", { settleMs: 400 });
    await openDeck(page, "Deck60.pdf", { settleMs: 400 });
    await press("redo", 2);
    await press("undo", 1);
    await press("undo", 0);
    assert.equal(await button("undo").isDisabled(), true);

    await drawMouseStroke(page, SLIDE1_HOST, { offsetY: 110 });
    await page.click('[data-tool="eraser"]');
    await drawMouseStroke(page, SLIDE1_HOST, { offsetY: 110 });
    assert.equal(await strokes(), 0, "The eraser must remove the stroke");
    await closeDecks(page, { flush: true, waitMs: 300 });
    await openDeck(page, "Deck60.pdf", { settleMs: 400 });
    await press("undo", 1);
    await press("undo", 0);
    await press("redo", 1);
    await press("redo", 0);
    await press("undo", 1);

    const total = (await deckMeta(page)).slideCount;
    await page.click('button[data-action="add-slide"]');
    await page.click('[data-insert-action="add-slide-after"]');
    await waitIndicator(page, `2 / ${total + 1}`);
    await openDeck(page, "Other.pdf", { settleMs: 400 });
    await openDeck(page, "Deck60.pdf", { settleMs: 400 });
    await button("undo").click();
    await waitIndicator(page, `/ ${total}`, { suffix: true });
    await button("redo").click();
    await waitIndicator(page, `/ ${total + 1}`, { suffix: true });
    assert.equal(await strokes(), 1);

    console.log(JSON.stringify({ suite: "e2e-undo-history", slides: total + 1 }));
  },
  {
    beforeLaunch: async ({ vaultDir }) =>
      writeFile(resolve(vaultDir, "Other.pdf"), await buildLabeledPdf(["Other deck"])),
  },
);
