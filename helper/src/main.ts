import { FileSystemAdapter, Notice, Plugin, TAbstractFile, TFile, TFolder } from "obsidian";
import { confirmReconvertInModal } from "./modal";
import {
  getSourcePathFromPdf,
  isSupportedSlidePath,
  scanVaultForICloudPlaceholders,
} from "./paths";
import { SlideConversionService } from "./service";
import type { ConversionOutcome } from "./types";

function isVaultSlideEntry(file: TAbstractFile): boolean {
  if (file instanceof TFile) return isSupportedSlidePath(file.path);
  return file instanceof TFolder && file.path.toLowerCase().endsWith(".key");
}

export default class SlideInkHelperPlugin extends Plugin {
  service: SlideConversionService | null = null;
  private unloaded = false;

  async onload(): Promise<void> {
    this.unloaded = false;
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) {
      new Notice("Slide Ink Helper requires a local desktop vault.");
      return;
    }

    const vaultRoot = adapter.getBasePath();
    const service = new SlideConversionService({
      vaultRoot,
      persistence: { load: () => this.loadData(), save: (data) => this.saveData(data) },
      notify: (message) => new Notice(message),
      moveFile: async (oldVaultPath, newVaultPath) => {
        const existing = this.app.vault.getAbstractFileByPath(oldVaultPath);
        if (!(existing instanceof TFile)) throw new Error(`PDF not found in vault: ${oldVaultPath}`);
        if (this.app.vault.getAbstractFileByPath(newVaultPath)) {
          throw new Error(`Target already exists in vault: ${newVaultPath}`);
        }
        await this.app.vault.rename(existing, newVaultPath);
      },
    });
    this.service = service;
    await service.init();
    if (this.unloaded) {
      service.dispose();
      return;
    }

    for (const [id, name, run] of [
      ["convert-current-file", "Convert current slide file to PDF", () => this.convertCurrentFile()],
      ["convert-all-files", "Convert all slide files to PDF", () => this.convertAllFiles()],
    ] as const) {
      this.addCommand({ id, name, callback: () => void run() });
    }

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        const target = isVaultSlideEntry(file)
          ? file.path
          : file instanceof TFile
            ? this.resolveTargetSlidePath(file.path)
            : null;
        if (!target) return;
        menu.addItem((item) =>
          item.setTitle("Convert slide to PDF").onClick(() => void this.convertSingleManual(target)),
        );
      }),
    );

    this.app.workspace.onLayoutReady(() => {
      if (this.unloaded || !this.service) return;
      const schedule = (file: TAbstractFile) => {
        if (isVaultSlideEntry(file)) this.service?.scheduleAuto(file.path);
      };
      this.registerEvent(this.app.vault.on("create", schedule));
      this.registerEvent(this.app.vault.on("modify", schedule));
      this.registerEvent(
        this.app.vault.on("rename", (file, oldPath) => {
          if (!this.service) return;
          if (file instanceof TFolder) {
            if (isVaultSlideEntry(file) || isSupportedSlidePath(oldPath)) {
              void this.service.handleFileRename(oldPath, file.path);
            } else {
              void this.service.handleFolderRename(oldPath, file.path);
            }
          } else if (
            file instanceof TFile &&
            (isSupportedSlidePath(file.path) ||
              isSupportedSlidePath(oldPath) ||
              getSourcePathFromPdf(oldPath) !== null)
          ) {
            void this.service.handleFileRename(oldPath, file.path);
          }
        }),
      );
      void this.collectVaultSlidePaths(vaultRoot).then((paths) => {
        if (!this.unloaded && this.service) void this.service.convertAll(paths, "auto");
      });
    });
  }

  onunload(): void {
    this.unloaded = true;
    this.service?.dispose();
    this.service = null;
  }

  async convertCurrentFile(): Promise<ConversionOutcome | null> {
    if (!this.service) return null;
    const active = this.app.workspace.getActiveFile();
    const targetPath = active ? this.resolveTargetSlidePath(active.path) : null;
    if (!targetPath) {
      new Notice("Slide Ink Helper: No supported slide file is active.");
      return null;
    }
    return this.convertSingleManual(targetPath);
  }

  async convertAllFiles(): Promise<ConversionOutcome[]> {
    if (!this.service) return [];
    const adapter = this.app.vault.adapter;
    const paths = await this.collectVaultSlidePaths(
      adapter instanceof FileSystemAdapter ? adapter.getBasePath() : null,
    );
    if (paths.length === 0) {
      new Notice("Slide Ink Helper: No slide files found in this vault.");
      return [];
    }
    new Notice(`Slide Ink Helper: Checking ${paths.length} slide file(s)...`);
    const outcomes = await this.service.convertAll(paths, "retry");
    let converted = 0;
    let skipped = 0;
    let failed = 0;
    for (const o of outcomes) {
      if (o.status === "converted") converted++;
      else if (o.status === "skipped") skipped++;
      else failed++;
    }
    new Notice(`Slide Ink Helper: Converted ${converted}, skipped ${skipped}, failed ${failed}.`);
    return outcomes;
  }

  private async convertSingleManual(sourcePath: string): Promise<ConversionOutcome | null> {
    if (!this.service) return null;
    const outcome = await this.service.convertCurrentWithConfirmation(sourcePath, (pdfPath) =>
      confirmReconvertInModal(this.app, pdfPath),
    );
    if (outcome.status === "converted") {
      new Notice(`Slide Ink Helper: Converted ${sourcePath} (${outcome.pageCount} pages).`);
    }
    return outcome;
  }

  private resolveTargetSlidePath(filePath: string): string | null {
    if (isSupportedSlidePath(filePath)) return filePath;
    const source = getSourcePathFromPdf(filePath);
    return source && this.app.vault.getAbstractFileByPath(source) ? source : null;
  }

  private async collectVaultSlidePaths(vaultRoot: string | null): Promise<string[]> {
    const found = new Set<string>();
    for (const file of this.app.vault.getAllLoadedFiles()) {
      if (isVaultSlideEntry(file)) found.add(file.path);
    }
    if (vaultRoot) {
      for (const placeholder of await scanVaultForICloudPlaceholders(vaultRoot)) found.add(placeholder);
    }
    return [...found];
  }
}
