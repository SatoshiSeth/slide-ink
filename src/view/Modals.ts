import { FuzzySuggestModal, Modal, Notice, type App, type TFile } from "obsidian";
import { importGoogleSlidesDeck } from "../deck/googleSlidesImport";
import { el } from "../ui/dom";
import { errorMessage } from "../util/errors";

export function syncModalViewportHeight(contentEl: HTMLElement): () => void {
  const applyHeight = (): void => {
    const win = typeof window !== "undefined" ? window : undefined;
    const height = win?.visualViewport?.height ?? win?.innerHeight ?? 760;
    contentEl.style.maxHeight = `${Math.max(240, Math.floor(height - 104))}px`;
  };
  applyHeight();
  const vv = typeof window !== "undefined" ? window.visualViewport : null;
  if (!vv) return () => undefined;
  vv.addEventListener("resize", applyHeight);
  vv.addEventListener("scroll", applyHeight);
  return () => {
    vv.removeEventListener("resize", applyHeight);
    vv.removeEventListener("scroll", applyHeight);
  };
}

export interface ChoiceModalSpec<T> {
  modalTitle?: string;
  classes: string[];
  testid?: string;
  heading?: string;
  paragraphs: Array<string | [string, string]>;
  buttons: Array<{ text: string; choice: T; class?: string; data?: Record<string, string> }>;
}

export class ChoiceModal<T> extends Modal {
  private resolved = false;

  constructor(
    app: App,
    private readonly resolveChoice: (choice: T) => void,
    private readonly dismissChoice: T,
    private readonly spec: ChoiceModalSpec<T>,
  ) {
    super(app);
  }

  onOpen(): void {
    const { spec, contentEl } = this;
    if (spec.modalTitle) this.setTitle(spec.modalTitle);
    contentEl.empty();
    contentEl.addClass(...spec.classes);
    if (spec.testid) contentEl.dataset.testid = spec.testid;

    if (spec.heading) {
      contentEl.createEl("h3", { text: spec.heading, cls: "slide-ink-modal-title" });
    }
    for (const para of spec.paragraphs) {
      const [text, cls] = typeof para === "string" ? [para, "slide-ink-modal-desc"] : para;
      contentEl.createEl("p", { text, cls });
    }
    const actions = contentEl.createDiv({ cls: "slide-ink-modal-actions" });
    for (const btn of spec.buttons) {
      const buttonEl = actions.createEl("button", {
        text: btn.text,
        type: "button",
        cls: btn.class,
      });
      if (btn.data) Object.assign(buttonEl.dataset, btn.data);
      buttonEl.addEventListener("click", () => this.finish(btn.choice));
    }
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.resolved) {
      this.resolved = true;
      this.resolveChoice(this.dismissChoice);
    }
  }

  private finish(choice: T): void {
    if (this.resolved) return;
    this.resolved = true;
    this.close();
    this.resolveChoice(choice);
  }
}

export class VaultFilePickerModal extends FuzzySuggestModal<TFile> {
  constructor(
    app: App,
    placeholder: string,
    private readonly filter: (file: TFile) => boolean,
    private readonly onChoose: (file: TFile) => void,
  ) {
    super(app);
    this.setPlaceholder(placeholder);
  }

  getItems(): TFile[] {
    return this.app.vault.getFiles().filter(this.filter).sort((a, b) => a.path.localeCompare(b.path));
  }

  getItemText(file: TFile): string {
    return file.path;
  }

  onChooseItem(file: TFile): void {
    this.onChoose(file);
  }
}

export class GoogleSlidesImportModal extends Modal {
  private inputEl: HTMLInputElement | null = null;
  private errorEl: HTMLDivElement | null = null;
  private submitBtn: HTMLButtonElement | null = null;
  private busy = false;

  constructor(
    app: App,
    private readonly onImported: (file: TFile) => void,
    private readonly onResult?: (ok: boolean) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("slide-ink-modal");

    this.inputEl = el("input", {
      class: "slide-ink-modal-input",
      attrs: { type: "url", placeholder: "https://docs.google.com/presentation/d/.../edit" },
    });
    this.errorEl = el("div", { class: "slide-ink-modal-error" });
    this.submitBtn = el("button", {
      text: "Import PDF",
      class: "mod-cta",
      attrs: { type: "submit" },
    });

    const onSubmit = (event: SubmitEvent): void => {
      event.preventDefault();
      void this.handleSubmit();
    };
    const desc =
      "Paste a Google Slides link shared with Anyone with the link (Viewer)." +
      " Slide Ink downloads a PDF copy into your vault.";

    contentEl.append(
      el("h3", { text: "Import Google Slides deck", class: "slide-ink-modal-title" }),
      el("p", { text: desc, class: "slide-ink-modal-desc" }),
      el(
        "form",
        { class: "slide-ink-modal-form", on: { submit: onSubmit } },
        this.inputEl,
        this.errorEl,
        el(
          "div",
          { class: "slide-ink-modal-actions" },
          el("button", { text: "Cancel", on: { click: () => this.close() } }),
          this.submitBtn,
        ),
      ),
    );
    window.setTimeout(() => this.inputEl?.focus(), 20);
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private async handleSubmit(): Promise<void> {
    if (this.busy || !this.inputEl || !this.errorEl || !this.submitBtn) return;
    const raw = this.inputEl.value.trim();
    if (!raw) {
      this.errorEl.textContent = "Paste a Google Slides link first.";
      return;
    }

    this.busy = true;
    this.errorEl.textContent = "";
    this.submitBtn.disabled = true;
    this.submitBtn.textContent = "Downloading...";
    try {
      const file = await importGoogleSlidesDeck(this.app, raw);
      this.onResult?.(true);
      new Notice(`Imported ${file.name}`);
      this.close();
      this.onImported(file);
    } catch (error) {
      this.onResult?.(false);
      this.errorEl.textContent = errorMessage(error);
    } finally {
      this.busy = false;
      this.submitBtn.disabled = false;
      this.submitBtn.textContent = "Import PDF";
    }
  }
}

export class CarryInkModal extends ChoiceModal<boolean> {
  constructor(
    app: App,
    deckPath: string,
    resolveChoice: (carryOver: boolean) => void,
    insertedSlideCount = 0,
    sourcePath?: string,
  ) {
    const count = Math.max(0, Math.floor(insertedSlideCount));
    const added = count === 1 ? "1 added slide" : `${count} added slides`;
    const powerPointName = sourcePath?.toLowerCase().endsWith(".pptx")
      ? sourcePath.slice(sourcePath.lastIndexOf("/") + 1)
      : null;
    const plainQuestion = powerPointName
      ? "Carry it over to the updated slides?"
      : "Carry those notes over to the updated deck?";
    const suffix = count > 0 ? `Keep your ink and ${added}?` : plainQuestion;
    super(app, resolveChoice, false, {
      classes: ["slide-ink-modal"],
      testid: "slide-ink-carry-ink-modal",
      heading: powerPointName ? "PowerPoint file changed" : "Deck file changed",
      paragraphs: [
        powerPointName
          ? `"${powerPointName}" changed since you wrote on it. Your ink is still saved. ${suffix}`
          : `The PDF bytes for "${deckPath}" changed, but earlier Slide Ink notes exist` +
            ` for this path. ${suffix}`,
      ],
      buttons: [
        { text: "Start fresh", choice: false, data: { testid: "carry-ink-fresh-btn" } },
        { text: "Carry ink over", choice: true, class: "mod-cta", data: { testid: "carry-ink-keep-btn" } },
      ],
    });
  }
}

export class PickPdfModal extends VaultFilePickerModal {
  constructor(app: App, onChoose: (file: TFile) => void) {
    super(
      app,
      "Choose a PDF to open in Slide Ink...",
      (f) => f.extension.toLowerCase() === "pdf",
      onChoose,
    );
  }
}

export class LargePdfInkModal extends ChoiceModal<boolean> {
  constructor(app: App, byteLength: number, resolveChoice: (allow: boolean) => void) {
    const mb = Math.max(1, Math.round(byteLength / (1024 * 1024)));
    super(app, resolveChoice, false, {
      classes: ["slide-ink-modal"],
      testid: "slide-ink-large-pdf-modal",
      heading: "Write ink to large PDF?",
      paragraphs: [
        `This PDF is ${mb} MB. Showing your ink inside the PDF means iCloud or sync will` +
          " upload the whole file again. Your notes are still kept in Slide Ink either way.",
      ],
      buttons: [
        { text: "Leave PDF unchanged", choice: false, data: { testid: "large-pdf-skip-btn" } },
        { text: "Write ink to PDF", choice: true, class: "mod-cta", data: { testid: "large-pdf-allow-btn" } },
      ],
    });
  }
}

export class ReconvertConfirmModal extends ChoiceModal<boolean> {
  constructor(
    app: App,
    pdfName: string,
    sourceName: string,
    info: { madeByBuiltIn: boolean; hasInk: boolean },
    resolveChoice: (confirmed: boolean) => void,
  ) {
    let message: string;
    if (!info.madeByBuiltIn && info.hasInk) {
      message =
        `"${pdfName}" was not created by Slide Ink's built-in converter and has notes attached. ` +
        `Converting "${sourceName}" again will replace the PDF. Your notes are kept in Slide Ink ` +
        "and you can carry them over when the deck opens.";
    } else if (!info.madeByBuiltIn) {
      message =
        `"${pdfName}" was not created by Slide Ink's built-in converter. ` +
        `Converting "${sourceName}" again will replace it with a new PDF.`;
    } else {
      message =
        `"${pdfName}" has Slide Ink notes. Converting "${sourceName}" again will replace the PDF. ` +
        "Your notes are kept in Slide Ink and you can carry them over if the slides changed.";
    }
    super(app, resolveChoice, false, {
      classes: ["slide-ink-modal"],
      testid: "slide-ink-reconvert-modal",
      heading: "Convert PowerPoint again?",
      paragraphs: [message],
      buttons: [
        { text: "Cancel", choice: false, data: { testid: "reconvert-cancel-btn" } },
        { text: "Convert again", choice: true, class: "mod-cta", data: { testid: "reconvert-confirm-btn" } },
      ],
    });
  }
}
