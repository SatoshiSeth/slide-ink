import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { PDFDocument } from "pdf-lib";
import { SLIDE1_HOST, drawMouseStroke, exportDeck, flushDeckSaves, openDeck, pluginCall, waitIndicator } from "./e2e-page.mjs";
import { readSlideJson, sleep, waitForSlideJson, withSession } from "./e2e-setup.mjs";

withSession("core", async ({ page, vaultDir, pdfBytes, deckId }) => {
  await page.setViewportSize({ width: 1200, height: 820 });
  await openDeck(page, "Deck60.pdf");
  await waitIndicator(page, "1 / 60");

  await drawMouseStroke(page, SLIDE1_HOST, { offsetY: 90, steps: 6 });
  await drawMouseStroke(page, SLIDE1_HOST, { offsetY: 150, steps: 6 });

  const slide1JsonPath = resolve(vaultDir, "Slide Ink", deckId, "slide-0001.json");
  const savedData = await waitForSlideJson(slide1JsonPath, (d) => d.strokes?.length === 2, "2 strokes saved to slide-0001.json");
  assert.ok(savedData, "Expected 2 strokes saved to slide-0001.json");

  await page.click('[data-action="undo"]');
  await sleep(1100);
  const afterUndo = await readSlideJson(slide1JsonPath);
  assert.equal(afterUndo.strokes.length, 1, "Undo should reduce stroke count to 1");
  assert.equal(afterUndo.deleted.length, 1, "Undo should record deleted stroke id");

  await page.click('[data-action="redo"]');
  await sleep(1100);
  const afterRedo = await readSlideJson(slide1JsonPath);
  assert.equal(afterRedo.strokes.length, 2, "Redo should restore stroke count to 2");

  const writeConflict = (name, strokes) =>
    writeFile(
      resolve(vaultDir, "Slide Ink", deckId, name),
      JSON.stringify({ version: 1, slide: 1, size: afterRedo.size, strokes, deleted: [] }),
    );

  await writeConflict("slide-0001 2.json", [
    { id: "000000001-extipad001", tool: "pen", color: "#15803d", width: 3, pressure: true, points: [100, 100, 0.6, 0, 260, 140, 0.7, 16] },
  ]);
  const mergedData = await waitForSlideJson(
    slide1JsonPath,
    (d) => d.strokes.some((s) => s.id === "000000001-extipad001"),
    "External conflict copy stroke merge",
  );
  assert.ok(mergedData, "External conflict copy stroke should merge into canonical slide file");
  assert.equal(mergedData.strokes.length, 3, "Merged slide should keep all 3 strokes");

  const expectedContinuousIds = new Set(mergedData.strokes.map((s) => s.id));
  await page.evaluate(() => {
    const view = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view;
    window.__recordedLocalIds = [];
    const origHandle = view.handleSurfaceChange.bind(view);
    view.handleSurfaceChange = (slide, change) => {
      if (slide === 1) for (const s of change.added) window.__recordedLocalIds.push(s.id);
      return origHandle(slide, change);
    };
  });

  const extStroke2 = { id: "000000002-extsync002", tool: "pen", color: "#7c3aed", width: 2.5, pressure: false, points: [120, 200, 0.5, 0, 280, 210, 0.5, 16] };
  const extStroke3 = { id: "000000003-extsync003", tool: "highlighter", color: "#facc15", width: 14, pressure: false, points: [140, 240, 0.5, 0, 300, 240, 0.5, 20] };
  expectedContinuousIds.add(extStroke2.id);
  expectedContinuousIds.add(extStroke3.id);

  await Promise.all([
    (async () => {
      for (let i = 0; i < 6; i++) {
        await drawMouseStroke(page, SLIDE1_HOST, { offsetY: 100 + i * 22, offsetX: (i % 3) * 30, steps: 6 });
        if (i === 1) void flushDeckSaves(page);
        await sleep(90);
      }
    })(),
    (async () => {
      await sleep(120);
      await writeConflict("slide-0001 2.json", [extStroke2]);
      await sleep(220);
      await writeConflict("slide-0001 3.json", [extStroke3]);
    })(),
  ]);

  const recordedLocalIds = await page.evaluate(() => window.__recordedLocalIds || []);
  assert.equal(recordedLocalIds.length, 6, "Expected 6 local strokes drawn continuously");
  for (const id of recordedLocalIds) expectedContinuousIds.add(id);

  await page.evaluate(() => {
    const leaf = window.app.workspace.getLeavesOfType("slide-ink-deck")[0];
    void leaf.view.flushPendingSaves();
    leaf.detach();
  });
  await sleep(500);
  await page.evaluate(() => window.app.plugins.plugins["slide-ink"].saveCoordinator.flushAll());
  await openDeck(page, "Deck60.pdf");

  const reopenedIds = await page.evaluate(async () => {
    const plugin = window.app.plugins.plugins["slide-ink"];
    const deckIdVal = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view.getDeckId();
    await plugin.saveCoordinator.flushDeck(deckIdVal);
    return (await plugin.storage.loadSlideInk(deckIdVal, 1, { width: 720, height: 450 })).strokes.map((s) => s.id);
  });
  const expectedSorted = Array.from(expectedContinuousIds).sort();
  assert.deepEqual(
    reopenedIds,
    expectedSorted,
    "Every stroke id after continuous draw, external edits, mid-save close and reopen must match",
  );

  const bench = await page.evaluate(async () => {
    const plugin = window.app.plugins.plugins["slide-ink"];
    const deckIdVal = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view.getDeckId();
    const strokes = Array.from({ length: 1000 }, (_, i) => ({
      id: `${(1700000000000 + i * 10).toString(36).padStart(9, "0")}-bench${String(i).padStart(4, "0")}`,
      tool: "pen",
      color: "#1c1c1e",
      width: 2.2,
      pressure: true,
      points: Array.from({ length: 70 }, (_, p) => [10 + p * 2, 20 + (i % 100), 0.5, p * 8]).flat(),
    }));
    const ink = { version: 1, slide: 3, size: { width: 720, height: 450 }, strokes, deleted: [] };
    await plugin.storage.saveSlideInk(deckIdVal, "Deck60.pdf", ink);
    const added = {
      id: `${(1700000099999).toString(36).padStart(9, "0")}-bench9999`,
      tool: "pen",
      color: "#1c1c1e",
      width: 2.2,
      pressure: true,
      points: strokes[0].points,
    };
    const t0 = performance.now();
    await plugin.storage.saveSlideInk(deckIdVal, "Deck60.pdf", { ...ink, strokes: [...strokes, added] });
    return { save1000StrokeSlideMs: Number((performance.now() - t0).toFixed(2)) };
  });

  const exportedPath = await exportDeck(page, "pdf");
  assert.equal(exportedPath, "Deck60 (ink).pdf");
  const exportedBytes = await readFile(resolve(vaultDir, exportedPath));
  assert.equal((await PDFDocument.load(exportedBytes)).getPageCount(), 60);
  assert.ok(exportedBytes.byteLength > pdfBytes.byteLength);

  await writeFile(resolve(vaultDir, "Demo.key"), "placeholder keynote bytes");
  await openDeck(page, "Demo.key", { waitSelector: ".slide-ink-status-card", waitTimeoutMs: 10000 });
  const keyCardText = (await page.locator(".slide-ink-status-card").textContent()) ?? "";
  assert.ok(keyCardText.includes(".pptx") && keyCardText.includes("PDF"));
  await writeFile(resolve(vaultDir, "Demo.key.pdf"), pdfBytes);
  await page.waitForSelector(SLIDE1_HOST, { timeout: 15000 });

  await pluginCall(page, "openPencilTestView");
  await page.waitForSelector('[data-testid="action-save-results"]', { timeout: 10000 });
  await page.click('[data-testid="action-save-results"]');
  await sleep(400);
  const testReports = await readdir(resolve(vaultDir, "Slide Ink", "tests"));
  assert.ok(
    testReports.some((name) => /^pencil-\d{4}-\d{2}-\d{2}-\d{6}\.json$/.test(name)),
    `Expected saved Pencil report in Slide Ink/tests, found: ${testReports.join(", ")}`,
  );

  console.log(
    JSON.stringify({
      suite: "e2e-core",
      deckId,
      strokesAfterUndo: afterUndo.strokes.length,
      strokesAfterRedo: afterRedo.strokes.length,
      continuousDrawExpectedIds: expectedSorted.length,
      continuousDrawMatchedIds: reopenedIds.length,
      save1000StrokeSlideMs: bench.save1000StrokeSlideMs,
      exportedPath,
      exportedBytes: exportedBytes.byteLength,
      pptxAutoOpen: true,
      pencilReportSaved: testReports[0],
    }),
  );
});
