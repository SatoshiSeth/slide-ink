import type { SettingDefinitionGroup, SettingDefinitionRender } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SlideInkSettings } from "../../src/deck/types";
import { makeSettings } from "../helpers/builders";
import { MemoryLocalStorage } from "../helpers/memoryAdapter";
import { ensureGlobalWindow } from "../helpers/obsidianMock";

const mocks = vi.hoisted(() => {
  const makeEl = () => {
    const classes = new Set<string>();
    return { dataset: {} as Record<string, string>, classes, addClass: (name: string) => void classes.add(name) };
  };
  class FakeControl {
    readonly buttonEl = makeEl();
    readonly toggleEl = makeEl();
    value = false;
    text = "";
    disabled = false;
    destructive = false;
    trigger: (value?: boolean) => void = () => undefined;
    setValue = (value: boolean) => ((this.value = value), this);
    onChange = (cb: (value?: boolean) => void) => ((this.trigger = cb), this);
    onClick = (cb: () => void) => ((this.trigger = cb), this);
    setButtonText = (text: string) => ((this.text = text), this);
    setCta = () => this;
    setDestructive = () => ((this.destructive = true), this);
    setDisabled = (disabled: boolean) => ((this.disabled = disabled), this);
  }
  class FakeSetting {
    readonly settingEl = makeEl();
    readonly controls: FakeControl[] = [];
    desc = "";
    setDesc = (desc: string) => ((this.desc = desc), this);
    private add = (build: (control: FakeControl) => unknown) => {
      const control = new FakeControl();
      this.controls.push(control);
      build(control);
      return this;
    };
    addToggle = this.add;
    addButton = this.add;
  }
  class FakeSettingTab {
    readonly containerEl = makeEl();
    settingItems: unknown[] = [];
    updates = 0;
    getSettingDefinitions(): unknown[] {
      return [];
    }
    update(): void {
      this.updates++;
      this.settingItems = this.getSettingDefinitions();
    }
  }
  return { FakeSetting, FakeSettingTab, notices: [] as string[] };
});

vi.mock("obsidian", () => ({
  PluginSettingTab: mocks.FakeSettingTab,
  Notice: class {
    constructor(message: string) {
      mocks.notices.push(message);
    }
  },
}));

import { ActivityLog } from "../../src/report/activityLog";
import { SlideInkSettingTab, type SlideInkSettingsPlugin } from "../../src/report/SettingsTab";

function setup(overrides: Partial<SlideInkSettings> = {}) {
  const settings = Object.assign(makeSettings(), overrides);
  const activityLog = new ActivityLog({ storage: new MemoryLocalStorage(), now: () => 1700000000000, counterFlushMs: 0 });
  activityLog.clear();
  let logChanged: (() => void) | undefined;
  const openReportModal = vi.fn();
  const plugin = {
    activityLog,
    getSettings: () => settings,
    updateSettings: async (updater: (s: SlideInkSettings) => void) => updater(settings),
    openReportModal,
    openActivityLogModal: (onChanged?: () => void) => void (logChanged = onChanged),
  } as unknown as SlideInkSettingsPlugin;
  const tab = new SlideInkSettingTab({} as never, plugin);
  tab.update();

  const groups = () => tab.settingItems as SettingDefinitionGroup[];
  const rows = () => groups().flatMap((group) => group.items as SettingDefinitionRender[]);
  const render = () =>
    rows().map((row) => {
      const setting = new mocks.FakeSetting();
      row.render(setting as never, undefined as never);
      return setting;
    });
  const control = (testid: string) =>
    render()
      .flatMap((setting) => setting.controls)
      .find((c) => c.buttonEl.dataset.testid === testid || c.toggleEl.dataset.testid === testid)!;
  const record = () => activityLog.record({ type: "deck_changed_on_disk", reloaded: true });
  return {
    tab, settings, activityLog, openReportModal, groups, rows, render, control, record,
    updates: () => (tab as unknown as { updates: number }).updates,
    changeLogInModal: () => logChanged!(),
    status: () => render().at(-1)!,
  };
}

beforeEach(() => {
  ensureGlobalWindow();
  mocks.notices.length = 0;
});

describe("SlideInkSettingTab", () => {
  it("describes every setting for Obsidian's settings search", () => {
    const { tab, groups, rows } = setup();
    expect(groups().map((group) => group.heading)).toEqual(["PDF files", "Reports and diagnostics"]);
    expect(rows().filter((row) => row.searchable !== false).map((row) => row.name)).toEqual([
      "Show ink in the PDF file",
      "Report a problem or send feedback",
      "Activity log",
    ]);
    expect(rows().flatMap((row) => row.aliases ?? [])).toEqual(["View log", "Clear log"]);
    expect(tab.containerEl.dataset.testid).toBe("slide-ink-settings-tab");
    expect(Object.hasOwn(SlideInkSettingTab.prototype, "display")).toBe(false);
  });

  it("does not read the log or the settings to list the definitions", () => {
    const { tab, activityLog } = setup();
    const getEvents = vi.spyOn(activityLog, "getEvents");
    const isEnabled = vi.spyOn(activityLog, "isEnabled");
    tab.getSettingDefinitions();
    expect(getEvents).not.toHaveBeenCalled();
    expect(isEnabled).not.toHaveBeenCalled();
  });

  it("clears the opted-out decks only when ink in the PDF is turned on", () => {
    const { settings, control } = setup({ writeInkToPdf: true, pdfInkOptOutDecks: ["deck-a"] });
    expect(control("settings-pdf-ink-toggle").value).toBe(true);
    control("settings-pdf-ink-toggle").trigger(false);
    expect(settings).toMatchObject({ writeInkToPdf: false, pdfInkOptOutDecks: ["deck-a"] });
    expect(control("settings-pdf-ink-toggle").value).toBe(false);
    control("settings-pdf-ink-toggle").trigger(true);
    expect(settings).toMatchObject({ writeInkToPdf: true, pdfInkOptOutDecks: [] });
  });

  it("opens the report window", () => {
    const { control, openReportModal } = setup();
    expect(control("settings-report-btn").text).toBe("Open report");
    control("settings-report-btn").trigger();
    expect(openReportModal).toHaveBeenCalledTimes(1);
  });

  it("refreshes the count and the Clear log button after clearing, toggling and the log window", () => {
    const { control, record, status, updates, activityLog, changeLogInModal } = setup();
    expect(status().desc).toBe("0 events stored on this device.");
    expect(control("settings-clear-log-btn").disabled).toBe(true);

    record();
    expect(status().desc).toBe("1 event stored on this device.");
    expect(status().settingEl.classes.has("slide-ink-settings-subrow")).toBe(true);
    const clear = control("settings-clear-log-btn");
    expect([clear.disabled, clear.destructive]).toEqual([false, true]);
    expect(clear.buttonEl.classes.has("slide-ink-touch-btn")).toBe(true);
    let before = updates();
    clear.trigger();
    expect(updates()).toBe(before + 1);
    expect(mocks.notices).toEqual(["Cleared Slide Ink activity log."]);
    expect(control("settings-clear-log-btn").disabled).toBe(true);

    before = updates();
    control("settings-log-toggle").trigger(false);
    expect(updates()).toBe(before + 1);
    expect(control("settings-log-toggle").value).toBe(false);
    expect(status().desc).toBe("Activity log is turned off and cleared.");
    control("settings-log-toggle").trigger(true);

    record();
    control("settings-view-log-btn").trigger();
    activityLog.clear();
    before = updates();
    changeLogInModal();
    expect(updates()).toBe(before + 1);
    expect(status().desc).toBe("0 events stored on this device.");
  });
});
