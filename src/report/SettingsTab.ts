import {
  Notice,
  PluginSettingTab,
  type App,
  type ButtonComponent,
  type Plugin,
  type Setting,
  type SettingDefinitionItem,
} from "obsidian";
import type { SlideInkSettings } from "../deck/types";
import type { ActivityLog } from "./activityLog";

export interface SlideInkSettingsPlugin extends Plugin {
  readonly activityLog: ActivityLog;
  getSettings(): SlideInkSettings;
  updateSettings(updater: (settings: SlideInkSettings) => void): Promise<void>;
  openReportModal(): void;
  openActivityLogModal(onChanged?: () => void): void;
}

function wireTouchButton(
  btn: ButtonComponent,
  text: string,
  testid: string,
  onClick: () => void,
): ButtonComponent {
  btn.setButtonText(text).onClick(onClick);
  btn.buttonEl.addClass("slide-ink-touch-btn");
  btn.buttonEl.dataset.testid = testid;
  return btn;
}

export class SlideInkSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: SlideInkSettingsPlugin) {
    super(app, plugin);
    this.containerEl.dataset.testid = "slide-ink-settings-tab";
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      {
        type: "group",
        heading: "PDF files",
        items: [
          {
            name: "Show ink in the PDF file",
            desc: "Save your ink as removable annotations inside the PDF so other viewers show it.",
            render: (setting) => this.renderPdfInkToggle(setting),
          },
        ],
      },
      {
        type: "group",
        heading: "Reports and diagnostics",
        items: [
          {
            name: "Report a problem or send feedback",
            desc: "Save a report to your vault, copy it or open it on GitHub. Nothing is sent automatically.",
            render: (setting) => this.renderReportButton(setting),
          },
          {
            name: "Activity log",
            desc: "Keeps a short log of recent Slide Ink events on this device only.",
            aliases: ["View log", "Clear log"],
            render: (setting) => this.renderLogToggle(setting),
          },
          { name: "", searchable: false, render: (setting) => this.renderLogStatus(setting) },
        ],
      },
    ];
  }

  private renderPdfInkToggle(setting: Setting): void {
    setting.addToggle((toggle) => {
      toggle.setValue(this.plugin.getSettings().writeInkToPdf !== false).onChange((value) => {
        void this.plugin.updateSettings((s) => {
          s.writeInkToPdf = value;
          if (value) s.pdfInkOptOutDecks = [];
        });
      });
      toggle.toggleEl.dataset.testid = "settings-pdf-ink-toggle";
    });
  }

  private renderReportButton(setting: Setting): void {
    setting.addButton((btn) =>
      wireTouchButton(btn, "Open report", "settings-report-btn", () =>
        this.plugin.openReportModal(),
      ).setCta(),
    );
  }

  private renderLogToggle(setting: Setting): void {
    setting.addToggle((toggle) => {
      toggle.setValue(this.plugin.activityLog.isEnabled()).onChange((value) => {
        this.plugin.activityLog.setEnabled(value);
        this.update();
      });
      toggle.toggleEl.dataset.testid = "settings-log-toggle";
    });
  }

  private renderLogStatus(setting: Setting): void {
    const { activityLog } = this.plugin;
    const enabled = activityLog.isEnabled();
    const eventCount = enabled ? activityLog.getEvents().length : 0;
    setting
      .setDesc(
        enabled
          ? `${eventCount} ${eventCount === 1 ? "event" : "events"} stored on this device.`
          : "Activity log is turned off and cleared.",
      )
      .addButton((btn) =>
        wireTouchButton(btn, "View log", "settings-view-log-btn", () =>
          this.plugin.openActivityLogModal(() => this.update()),
        ),
      )
      .addButton((btn) =>
        wireTouchButton(btn, "Clear log", "settings-clear-log-btn", () => {
          activityLog.clear();
          new Notice("Cleared Slide Ink activity log.");
          this.update();
        })
          .setDestructive()
          .setDisabled(eventCount === 0),
      )
      .settingEl.addClass("slide-ink-settings-subrow");
  }
}
