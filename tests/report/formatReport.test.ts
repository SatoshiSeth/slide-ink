import { readdir, readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import type { ActivityEvent } from "../../src/report/activityLog";
import { makeSettings } from "../helpers/builders";

vi.mock("obsidian", async () => (await import("../helpers/obsidianMock")).createObsidianMock());

import { collectReportEnvironment, formatOsVersion, type ReportEnvironment } from "../../src/report/environment";
import {
  GITHUB_ISSUES_URL,
  MAX_GITHUB_URL_LENGTH,
  SHOW_GITHUB_ISSUE_BUTTON,
  buildGitHubIssueUrl,
  buildReportMarkdown,
  formatReportPath,
} from "../../src/report/formatReport";

const sampleEnv: ReportEnvironment = {
  pluginVersion: "0.1.0",
  obsidianVersion: "1.16.0",
  platform: "iPadOS",
  osVersion: "iPadOS 18.2",
  screenWidth: 1366,
  screenHeight: 1024,
  viewportWidth: 1366,
  viewportHeight: 1024,
  devicePixelRatio: 2,
  supportsCoalescedEvents: true,
  supportsPredictedEvents: false,
  settings: {
    activeTool: "pen",
    selectedPenIndex: 1,
    penWidths: [2.2, 3, 2.2],
    highlighterWidth: 16,
    activityLogEnabled: true,
    savedBookmarksCount: 2,
  },
};

describe("formatReport and environment", () => {
  it("formats report path under Slide Ink/reports/", () => {
    expect(formatReportPath(new Date(2026, 11, 25, 14, 30, 5))).toBe(
      "Slide Ink/reports/report-2026-12-25-143005.md",
    );
  });

  it("includes all required details when includeDetails is true and omits them when false", () => {
    const events: ActivityEvent[] = [
      { t: 1700000000000, type: "deck_opened", sourceKind: "pdf", slides: 60, sizeBucket: "5-20MB", loadMs: 310 },
    ];
    const date = new Date("2026-12-25T14:30:05Z");
    const withDetails = buildReportMarkdown({
      kind: "problem",
      text: "Pen lagged after zooming in.",
      includeDetails: true,
      environment: sampleEnv,
      events,
      date,
    });
    for (const expected of [
      "# Slide Ink Problem Report",
      "Pen lagged after zooming in.",
      "Plugin version: 0.1.0",
      "Obsidian version: 1.16.0",
      "Platform: iPadOS",
      "OS version: iPadOS 18.2",
      "1366x1024",
      "2x",
      "coalesced=yes, predicted=no",
      "deck_opened",
    ]) {
      expect(withDetails).toContain(expected);
    }

    const withoutDetails = buildReportMarkdown({
      kind: "idea",
      text: "Add a dark slide background toggle.",
      includeDetails: false,
      environment: sampleEnv,
      events,
      date,
    });
    for (const expected of ["# Slide Ink Feedback", "Add a dark slide background toggle.", "details were omitted"]) {
      expect(withoutDetails).toContain(expected);
    }
    expect(withoutDetails).not.toContain("Plugin version:");
    expect(withoutDetails).not.toContain("deck_opened");
  });

  it("never leaks viewStates file path keys into environment or reports", () => {
    const settings = makeSettings({
      viewStates: {
        "Secret Folder/講義ノート_2026.pdf": { slide: 3, scrollRatio: 0.2, zoom: 1.5 },
        "Private/BoardDeck.pptx": { slide: 1, scrollRatio: 0, zoom: 1 },
      },
    });
    const environment = collectReportEnvironment({ pluginVersion: "0.1.0", settings, activityLogEnabled: true });
    const report = buildReportMarkdown({
      kind: "problem",
      text: "Testing privacy",
      includeDetails: true,
      environment,
      events: [],
    });
    expect(report).not.toMatch(/Secret Folder|講義ノート|BoardDeck/);
    expect(report).toContain("savedBookmarks=2");
  });

  it.each([
    ["macOS", "15.3.1", {}, "macOS 15.3.1"],
    ["macOS", "not a version", {}, "macOS"],
    ["iPadOS", undefined, {}, "iPadOS"],
    ["Desktop", "10.0.22631", { isWin: true }, "Windows 10.0.22631"],
    ["Desktop", undefined, { isLinux: true }, "Linux"],
  ] as const)("names the system for %s %s", (platform, version, info, expected) => {
    expect(formatOsVersion(platform, version, info)).toBe(expected);
  });

  it("shows the GitHub button and shortens oversized GitHub URLs with paste instructions", () => {
    expect(SHOW_GITHUB_ISSUE_BUTTON).toBe(true);
    expect(GITHUB_ISSUES_URL).toBe("https://github.com/SatoshiSeth/slide-ink/issues/new");

    const shortRes = buildGitHubIssueUrl({
      kind: "problem",
      text: "Short issue",
      fullReport: "# Slide Ink Problem Report\n\nShort issue\n",
    });
    expect(shortRes.truncated).toBe(false);
    expect(shortRes.url.startsWith(`${GITHUB_ISSUES_URL}?title=`)).toBe(true);
    expect(shortRes.url.length).toBeLessThanOrEqual(MAX_GITHUB_URL_LENGTH);

    const longRes = buildGitHubIssueUrl({
      kind: "problem",
      text: "Huge log report",
      fullReport: `# Slide Ink Problem Report\n\n${"a".repeat(12000)}`,
    });
    expect(longRes.truncated).toBe(true);
    expect(longRes.url.length).toBeLessThanOrEqual(MAX_GITHUB_URL_LENGTH);
    const decodedBody = decodeURIComponent(longRes.url.split("&body=")[1] ?? "");
    expect(decodedBody).toContain("copied to your clipboard");
    expect(decodedBody).toContain("Paste it");
  });

  it("contains zero network calls anywhere in src/report/", async () => {
    for (const entry of await readdir("src/report", { recursive: true })) {
      if (!entry.endsWith(".ts")) continue;
      const content = await readFile(`src/report/${entry}`, "utf8");
      expect(content).not.toMatch(/\b(fetch|requestUrl)\s*\(|\b(XMLHttpRequest|sendBeacon)\b/);
    }
  });
});
