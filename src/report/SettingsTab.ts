import { Notice, PluginSettingTab, Setting, type App, type ButtonComponent, type Plugin } from "obsidian";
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

function markDestructiveButton(btn: ButtonComponent): ButtonComponent {
  if (typeof btn.setDestructive === "function") return btn.setDestructive();
  btn.buttonEl.addClass("mod-warning");
  return btn;
}

export class SlideInkSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: SlideInkSettingsPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.dataset.testid = "slide-ink-settings-tab";

    new Setting(containerEl).setName("PDF files").setHeading();
    new Setting(containerEl)
      .setName("Show ink in the PDF file")
      .setDesc("Save your ink as removable annotations inside the PDF so other viewers show it.")
      .addToggle((toggle) => {
        toggle.setValue(this.plugin.getSettings().writeInkToPdf !== false).onChange((value) => {
          void this.plugin.updateSettings((s) => {
            s.writeInkToPdf = value;
            if (value) s.pdfInkOptOutDecks = [];
          });
        });
        toggle.toggleEl.dataset.testid = "settings-pdf-ink-toggle";
      });

    new Setting(containerEl).setName("Reports and diagnostics").setHeading();
    new Setting(containerEl)
      .setName("Report a problem or send feedback")
      .setDesc("Save a report to your vault, copy it or open it on GitHub. Nothing is sent automatically.")
      .addButton((btn) =>
        wireTouchButton(btn, "Open report", "settings-report-btn", () =>
          this.plugin.openReportModal(),
        ).setCta(),
      );

    const enabled = this.plugin.activityLog.isEnabled();
    const eventCount = enabled ? this.plugin.activityLog.getEvents().length : 0;

    new Setting(containerEl)
      .setName("Activity log")
      .setDesc("Keeps a short log of recent Slide Ink events on this device only.")
      .addToggle((toggle) => {
        toggle.setValue(enabled).onChange((value) => {
          this.plugin.activityLog.setEnabled(value);
          this.display();
        });
        toggle.toggleEl.dataset.testid = "settings-log-toggle";
      });

    const statusDesc = enabled
      ? `${eventCount} ${eventCount === 1 ? "event" : "events"} stored on this device.`
      : "Activity log is turned off and cleared.";

    new Setting(containerEl)
      .setDesc(statusDesc)
      .addButton((btn) =>
        wireTouchButton(btn, "View log", "settings-view-log-btn", () =>
          this.plugin.openActivityLogModal(() => this.display()),
        ),
      )
      .addButton((btn) =>
        markDestructiveButton(
          wireTouchButton(btn, "Clear log", "settings-clear-log-btn", () => {
            this.plugin.activityLog.clear();
            new Notice("Cleared Slide Ink activity log.");
            this.display();
          }),
        ).setDisabled(eventCount === 0),
      )
      .settingEl.addClass("slide-ink-settings-subrow");
  }
}
