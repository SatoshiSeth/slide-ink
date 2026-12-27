import assert from "node:assert/strict";
import { resolve } from "node:path";
import { findPageWith } from "./e2e-setup.mjs";

export const SLIDE1_HOST = '.slide-ink-slide[data-slide="1"] .slide-ink-ink-host';
export const SLIDE1_CANVAS = `${SLIDE1_HOST} canvas`;

export async function setTheme(page, theme, waitMs = 250) {
  await page.evaluate((t) => {
    window.app.changeTheme?.(t === "dark" ? "obsidian" : "moonstone");
    document.body.classList.toggle("theme-dark", t === "dark");
    document.body.classList.toggle("theme-light", t !== "dark");
  }, theme);
  if (waitMs > 0) await page.waitForTimeout(waitMs);
}

export async function setViewport(page, width, height, waitMs = 0) {
  await page.setViewportSize({ width, height });
  if (waitMs > 0) await page.waitForTimeout(waitMs);
}

export const collapseSplits = (page) =>
  page.evaluate(() => {
    window.app.workspace.leftSplit?.collapse?.();
    window.app.workspace.rightSplit?.collapse?.();
  });

export async function scrollEdge(page, toBottom = false, waitMs = 0) {
  await page.evaluate((bottom) => {
    const scroller = document.querySelector(".slide-ink-scroller");
    if (scroller) scroller.scrollTop = bottom ? scroller.scrollHeight : 0;
  }, toBottom);
  if (waitMs > 0) await page.waitForTimeout(waitMs);
}

export async function closeModals(page, { topOnly = false, waitMs = 150 } = {}) {
  await page.evaluate((onlyTop) => {
    const btns = Array.from(document.querySelectorAll(".modal-container :is(.modal-close-button, .modal-header-button)"));
    if (onlyTop) btns.at(-1)?.click();
    else for (const btn of btns) btn.click();
  }, topOnly);
  if (waitMs > 0) await page.waitForTimeout(waitMs);
}

export async function openDeck(
  page,
  relPath,
  { newLeaf = false, waitSelector = SLIDE1_HOST, extraPaths = [], waitTimeoutMs = 15000, settleMs = 0, fireAndForget = false } = {},
) {
  await page.evaluate(
    async ({ path, extra, inNewLeaf, noAwait }) => {
      const deadline = Date.now() + 8000;
      let file = null;
      while (Date.now() < deadline) {
        file = window.app.vault.getAbstractFileByPath(path);
        if (file && extra.every((p) => Boolean(window.app.vault.getAbstractFileByPath(p)))) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      if (!file) throw new Error(`File not indexed: ${path}`);
      const opening = window.app.plugins.plugins["slide-ink"].openFileInSlideInk(file, inNewLeaf);
      if (noAwait) return;
      const limit = new Promise((_, reject) => {
        setTimeout(() => reject(new Error(`Deck did not finish opening in 60 s: ${path}`)), 60000);
      });
      await Promise.race([opening, limit]);
    },
    { path: relPath, extra: extraPaths, inNewLeaf: newLeaf, noAwait: fireAndForget },
  );
  if (waitSelector) await page.waitForSelector(waitSelector, { timeout: waitTimeoutMs });
  if (settleMs > 0) await page.waitForTimeout(settleMs);
}

export const deckCall = (page, method, ...args) =>
  page.evaluate(
    async ({ fn, params }) => {
      const value = await window.app.workspace.getLeavesOfType("slide-ink-deck")[0]?.view?.[fn]?.(...params);
      return typeof value === "object" ? undefined : value;
    },
    { fn: method, params: args },
  );

export const pluginCall = (page, method, ...args) =>
  page.evaluate(
    async ({ fn, params }) => {
      const value = await window.app.plugins.plugins["slide-ink"]?.[fn]?.(...params);
      return typeof value === "object" ? undefined : value;
    },
    { fn: method, params: args },
  );

export const flushDeckSaves = (page) => deckCall(page, "flushPendingSaves");

export async function closeDecks(page, { flush = false, drain = false, waitMs = 0, matchPath = null } = {}) {
  await page.evaluate(
    async ({ doFlush, doDrain, pathFilter }) => {
      for (const leaf of window.app.workspace.getLeavesOfType("slide-ink-deck")) {
        if (pathFilter && leaf.view.getDeckFile()?.path !== pathFilter) continue;
        if (doFlush) await leaf.view?.flushPendingSaves?.();
        leaf.detach();
      }
      if (doDrain) {
        await new Promise((r) => setTimeout(r, 250));
        await window.app.plugins.plugins["slide-ink"].pdfInkCoordinator.drain();
      }
    },
    { doFlush: flush, doDrain: drain, pathFilter: matchPath },
  );
  if (waitMs > 0) await page.waitForTimeout(waitMs);
}

export const exportDeck = (page, format = "pdf") =>
  page.evaluate(async (kind) => {
    const view = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view;
    if (kind === "pptx") {
      const res = await view.exportToPptx();
      return res ? { path: res.file.path, mode: res.mode, slideCount: res.slideCount } : null;
    }
    return (await view.exportToPdf())?.path ?? null;
  }, format);

export const deckMeta = (page, { slideKey = 1, matchPath = null } = {}) =>
  page.evaluate(
    ({ key, pathFilter }) => {
      const leaves = window.app.workspace.getLeavesOfType("slide-ink-deck");
      const view = (pathFilter ? leaves.find((l) => l.view.getDeckFile()?.path === pathFilter) : leaves[0])?.view;
      const ink = view?.slideInks?.get(key);
      return {
        deckId: view?.getDeckId?.() ?? null,
        path: view?.getDeckFile?.()?.path ?? null,
        slideCount: view?.slots?.length ?? 0,
        currentSlide: view?.getCurrentSlide?.() ?? view?.currentSlide ?? 1,
        pageKey: view?.getCurrentPageKey?.() ?? 1,
        zoom: view ? Number(view.zoom.toFixed(2)) : 1,
        canAddPage: view?.canAddPage?.() ?? false,
        canUndo: view?.undoStack?.canUndo?.() ?? false,
        isPresenting: view?.isPresenting?.() ?? false,
        order: view?.getPageOrder?.() ?? [],
        strokes: ink?.strokes?.length ?? 0,
        strokeIds: ink?.strokes?.map((s) => s.id) ?? [],
        deleted: ink?.deleted?.length ?? 0,
      };
    },
    { key: slideKey, pathFilter: matchPath },
  );

export const execCommand = (page, id) =>
  page.evaluate((cmd) => window.app.commands.executeCommandById(cmd), id);

export const waitGone = (page, selector, timeout = 5000) =>
  page.waitForFunction((sel) => !document.querySelector(sel), selector, { timeout });

export const waitIndicator = (page, expected, { suffix = false, timeout = 10000 } = {}) =>
  page.waitForFunction(
    ({ val, isSuffix }) => {
      const text = document.querySelector('[data-role="slide-indicator"]')?.textContent?.trim() ?? "";
      return isSuffix ? text.endsWith(val) : text === val;
    },
    { val: expected, isSuffix: suffix },
    { timeout },
  );

export async function scrollToSlide(page, slideNum, waitMs = 0) {
  await page.evaluate((num) => {
    const scroller = document.querySelector(".slide-ink-scroller");
    const wrapper = document.querySelector(`.slide-ink-slide-wrapper[data-slide="${num}"]`);
    if (scroller && wrapper) scroller.scrollTop = Math.max(0, wrapper.offsetTop - 16);
  }, slideNum);
  if (waitMs > 0) await page.waitForTimeout(waitMs);
}

export async function openPopover(page, toolSelector) {
  const pop = page.locator(".slide-ink-popover");
  for (let i = 0; i < 3; i++) {
    if (await pop.count()) return;
    await page.click(toolSelector);
    await page.waitForTimeout(120);
  }
  await page.waitForSelector(".slide-ink-popover", { timeout: 5000 });
}

export async function setViewWidth(page, targetWidth, height = 840) {
  await collapseSplits(page);
  await setViewport(page, targetWidth + 44, height, 250);
  const delta = await page.evaluate((target) => {
    const view = document.querySelector(".slide-ink-view");
    return view ? Math.round(view.getBoundingClientRect().width) - target : 0;
  }, targetWidth);
  if (delta !== 0) await setViewport(page, Math.max(300, targetWidth + 44 - delta), height, 250);
}

export async function dragMouse(page, x0, y0, x1, y1, { steps = 8, holdEndMs = 0, waitMs = 0 } = {}) {
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move(x1, y1, { steps });
  if (holdEndMs > 0) await page.waitForTimeout(holdEndMs);
  await page.mouse.up();
  if (waitMs > 0) await page.waitForTimeout(waitMs);
}

export async function drawMouseStroke(
  page,
  selector,
  { offsetX = 0, offsetY = 90, dx = 140, dy = 24, steps = 8, wave = 0, waveCycles = 1, clipScroller = false, relX0, relY0, relX1, relY1 } = {},
) {
  const box = await page.locator(selector).first().boundingBox();
  assert.ok(box, `Expected bounding box for ${selector}`);
  let [left, top, width, height] = [box.x, box.y, box.width, box.height];
  if (clipScroller) {
    const scroller = await page.locator(".slide-ink-scroller").first().boundingBox();
    assert.ok(scroller, "Expected scroller box");
    left = Math.max(box.x, scroller.x);
    top = Math.max(box.y, scroller.y);
    width = Math.max(40, Math.min(box.x + box.width, scroller.x + scroller.width) - left);
    height = Math.max(40, Math.min(box.y + box.height, scroller.y + scroller.height) - top);
  }
  const startX = relX0 !== undefined ? left + width * relX0 : left + Math.min(80 + offsetX, width * 0.45);
  const startY = relY0 !== undefined ? top + height * relY0 : top + Math.min(offsetY, height * 0.65);
  const endX = relX1 !== undefined ? left + width * relX1 : Math.min(left + width - 16, startX + dx);
  const endY = relY1 !== undefined ? top + height * relY1 : Math.min(top + height - 16, startY + dy);

  await page.mouse.move(startX, startY);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const wy = wave ? Math.sin(t * Math.PI * 2 * waveCycles) * wave : 0;
    await page.mouse.move(startX + (endX - startX) * t, startY + (endY - startY) * t + wy);
  }
  await page.mouse.up();
}

export async function penStroke(cdp, page, points, { stepMs = 8, holdStartMs = 0, holdEndMs = 0 } = {}) {
  const send = (type, [x, y], pressed) =>
    cdp.send("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: "left",
      buttons: pressed ? 1 : 0,
      ...(type !== "mouseMoved" ? { clickCount: 1 } : {}),
      pointerType: "pen",
      force: pressed ? 0.6 : 0,
    });
  await send("mousePressed", points[0], true);
  if (holdStartMs > 0) await page.waitForTimeout(holdStartMs);
  for (let i = 1; i < points.length; i++) {
    await send("mouseMoved", points[i], true);
    if (stepMs > 0) await page.waitForTimeout(stepMs);
  }
  if (holdEndMs > 0) await page.waitForTimeout(holdEndMs);
  await send("mouseReleased", points.at(-1), false);
}

export async function touchDrag(cdp, page, points, { id = 1, holdStartMs = 0, stepMs = 16, onAfterHold } = {}) {
  const toTouch = (pt) =>
    Array.isArray(pt[0]) ? pt.map(([x, y], i) => ({ x, y, id: id + i })) : [{ x: pt[0], y: pt[1], id }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: toTouch(points[0]) });
  if (holdStartMs > 0) await page.waitForTimeout(holdStartMs);
  if (onAfterHold) await onAfterHold();
  for (let i = 1; i < points.length; i++) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: toTouch(points[i]) });
    if (stepMs > 0) await page.waitForTimeout(stepMs);
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

export const interpolateLine = ([x0, y0], [x1, y1], steps) =>
  Array.from({ length: steps + 1 }, (_, i) => [x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps]);

export const measureToolbarFit = (page, { includeBar = false, minSize = 43.5 } = {}) =>
  page.evaluate(
    ({ withBar, minPx }) => {
      const rect = (el) => el.getBoundingClientRect();
      const mapBtn = (b, id) => {
        const r = rect(b);
        return {
          id,
          tool: id,
          w: Math.round(r.width),
          h: Math.round(r.height),
          rawW: r.width,
          rawH: r.height,
          top: Math.round(r.top),
          bottom: Math.round(r.bottom),
          rawTop: r.top,
          rawBottom: r.bottom,
          rawRight: r.right,
        };
      };
      const viewR = rect(document.querySelector(".slide-ink-view"));
      const tb = document.querySelector(".slide-ink-toolbar");
      const tbR = rect(tb);
      const btns = Array.from(tb.querySelectorAll("button"));
      const btnMetrics = btns.map((b) => mapBtn(b, b.dataset.tool || b.dataset.action));
      const visible = Array.from(tb.querySelectorAll("button, [data-role='slide-indicator']"))
        .map(rect)
        .filter((r) => r.width > 0)
        .sort((a, b) => a.left - b.left);
      const badge = document.querySelector('[data-role="slide-indicator"]');
      const out = {
        width: tb.clientWidth,
        toolbarWidth: Math.round(tbR.width),
        toolbarHeight: Math.round(tbR.height),
        scrollWidth: tb.scrollWidth,
        clientWidth: tb.clientWidth,
        buttonCount: btns.length,
        overlap: visible.some((r, i) => i > 0 && r.left < visible[i - 1].right - 1),
        clipped: visible.length > 0 && visible.at(-1).right > tbR.right + 1,
        singleRow: btnMetrics.every((m) => m.rawTop >= tbR.top - 1 && m.rawBottom <= tbR.bottom + 1),
        all44: btnMetrics.every((m) => m.rawW >= minPx && m.rawH >= minPx),
        toolbarOverflow:
          tb.scrollWidth > tb.clientWidth + 1 || tbR.right > viewR.right + 1 || tbR.left < viewR.left - 1,
        hasSelect: btnMetrics.some((m) => m.id === "select"),
        hasAddSlideBtn: Boolean(tb.querySelector('button[data-action="add-slide"]')),
        hasInsertBtn: Boolean(tb.querySelector('button[data-action="insert"]')),
        freeForSelect: badge ? Math.round(rect(badge).left - Math.max(0, ...btnMetrics.map((m) => m.rawRight))) : 0,
        btnMetrics,
      };
      if (withBar) {
        const bar = document.querySelector('[data-testid="selection-action-bar"]');
        const barR = bar ? rect(bar) : null;
        const barBtns = bar ? Array.from(bar.querySelectorAll("button"), (b) => mapBtn(b, b.dataset.action)) : [];
        Object.assign(out, {
          barVisible: Boolean(bar) && !bar.hidden && barR.width > 0,
          barInBounds:
            Boolean(barR) &&
            barR.left >= viewR.left - 1 &&
            barR.right <= viewR.right + 1 &&
            barR.top >= viewR.top - 1 &&
            barR.bottom <= viewR.bottom + 1,
          barAll44: barBtns.length > 0 && barBtns.every((b) => b.rawW >= minPx && b.rawH >= minPx),
          barWidth: barR ? Math.round(barR.width) : 0,
          barBtns,
        });
      }
      return out;
    },
    { withBar: includeBar, minPx: minSize },
  );

export async function openSettingsTab(page, browser, waitSelector) {
  await page.evaluate(() => {
    window.app.setting.open();
    window.app.setting.openTabById("slide-ink");
  });
  return findPageWith(browser, waitSelector);
}

export async function presentDeck(page, options, waitSelector) {
  await page.evaluate((opts) => {
    const view = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view;
    window.app.plugins.plugins["slide-ink"].presentDeckView(view, opts);
  }, options);
  if (waitSelector) await page.waitForSelector(waitSelector, { timeout: 10000 });
}

export async function exitPresent(page, goneSelector = ".slide-ink-present-overlay") {
  await page.keyboard.press("Escape");
  await waitGone(page, goneSelector, 8000);
}

export async function attachSlideObjects(
  page,
  { deckPath, imageFile, pngBase64, objects, syncPdf = false, exportPptx = false, flush = false },
) {
  await page.evaluate(
    async ({ path, imgName, b64, objs, doSync, doPptx, doFlush }) => {
      const view = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view;
      const plugin = window.app.plugins.plugins["slide-ink"];
      const dId = view.getDeckId();
      await plugin.storage.saveImageAsset(dId, imgName, Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
      const bySlide = new Map();
      for (const { slide = 1, ...obj } of objs) {
        if (!bySlide.has(slide)) bySlide.set(slide, []);
        bySlide.get(slide).push(obj);
      }
      for (const [slideNum, list] of bySlide) {
        const ink = view.slideInks.get(slideNum);
        const next = { ...ink, objects: [...(ink?.objects ?? []), ...list] };
        view.slideInks.set(slideNum, next);
        await plugin.storage.saveSlideInk(dId, path, next);
      }
      if (doFlush) await view.flushPendingSaves();
      if (doPptx) await view.exportToPptx();
      if (doSync) await view.triggerPdfInkSync("manual");
    },
    { path: deckPath, imgName: imageFile, b64: pngBase64, objs: objects, doSync: syncPdf, doPptx: exportPptx, doFlush: flush },
  );
}

export const removeInkFromPdf = (page) =>
  page.evaluate(async () => {
    window.app.commands.executeCommandById("slide-ink:remove-ink-from-pdf");
    await new Promise((r) => setTimeout(r, 300));
    await window.app.plugins.plugins["slide-ink"].pdfInkCoordinator.drain();
  });

export const readActivityLog = (page) =>
  page.evaluate(() => {
    const events = window.app.plugins.plugins["slide-ink"].activityLog.getEvents();
    return { events, types: [...new Set(events.map((e) => e.type))], serialized: JSON.stringify(events) };
  });

export function assertNoLeaks(serialized, forbidden, label = "Activity log") {
  for (const token of forbidden) {
    assert.equal(serialized.includes(token), false, `${label} leaked forbidden string: ${token}`);
  }
}

export async function takeShot(page, dir, name, list) {
  const outPath = resolve(dir, name);
  await page.screenshot({ path: outPath });
  if (list) list.push(outPath);
  return outPath;
}

export async function captureThemedSizes(
  page,
  dir,
  { themes = ["light", "dark"], sizes, nameFor, waitMs = 350, afterResize },
) {
  const paths = [];
  for (const theme of themes) {
    await setTheme(page, theme, 250);
    for (const [w, h] of sizes) {
      await setViewport(page, w, h);
      if (afterResize) await afterResize(w, h, theme);
      if (waitMs > 0) await page.waitForTimeout(waitMs);
      await takeShot(page, dir, nameFor(theme, w, h), paths);
    }
  }
  return paths;
}
