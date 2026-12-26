import { normalizePath } from "obsidian";
import { INK_ROOT_FOLDER } from "../deck/types";
import type { ActivityEvent } from "./activityLog";
import type { ReportEnvironment } from "./environment";

export const GITHUB_ISSUES_URL = "https://github.com/SatoshiSeth/slide-ink/issues/new";
export const SHOW_GITHUB_ISSUE_BUTTON = true;
export const MAX_GITHUB_URL_LENGTH = 7000;
export const REPORTS_SUBFOLDER = "reports";

export type ReportKind = "problem" | "idea";

export interface ReportDraft {
  kind: ReportKind;
  text: string;
  includeDetails: boolean;
  detailsOverridden: boolean;
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

export function createDefaultReportDraft(): ReportDraft {
  return { kind: "problem", text: "", includeDetails: true, detailsOverridden: false };
}

export function formatReportPath(date: Date = new Date()): string {
  const stamp =
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` +
    `-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
  return normalizePath(`${INK_ROOT_FOLDER}/${REPORTS_SUBFOLDER}/report-${stamp}.md`);
}

function formatUtcTimestamp(date: Date): string {
  return (
    `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ` +
    `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}:${pad2(date.getUTCSeconds())} UTC`
  );
}

export function formatActivityLogText(events: readonly ActivityEvent[]): string {
  if (events.length === 0) return "[]";
  return `[\n${events.map((ev) => `  ${JSON.stringify(ev)}`).join(",\n")}\n]`;
}

export function buildReportMarkdown(input: {
  kind: ReportKind;
  text: string;
  includeDetails: boolean;
  environment: ReportEnvironment;
  events: readonly ActivityEvent[];
  date?: Date;
}): string {
  const isProblem = input.kind === "problem";
  const bodyText = input.text.trim() || "(No description provided)";
  const sections: string[] = [
    isProblem ? "# Slide Ink Problem Report" : "# Slide Ink Feedback",
    "",
    `Date: ${formatUtcTimestamp(input.date ?? new Date())}`,
    `Type: ${isProblem ? "Problem" : "Idea"}`,
    "",
    "## Description",
    "",
    bodyText,
  ];

  if (!input.includeDetails) {
    sections.push("", "*(Device and activity details were omitted.)*");
    return `${sections.join("\n")}\n`;
  }

  const env = input.environment;
  const s = env.settings;
  const coalesced = env.supportsCoalescedEvents ? "yes" : "no";
  const predicted = env.supportsPredictedEvents ? "yes" : "no";
  const logState = s.activityLogEnabled ? "on" : "off";

  sections.push(
    "",
    "## Environment",
    "",
    `- Plugin version: ${env.pluginVersion}`,
    `- Obsidian version: ${env.obsidianVersion}`,
    `- Platform: ${env.platform}`,
    `- OS version: ${env.osVersion}`,
    `- Screen: ${env.screenWidth}x${env.screenHeight}` +
      ` (viewport ${env.viewportWidth}x${env.viewportHeight}, ${env.devicePixelRatio}x)`,
    `- Pointer events: coalesced=${coalesced}, predicted=${predicted}`,
    `- Settings: tool=${s.activeTool}, penIndex=${s.selectedPenIndex},` +
      ` penWidths=[${s.penWidths.join(", ")}], highlighterWidth=${s.highlighterWidth},` +
      ` activityLog=${logState}, savedBookmarks=${s.savedBookmarksCount}`,
  );

  if (!s.activityLogEnabled) {
    sections.push("", "## Activity Log", "", "Activity log is turned off on this device.");
  } else if (input.events.length === 0) {
    sections.push("", "## Activity Log (0 events)", "", "No events recorded.");
  } else {
    sections.push(
      "",
      `## Activity Log (${input.events.length} events)`,
      "",
      "```json",
      formatActivityLogText(input.events),
      "```",
    );
  }

  return `${sections.join("\n")}\n`;
}

export function buildGitHubIssueTitle(kind: ReportKind, text: string): string {
  const prefix = kind === "problem" ? "[Problem]" : "[Idea]";
  const firstLine = text.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  if (!firstLine) {
    return `${prefix} Slide Ink ${kind === "problem" ? "issue" : "suggestion"}`;
  }
  const clean = firstLine.replace(/\s+/g, " ");
  const capped = clean.length > 72 ? `${clean.slice(0, 69)}...` : clean;
  return `${prefix} ${capped}`;
}

export function buildGitHubIssueUrl(input: {
  kind: ReportKind;
  text: string;
  fullReport: string;
  baseUrl?: string;
  maxLength?: number;
}): { url: string; truncated: boolean } {
  const baseUrl = input.baseUrl ?? GITHUB_ISSUES_URL;
  const maxLength = input.maxLength ?? MAX_GITHUB_URL_LENGTH;
  const title = buildGitHubIssueTitle(input.kind, input.text);
  const encode = (body: string): string =>
    `${baseUrl}?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;

  const fullUrl = encode(input.fullReport);
  if (fullUrl.length <= maxLength) return { url: fullUrl, truncated: false };

  const pasteNote =
    "The full report with device and activity details was copied to your clipboard" +
    " because it exceeded the link length limit. Paste it below before submitting.";
  const trimmed = input.text.trim();
  const fallbackUrl = encode(trimmed ? `${trimmed}\n\n${pasteNote}\n` : `${pasteNote}\n`);
  return {
    url: fallbackUrl.length <= maxLength ? fallbackUrl : encode(`${pasteNote}\n`),
    truncated: true,
  };
}
