import assert from "node:assert/strict";
import { cp, mkdir, readdir, readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import {
  SLIDE1_HOST,
  assertNoLeaks,
  captureThemedSizes,
  closeModals,
  drawMouseStroke,
  execCommand,
  openDeck,
  openSettingsTab,
  pluginCall,
  setViewport,
  takeShot,
} from "./e2e-page.mjs";
import { findPageWith, withSession } from "./e2e-setup.mjs";

const SHOT_DIR = resolve(".test-vault/report-screenshots");
const SIZES = [[1366, 1024], [1024, 1366], [507, 1024]];
const SECRET_FOLDER = "Private Course Folder";
const SECRET_REL = `${SECRET_FOLDER}/秘密の講義 My Secret Deck.pdf`;

withSession(
  "report-e2e",
  async ({ browser, page, vaultDir }) => {
    const screenshots = [];
    await setViewport(page, 1200, 840);
    await openDeck(page, SECRET_REL, { settleMs: 400 });

    await drawMouseStroke(page, SLIDE1_HOST, { offsetY: 100, dx: 120, dy: 36, steps: 6 });
    await page.evaluate(async () => {
      const view = window.app.workspace.getLeavesOfType("slide-ink-deck")[0].view;
      await view.flushPendingSaves();
      view.setZoomCentered(1.5);
    });
    await page.waitForTimeout(300);

    const errTypes = await page.evaluate((relPath) => {
      const plugin = window.app.plugins.plugins["slide-ink"];
      const enoent = Object.assign(
        new Error(`ENOENT: open /Users/tester/Library/Mobile Documents/iCloud~md~obsidian/Documents/My Secret Vault/${relPath}`),
        { code: "ENOENT", stack: "Error: ENOENT\n    at loadDeck (plugin:slide-ink:123:45)" },
      );
      plugin.activityLog.recordError(enoent, "plugin");
      const typeErr = Object.assign(
        new TypeError('Cannot read property "SecretTitle" from https://docs.google.com/presentation/d/1AbCdEfGh/edit'),
        { stack: "TypeError: x\n    at render (plugin:slide-ink:210:9)" },
      );
      plugin.activityLog.recordError(typeErr, "plugin");
      try {
        JSON.parse("Confidential Note Content 秘密テキスト");
      } catch (syntaxErr) {
        plugin.activityLog.recordError(syntaxErr, "plugin");
      }
      const otherPluginErr = Object.assign(new Error("Dataview error in Secret Vault"), {
        stack: "Error: Dataview\n    at run (plugin:dataview:10:1)",
      });
      window.dispatchEvent(new ErrorEvent("error", { error: otherPluginErr, filename: "plugin:dataview", message: otherPluginErr.message }));
      plugin.activityLog.flushNow();
      return plugin.activityLog.getEvents().map((e) => e.type);
    }, SECRET_REL);
    assert.ok(errTypes.includes("error"), `Expected error events right after recordError, got: ${JSON.stringify(errTypes)}`);

    const headerAction = page.locator('[data-action="report-feedback"]').first();
    await headerAction.waitFor({ state: "visible", timeout: 10000 });
    await headerAction.click();
    await page.waitForSelector('[data-testid="slide-ink-report-modal"]', { timeout: 5000 });

    const headerModalChecks = await page.evaluate(() => {
      const modal = document.querySelector('[data-testid="slide-ink-report-modal"]');
      const buttons = Array.from(modal.querySelectorAll("button"));
      return {
        hasGitHubBtn: Boolean(modal.querySelector('[data-testid="report-github-btn"]')),
        saysGitHubIsPublic: modal.textContent?.includes("GitHub issues are public.") ?? false,
        noticeText: modal.querySelector('[data-testid="report-privacy-notice"]')?.textContent ?? "",
        minButtonHeight: Math.min(...buttons.map((b) => Math.round(b.getBoundingClientRect().height))),
      };
    });
    assert.equal(headerModalChecks.hasGitHubBtn, true, "GitHub button must show");
    assert.equal(headerModalChecks.saysGitHubIsPublic, true, "The window must say that GitHub issues are public");
    assert.ok(headerModalChecks.noticeText.includes("vault") && headerModalChecks.noticeText.includes("sync"), `Notice should explain vault sync: ${headerModalChecks.noticeText}`);
    assert.ok(headerModalChecks.minButtonHeight >= 44, `Expected >= 44px touch targets, got ${headerModalChecks.minButtonHeight}px`);

    await page.fill('[data-testid="report-textarea"]', "Draft text kept across accidental close.");
    await closeModals(page);
    await execCommand(page, "slide-ink:report-feedback");
    await page.waitForSelector('[data-testid="slide-ink-report-modal"]', { timeout: 5000 });
    assert.equal(await page.inputValue('[data-testid="report-textarea"]'), "Draft text kept across accidental close.", "Draft text must survive accidental modal close");

    await page.fill('[data-testid="report-textarea"]', "Zooming in after writing felt slightly delayed.");
    await page.click('[data-testid="report-preview-summary"]');
    const problemPreview = await page.locator('[data-testid="report-preview"]').textContent();
    assert.ok(problemPreview, "Problem preview must be non-empty");

    await page.click('[data-testid="report-save-btn"]');
    await page.waitForFunction(
      () => document.querySelector('[data-testid="report-status"]')?.textContent?.includes("Saved to Slide Ink/reports/report-"),
      undefined,
      { timeout: 5000 },
    );

    const reportsDir = resolve(vaultDir, "Slide Ink", "reports");
    const problemFiles = (await readdir(reportsDir)).filter((f) => f.endsWith(".md")).sort();
    assert.equal(problemFiles.length, 1, "Expected 1 saved problem report");
    const sampleReportPath = resolve(reportsDir, problemFiles[0]);
    const savedProblemText = await readFile(sampleReportPath, "utf8");
    assert.equal(savedProblemText, problemPreview, "Saved problem report must match preview character for character");

    assertNoLeaks(
      savedProblemText,
      ["Private Course Folder", "秘密の講義", "My Secret Deck", "SecretTitle", "Confidential Note Content", "秘密テキスト", "docs.google.com", "dataview", "10.15.7", basename(vaultDir)],
      "Report",
    );
    for (const [token, msg] of [
      ["deck_opened", "Report must include deck_opened"],
      ["saves_summary", "Report must include saves_summary"],
      ["zoom_changed", "Report must include zoom_changed"],
      ['"code":"ENOENT"', "Report must include ENOENT code"],
      ['"name":"TypeError"', "Report must include TypeError"],
      ['"name":"SyntaxError"', "Report must include SyntaxError"],
      ["OS version: macOS", "Report must include macOS OS version"],
    ]) {
      assert.ok(savedProblemText.includes(token), msg);
    }

    await page.evaluate(() => {
      window.__copiedReportText = null;
      const origWrite = navigator.clipboard?.writeText?.bind(navigator.clipboard);
      if (navigator.clipboard) {
        navigator.clipboard.writeText = async (txt) => {
          window.__copiedReportText = txt;
          await origWrite?.(txt).catch(() => undefined);
        };
      }
    });
    await page.click('[data-testid="report-copy-btn"]');
    await page.waitForFunction(() => window.__copiedReportText !== null, undefined, { timeout: 5000 });
    assert.equal(await page.evaluate(() => window.__copiedReportText), problemPreview, "Copied text must match preview exactly");

    await page.click('[data-testid="report-kind-idea"]');
    await page.fill('[data-testid="report-textarea"]', "Support quick pen width presets.");
    const ideaDetailsChecked = await page.evaluate(
      () => document.querySelector('[data-testid="report-details-toggle"]')?.classList.contains("is-enabled") ?? false,
    );
    assert.equal(ideaDetailsChecked, false, "Ideas must leave details out by default");
    const ideaPreview = await page.locator('[data-testid="report-preview"]').textContent();
    assert.ok(ideaPreview?.includes("details were omitted"), "Idea preview must omit details");
    assert.equal(ideaPreview?.includes("deck_opened"), false, "Idea preview must not include log");

    await page.click('[data-testid="report-save-btn"]');
    let afterIdeaFiles = [];
    for (let i = 0; i < 100 && afterIdeaFiles.length < 2; i++) {
      await page.waitForTimeout(50);
      afterIdeaFiles = (await readdir(reportsDir)).filter((f) => f.endsWith(".md")).sort();
    }
    assert.equal(afterIdeaFiles.length, 2, "Expected 2 saved reports after saving idea");
    const ideaFile = afterIdeaFiles.find((f) => f !== problemFiles[0]);
    assert.equal(await readFile(resolve(reportsDir, ideaFile), "utf8"), ideaPreview, "Saved idea report must match preview exactly");
    await closeModals(page);

    const reloadChecks = await page.evaluate(async () => {
      const pluginBefore = window.app.plugins.plugins["slide-ink"];
      const countBefore = pluginBefore.activityLog.getEvents().length;
      pluginBefore.activityLog.flushNow();
      await window.app.plugins.disablePlugin("slide-ink");
      window.app.saveLocalStorage("slide-ink:session-state", { state: "foreground", startedAt: Date.now() - 45_000, updatedAt: Date.now() - 5_000 });
      await window.app.plugins.enablePlugin("slide-ink");
      const eventsAfter = window.app.plugins.plugins["slide-ink"].activityLog.getEvents();
      return {
        countBefore,
        countAfter: eventsAfter.length,
        hasUncleanExit: eventsAfter.some((e) => e.type === "unclean_exit"),
        hasPreviousDeckOpened: eventsAfter.some((e) => e.type === "deck_opened"),
      };
    });
    assert.ok(reloadChecks.countAfter >= reloadChecks.countBefore, "Log must survive reload");
    assert.equal(reloadChecks.hasPreviousDeckOpened, true, "Previous events must persist across reload");
    assert.equal(reloadChecks.hasUncleanExit, true, "Simulated foreground crash must log unclean_exit");

    const settingsPage = await openSettingsTab(page, browser, '[data-testid="slide-ink-settings-tab"]');
    const settingsChecks = await settingsPage.evaluate(() => {
      const tab = document.querySelector('[data-testid="slide-ink-settings-tab"]');
      return {
        reportBtnText: tab.querySelector('[data-testid="settings-report-btn"]')?.textContent?.trim(),
        hasRepeatedHeading: tab.textContent?.includes("Local activity log") ?? false,
      };
    });
    assert.equal(settingsChecks.reportBtnText, "Open report", "Settings button should say Open report");
    assert.equal(settingsChecks.hasRepeatedHeading, false, "Settings must not repeat Local activity log heading");

    const searchBox = ".mod-settings .setting-search-container input";
    const searchHits = {};
    for (const query of ["ink in the pdf", "clear log", "send feedback"]) {
      await settingsPage.fill(searchBox, query);
      await settingsPage.waitForSelector(".setting-search-result-item, .setting-search-empty", { timeout: 5000 });
      await settingsPage.waitForTimeout(300);
      searchHits[query] = await settingsPage.evaluate(
        () => document.querySelector(".setting-search-results")?.textContent ?? "",
      );
      assert.match(searchHits[query], /Slide Ink/, `Settings search for "${query}" must find Slide Ink`);
    }
    await takeShot(settingsPage, SHOT_DIR, "settings-search.png");
    await settingsPage.fill(searchBox, "");
    await settingsPage.evaluate(() => window.app?.setting?.openTabById("slide-ink"));
    await settingsPage.waitForSelector('[data-testid="settings-report-btn"]', { timeout: 5000 });

    await settingsPage.click('[data-testid="settings-report-btn"]');
    const reportPage = await findPageWith(browser, '[data-testid="slide-ink-report-modal"]');
    await takeShot(settingsPage, SHOT_DIR, "report-from-settings.png");
    await closeModals(reportPage, { topOnly: true });

    await settingsPage.click('[data-testid="settings-log-toggle"]');
    await page.waitForTimeout(200);
    const afterOff = await page.evaluate(() => {
      const plugin = window.app.plugins.plugins["slide-ink"];
      plugin.activityLog.record({ type: "deck_changed_on_disk", reloaded: true });
      return {
        enabled: plugin.activityLog.isEnabled(),
        eventCount: plugin.activityLog.getEvents().length,
        storedEvents: window.app.loadLocalStorage("slide-ink:activity-log"),
      };
    });
    assert.equal(afterOff.enabled, false, "Toggle off must disable activity log");
    assert.equal(afterOff.eventCount, 0, "Toggle off must clear activity log and stop recording");
    assert.equal(afterOff.storedEvents, null, "Toggle off must clear localStorage entry");

    await settingsPage.click('[data-testid="settings-log-toggle"]');
    await page.waitForTimeout(200);
    await page.evaluate(() => {
      const plugin = window.app.plugins.plugins["slide-ink"];
      plugin.activityLog.record({ type: "deck_opened", sourceKind: "pdf", slides: 60, sizeBucket: "1-5MB", loadMs: 140 });
      plugin.activityLog.recordSaveFinished(18);
      window.app.setting.close();
    });

    await setViewport(page, 1366, 1024);
    await page.evaluate(() => {
      window.__beforeMobileReload = true;
      window.app.emulateMobile(true);
    });
    await page.waitForFunction(
      () => !window.__beforeMobileReload && Boolean(window.app?.workspace?.layoutReady && window.app?.plugins?.plugins?.["slide-ink"]),
      undefined,
      { timeout: 20000 },
    );
    await closeModals(page);

    await pluginCall(page, "openReportModal");
    await page.waitForSelector('[data-testid="slide-ink-report-modal"]', { timeout: 5000 });
    await page.click('[data-testid="report-kind-problem"]');
    await page.fill('[data-testid="report-textarea"]', "Pen input paused briefly after zooming to 2x on slide 14.");
    const isPreviewOpen = await page.evaluate(
      () => document.querySelector('[data-testid="report-preview-details"]')?.hasAttribute("open") ?? false,
    );
    if (!isPreviewOpen) await page.click('[data-testid="report-preview-summary"]');

    screenshots.push(
      ...(await captureThemedSizes(page, SHOT_DIR, {
        sizes: SIZES,
        nameFor: (t, w, h) => `report-${t}-${w}x${h}.png`,
        afterResize: async (w, h, theme) => {
          await page.waitForTimeout(350);
          const overflow = await page.evaluate(() => {
            const el = document.querySelector('[data-testid="slide-ink-report-modal"]');
            return el ? el.scrollWidth - el.clientWidth : 0;
          });
          assert.ok(overflow <= 2, `Report modal overflowed horizontally at ${w}x${h} (${theme}): ${overflow}px`);
        },
      })),
    );

    await closeModals(page);
    await page.evaluate(() => {
      window.app.setting.open();
      window.app.setting.openTabById("slide-ink");
    });
    await page.waitForSelector('[data-testid="slide-ink-settings-tab"]', { timeout: 5000 });
    screenshots.push(
      ...(await captureThemedSizes(page, SHOT_DIR, {
        sizes: [[1366, 1024], [507, 1024]],
        nameFor: (t, w, h) => `settings-${t}-${w}x${h}.png`,
      })),
    );

    console.log(JSON.stringify({ suite: "e2e-report", sampleReportPath, reloadChecks, headerModalChecks, settingsChecks, searchHits, screenshots }));
  },
  {
    shotDir: SHOT_DIR,
    beforeLaunch: async ({ vaultDir, pdfPath }) => {
      await mkdir(resolve(vaultDir, SECRET_FOLDER), { recursive: true });
      await cp(pdfPath, resolve(vaultDir, SECRET_REL));
    },
  },
);
