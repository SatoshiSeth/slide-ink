import { ItemView, Notice, normalizePath, type WorkspaceLeaf } from "obsidian";
import { findUniqueVaultPath } from "../deck/googleSlidesImport";
import { INK_ROOT_FOLDER, PENCIL_TEST_VIEW_TYPE } from "../deck/types";
import { mountPencilTest } from "./inkModule";

export function formatPencilReportPath(date: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  const stamp = [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`,
  ].join("-");
  return normalizePath(`${INK_ROOT_FOLDER}/tests/pencil-${stamp}.json`);
}

export class PencilTestView extends ItemView {
  private unmount: (() => void) | null = null;

  constructor(leaf: WorkspaceLeaf) {
    super(leaf);
    this.icon = "pen-tool";
  }

  getViewType(): string {
    return PENCIL_TEST_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Slide Ink Pencil test";
  }

  async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("slide-ink-pencil-test-host");
    this.unmount = mountPencilTest(this.contentEl, {
      onSave: (report: string) => this.saveReport(report).then(() => undefined),
    });
  }

  async onClose(): Promise<void> {
    this.unmount?.();
    this.unmount = null;
    this.contentEl.empty();
  }

  async saveReport(report: string, now: Date = new Date()): Promise<string> {
    const adapter = this.app.vault.adapter;
    for (const folder of [INK_ROOT_FOLDER, `${INK_ROOT_FOLDER}/tests`]) {
      const normalized = normalizePath(folder);
      if (!(await adapter.exists(normalized))) await adapter.mkdir(normalized);
    }
    const targetPath = await findUniqueVaultPath(this.app, formatPencilReportPath(now));
    await adapter.write(targetPath, report);
    new Notice(`Saved Pencil test report to ${targetPath}`);
    return targetPath;
  }
}
