import { Modal, Notice, Setting, normalizePath, type App } from "obsidian";
import { findUniqueVaultPath } from "../deck/googleSlidesImport";
import { INK_ROOT_FOLDER, type SlideInkSettings } from "../deck/types";
import { el } from "../ui/dom";
import { syncModalViewportHeight } from "../view/Modals";
import type { ActivityEvent, ActivityLog } from "./activityLog";
import { collectReportEnvironment, type ReportEnvironment } from "./environment";
import {
  GITHUB_ISSUES_URL,
  REPORTS_SUBFOLDER,
  SHOW_GITHUB_ISSUE_BUTTON,
  buildGitHubIssueUrl,
  buildReportMarkdown,
  formatActivityLogText,
  formatReportPath,
  type ReportDraft,
  type ReportKind,
} from "./formatReport";
import { errorMessage } from "../util/errors";

export interface ReportModalOptions {
  app: App;
  pluginVersion: string;
  getSettings: () => SlideInkSettings;
  activityLog: ActivityLog;
  draft: ReportDraft;
  showGitHubButton?: boolean;
  githubIssuesUrl?: string;
}

const REPORT_KINDS: ReadonlyArray<readonly [ReportKind, string]> = [
  ["problem", "Problem"],
  ["idea", "Idea"],
];

function touchButton(
  text: string,
  testid: string,
  onClick: () => void,
  variant = "",
): HTMLButtonElement {
  return el("button", {
    text,
    class: variant ? `${variant} slide-ink-touch-btn` : "slide-ink-touch-btn",
    data: { testid },
    on: { click: onClick },
  });
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function saveReportToVault(
  app: App,
  reportMarkdown: string,
  now: Date = new Date(),
): Promise<string> {
  const { adapter } = app.vault;
  for (const dir of [INK_ROOT_FOLDER, `${INK_ROOT_FOLDER}/${REPORTS_SUBFOLDER}`]) {
    const normalized = normalizePath(dir);
    if (!(await adapter.exists(normalized))) await adapter.mkdir(normalized);
  }
  const targetPath = await findUniqueVaultPath(app, formatReportPath(now));
  await adapter.write(targetPath, reportMarkdown);
  return targetPath;
}

function placeholderForKind(kind: ReportKind): string {
  return kind === "problem"
    ? "What happened, what did you expect, and what were you doing?"
    : "What would you like Slide Ink to do, and why would it help?";
}

abstract class ViewportModal extends Modal {
  private detachViewport: (() => void) | null = null;

  protected prepareContent(title: string, cls: string, testid: string): HTMLElement {
    this.setTitle(title);
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass(cls);
    contentEl.dataset.testid = testid;
    this.detachViewport = syncModalViewportHeight(contentEl);
    return contentEl;
  }

  onClose(): void {
    this.detachViewport?.();
    this.detachViewport = null;
    this.contentEl.empty();
  }
}

export class ReportModal extends ViewportModal {
  private snapshotDate = new Date();
  private snapshotEnv: ReportEnvironment | null = null;
  private snapshotEvents: readonly ActivityEvent[] = [];

  private kindButtons: Array<[ReportKind, HTMLButtonElement]> = [];
  private textareaEl: HTMLTextAreaElement | null = null;
  private toggleSetter: ((value: boolean) => void) | null = null;
  private previewSummaryEl: HTMLElement | null = null;
  private previewPreEl: HTMLPreElement | null = null;
  private statusEl: HTMLDivElement | null = null;
  private busy = false;

  constructor(private readonly options: ReportModalOptions) {
    super(options.app);
  }

  onOpen(): void {
    const { activityLog, draft } = this.options;
    const showGitHub = this.options.showGitHubButton ?? SHOW_GITHUB_ISSUE_BUTTON;
    this.snapshotDate = new Date();
    this.snapshotEvents = activityLog.getEvents();
    this.snapshotEnv = this.collectEnv();

    const contentEl = this.prepareContent(
      "Report a problem or send feedback",
      "slide-ink-report-modal",
      "slide-ink-report-modal",
    );

    this.kindButtons = REPORT_KINDS.map(([kind, label]) => [
      kind,
      el("button", {
        text: label,
        class: "slide-ink-report-kind-btn",
        data: { testid: `report-kind-${kind}` },
        attrs: { role: "radio" },
        on: { click: () => this.selectKind(kind) },
      }),
    ]);

    const textarea = el("textarea", {
      class: "slide-ink-report-textarea",
      data: { testid: "report-textarea" },
      on: {
        input: () => {
          draft.text = textarea.value;
          this.refreshPreview();
        },
        focus: () => {
          window.setTimeout(() => textarea.scrollIntoView({ block: "nearest" }), 150);
        },
      },
    });
    textarea.value = draft.text;
    textarea.placeholder = placeholderForKind(draft.kind);
    textarea.rows = 5;
    this.textareaEl = textarea;

    contentEl.append(
      el(
        "div",
        {
          class: "slide-ink-report-kind-group",
          attrs: { role: "radiogroup", "aria-label": "Report type" },
        },
        ...this.kindButtons.map(([, btn]) => btn),
      ),
      textarea,
    );

    new Setting(contentEl)
      .setName("Include device and activity details")
      .setDesc(
        "Turn off to leave technical details out." +
          " File names, links, slide text, and ink are never included.",
      )
      .addToggle((toggle) => {
        toggle.setValue(draft.includeDetails);
        toggle.toggleEl.dataset.testid = "report-details-toggle";
        toggle.onChange((value) => {
          draft.includeDetails = value;
          draft.detailsOverridden = true;
          this.refreshPreview();
        });
        this.toggleSetter = (val) => {
          toggle.setValue(val);
        };
      })
      .settingEl.addClass("slide-ink-report-details-setting");

    this.previewSummaryEl = el("summary", {
      class: "slide-ink-report-preview-summary",
      data: { testid: "report-preview-summary" },
    });
    this.previewPreEl = el("pre", {
      class: "slide-ink-report-preview-pre",
      data: { testid: "report-preview" },
    });
    this.statusEl = el("div", {
      class: "slide-ink-report-status",
      data: { testid: "report-status" },
      attrs: { role: "status", "aria-live": "polite" },
    });

    const baseNotice =
      "Nothing is sent automatically. Saving puts the report in your vault," +
      " where it may sync to other devices.";

    contentEl.append(
      el(
        "details",
        { class: "slide-ink-report-preview-box", data: { testid: "report-preview-details" } },
        this.previewSummaryEl,
        this.previewPreEl,
      ),
      el("p", {
        text: showGitHub ? `${baseNotice} GitHub issues are public.` : baseNotice,
        class: "slide-ink-report-note",
        data: { testid: "report-privacy-notice" },
      }),
      this.statusEl,
      el(
        "div",
        { class: "slide-ink-report-actions" },
        touchButton("Save to vault", "report-save-btn", () => void this.handleSaveToVault(), "mod-cta"),
        touchButton("Copy", "report-copy-btn", () => void this.handleCopy()),
        showGitHub &&
          touchButton("Open on GitHub", "report-github-btn", () => void this.handleOpenGitHub()),
      ),
    );

    this.syncKindButtons();
    this.refreshPreview();
  }

  buildCurrentReport(): string {
    const { draft } = this.options;
    return buildReportMarkdown({
      kind: draft.kind,
      text: draft.text,
      includeDetails: draft.includeDetails,
      environment: this.snapshotEnv ?? this.collectEnv(),
      events: this.snapshotEvents,
      date: this.snapshotDate,
    });
  }

  private collectEnv(): ReportEnvironment {
    return collectReportEnvironment({
      pluginVersion: this.options.pluginVersion,
      settings: this.options.getSettings(),
      activityLogEnabled: this.options.activityLog.isEnabled(),
    });
  }

  private selectKind(kind: ReportKind): void {
    const { draft } = this.options;
    draft.kind = kind;
    if (!draft.detailsOverridden) {
      draft.includeDetails = kind === "problem";
      this.toggleSetter?.(draft.includeDetails);
    }
    if (this.textareaEl) this.textareaEl.placeholder = placeholderForKind(kind);
    this.syncKindButtons();
    this.refreshPreview();
  }

  private syncKindButtons(): void {
    for (const [kind, btn] of this.kindButtons) {
      const selected = kind === this.options.draft.kind;
      btn.setAttribute("aria-checked", String(selected));
      btn.classList.toggle("mod-cta", selected);
    }
  }

  private refreshPreview(): void {
    if (this.previewSummaryEl) {
      this.previewSummaryEl.textContent = this.options.draft.includeDetails
        ? `Preview exact report (${this.snapshotEvents.length} log events)`
        : "Preview exact report (details omitted)";
    }
    if (this.previewPreEl) this.previewPreEl.textContent = this.buildCurrentReport();
  }

  private reportStatus(notice: string, status: string): void {
    new Notice(notice);
    if (this.statusEl) this.statusEl.textContent = status;
  }

  private async handleSaveToVault(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const savedPath = await saveReportToVault(this.app, this.buildCurrentReport(), this.snapshotDate);
      this.reportStatus(`Saved report to ${savedPath}`, `Saved to ${savedPath}`);
    } catch (error) {
      this.options.activityLog.recordError(error, "plugin");
      const msg = errorMessage(error);
      this.reportStatus(`Could not save report: ${msg}`, "Could not save report.");
    } finally {
      this.busy = false;
    }
  }

  private async handleCopy(): Promise<void> {
    const ok = await copyTextToClipboard(this.buildCurrentReport());
    this.reportStatus(
      ok ? "Copied report to clipboard." : "Could not copy report to clipboard.",
      ok ? "Copied to clipboard." : "Copy failed. Expand the preview to copy manually.",
    );
  }

  private async handleOpenGitHub(): Promise<void> {
    const { draft, githubIssuesUrl = GITHUB_ISSUES_URL } = this.options;
    const fullReport = this.buildCurrentReport();
    const { url, truncated } = buildGitHubIssueUrl({
      kind: draft.kind,
      text: draft.text,
      fullReport,
      baseUrl: githubIssuesUrl,
    });
    if (truncated) {
      await copyTextToClipboard(fullReport);
      this.reportStatus(
        "Full report copied to clipboard. Paste it into the GitHub issue.",
        "Full report copied to clipboard. Paste it on GitHub.",
      );
    }
    if (typeof window !== "undefined" && typeof window.open === "function") {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }
}

export class ActivityLogModal extends ViewportModal {
  private preEl: HTMLPreElement | null = null;
  private countEl: HTMLParagraphElement | null = null;
  private clearBtn: HTMLButtonElement | null = null;

  constructor(
    app: App,
    private readonly activityLog: ActivityLog,
    private readonly onChanged?: () => void,
  ) {
    super(app);
  }

  onOpen(): void {
    const contentEl = this.prepareContent(
      "Slide Ink activity log",
      "slide-ink-log-modal",
      "slide-ink-log-modal",
    );

    this.countEl = el("p", { class: "slide-ink-report-note" });
    this.preEl = el("pre", { class: "slide-ink-log-pre", data: { testid: "activity-log-pre" } });
    this.clearBtn = touchButton(
      "Clear log",
      "log-modal-clear-btn",
      () => {
        this.activityLog.clear();
        new Notice("Cleared Slide Ink activity log.");
        this.renderEvents();
        this.onChanged?.();
      },
      "mod-warning",
    );

    const onCopy = (): void => {
      const text = formatActivityLogText(this.activityLog.getEvents());
      void copyTextToClipboard(text).then((ok) => {
        new Notice(ok ? "Copied activity log to clipboard." : "Could not copy activity log.");
      });
    };

    contentEl.append(
      this.countEl,
      this.preEl,
      el(
        "div",
        { class: "slide-ink-log-actions" },
        this.clearBtn,
        el(
          "div",
          { class: "slide-ink-log-actions-right" },
          touchButton("Copy log", "log-modal-copy-btn", onCopy),
          touchButton("Close", "log-modal-close-btn", () => this.close(), "mod-cta"),
        ),
      ),
    );
    this.renderEvents();
  }

  private renderEvents(): void {
    const events = this.activityLog.getEvents();
    if (this.countEl) {
      this.countEl.textContent =
        `Stored on this device only (${events.length} events).` +
        " Contains no file names, links, slide text, or ink.";
    }
    if (this.preEl) {
      this.preEl.textContent =
        events.length === 0 ? "No activity recorded yet." : formatActivityLogText(events);
    }
    if (this.clearBtn) this.clearBtn.disabled = events.length === 0;
  }
}
