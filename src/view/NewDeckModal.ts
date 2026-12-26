import { Modal, Notice, TFolder, normalizePath, type App, type TFile } from "obsidian";
import { findUniqueVaultPath } from "../deck/googleSlidesImport";
import {
  DEFAULT_NEW_DECK_NAME,
  createNewDeckPdf,
  sanitizeDeckName,
  toArrayBuffer,
} from "../deck/newDeck";
import { PAGE_STYLES, type PageStyle } from "../deck/types";
import { el } from "../ui/dom";
import { ChoiceModal, syncModalViewportHeight } from "./Modals";
import { errorMessage } from "../util/errors";

const SVG_NS = "http://www.w3.org/2000/svg";
const STYLE_LABELS: Record<PageStyle, string> = { blank: "Blank", lined: "Lined", grid: "Grid" };

export interface CreateDeckVaultResult {
  file: TFile;
  deckId: string;
  style: PageStyle;
}

export function resolveNewDeckParentFolder(app: App, explicitFolder?: TFolder): TFolder {
  return explicitFolder ?? app.fileManager.getNewFileParent(app.workspace.getActiveFile()?.path ?? "");
}

export async function createNewDeckInVault(
  app: App,
  options: { name: string; style: PageStyle; folder?: TFolder },
): Promise<CreateDeckVaultResult> {
  const safeName = sanitizeDeckName(options.name);
  const parent = resolveNewDeckParentFolder(app, options.folder);
  const folderPath = parent && !parent.isRoot() && parent.path && parent.path !== "/"
    ? normalizePath(parent.path)
    : "";
  const desiredPath = folderPath ? `${folderPath}/${safeName}.pdf` : `${safeName}.pdf`;
  const uniquePath = await findUniqueVaultPath(app, desiredPath);
  const created = await createNewDeckPdf(options.style);
  const file = await app.vault.createBinary(uniquePath, toArrayBuffer(created.bytes));
  return { file, deckId: created.deckId, style: created.style };
}

function svgNode(doc: Document, tag: string, attrs: Record<string, string | number>): SVGElement {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

function buildStylePreviewSvg(doc: Document, style: PageStyle): SVGSVGElement {
  const svg = svgNode(doc, "svg", {
    viewBox: "0 0 160 90",
    "aria-hidden": "true",
    class: "slide-ink-style-preview-svg",
  }) as SVGSVGElement;
  svg.appendChild(svgNode(doc, "rect", { x: 0, y: 0, width: 160, height: 90, fill: "#ffffff" }));
  const addLine = (x1: number, x2: number, y1: number, y2: number, stroke: string, width: string) =>
    svg.appendChild(svgNode(doc, "line", { x1, x2, y1, y2, stroke, "stroke-width": width }));

  if (style === "lined") {
    for (let y = 15; y <= 75; y += 12) addLine(10, 150, y, y, "#cbd2df", "1");
  } else if (style === "grid") {
    for (let x = 16; x < 160; x += 16) addLine(x, x, 0, 90, "#d1d7e2", "0.9");
    for (let y = 15; y < 90; y += 15) addLine(0, 160, y, y, "#d1d7e2", "0.9");
  }
  return svg;
}

export interface NewDeckModalOptions {
  app: App;
  folder?: TFolder;
  onCreated: (result: CreateDeckVaultResult) => void;
  onError?: (error: unknown) => void;
}

export class NewDeckModal extends Modal {
  private selectedStyle: PageStyle = "blank";
  private inputEl: HTMLInputElement | null = null;
  private errorEl: HTMLDivElement | null = null;
  private createBtn: HTMLButtonElement | null = null;
  private styleButtons = new Map<PageStyle, HTMLButtonElement>();
  private detachViewport: (() => void) | null = null;
  private busy = false;

  constructor(private readonly options: NewDeckModalOptions) {
    super(options.app);
  }

  onOpen(): void {
    this.setTitle("New deck");
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("slide-ink-modal", "slide-ink-new-deck-modal");
    contentEl.dataset.testid = "slide-ink-new-deck-modal";
    this.detachViewport = syncModalViewportHeight(contentEl);

    const inputId = "slide-ink-new-deck-name";
    const styleLabelId = "slide-ink-new-deck-style-label";
    const input = el("input", {
      class: "slide-ink-new-deck-input",
      data: { testid: "new-deck-name-input" },
      attrs: { type: "text", id: inputId, placeholder: DEFAULT_NEW_DECK_NAME, autocomplete: "off" },
    });
    input.value = DEFAULT_NEW_DECK_NAME;
    input.spellcheck = false;
    this.inputEl = input;

    this.styleButtons.clear();
    const styleCards = PAGE_STYLES.map((style, idx) => {
      const btn = el(
        "button",
        {
          class: "slide-ink-style-card",
          data: { style, testid: `new-deck-style-${style}` },
          attrs: { role: "radio" },
          on: {
            click: () => this.selectStyle(style),
            keydown: (event) => this.handleStyleKeydown(event, idx),
          },
        },
        el("div", { class: "slide-ink-style-preview" }, buildStylePreviewSvg(contentEl.ownerDocument, style)),
        el("span", { text: STYLE_LABELS[style], class: "slide-ink-style-label" }),
      );
      this.styleButtons.set(style, btn);
      return btn;
    });

    this.errorEl = el("div", {
      class: "slide-ink-modal-error",
      data: { testid: "new-deck-error" },
      attrs: { role: "alert" },
    });
    this.createBtn = el("button", {
      text: "Create",
      class: "mod-cta slide-ink-touch-btn",
      data: { testid: "new-deck-create-btn" },
      attrs: { type: "submit" },
    });

    const onSubmit = (event: SubmitEvent): void => {
      event.preventDefault();
      void this.handleCreate();
    };

    contentEl.append(
      el(
        "form",
        { class: "slide-ink-new-deck-form", on: { submit: onSubmit } },
        el(
          "div",
          { class: "slide-ink-new-deck-section" },
          el("label", { text: "Name", class: "slide-ink-field-label", attrs: { for: inputId } }),
          input,
        ),
        el(
          "div",
          { class: "slide-ink-new-deck-section" },
          el("div", { text: "Page style", class: "slide-ink-field-label", attrs: { id: styleLabelId } }),
          el(
            "div",
            {
              class: "slide-ink-style-grid",
              attrs: { role: "radiogroup", "aria-labelledby": styleLabelId },
            },
            ...styleCards,
          ),
        ),
        this.errorEl,
        el(
          "div",
          { class: "slide-ink-modal-actions" },
          el("button", {
            text: "Cancel",
            class: "slide-ink-touch-btn",
            data: { testid: "new-deck-cancel-btn" },
            on: { click: () => this.close() },
          }),
          this.createBtn,
        ),
      ),
    );
    this.syncStyleSelection();

    const doc = contentEl.ownerDocument;
    if (doc?.body && !doc.body.classList.contains("is-mobile")) {
      window.setTimeout(() => {
        this.inputEl?.focus();
        this.inputEl?.select();
      }, 20);
    }
  }

  onClose(): void {
    this.detachViewport?.();
    this.detachViewport = null;
    this.styleButtons.clear();
    this.contentEl.empty();
  }

  private handleStyleKeydown(event: KeyboardEvent, idx: number): void {
    const delta = ({ ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 })[event.key] ?? 0;
    if (delta === 0) return;
    event.preventDefault();
    const nextStyle = PAGE_STYLES[(idx + delta + PAGE_STYLES.length) % PAGE_STYLES.length];
    if (nextStyle) {
      this.selectStyle(nextStyle);
      this.styleButtons.get(nextStyle)?.focus();
    }
  }

  private selectStyle(style: PageStyle): void {
    this.selectedStyle = style;
    this.syncStyleSelection();
  }

  private syncStyleSelection(): void {
    for (const [style, btn] of this.styleButtons) {
      const selected = style === this.selectedStyle;
      btn.classList.toggle("is-selected", selected);
      btn.setAttribute("aria-checked", String(selected));
      btn.tabIndex = selected ? 0 : -1;
    }
  }

  private async handleCreate(): Promise<void> {
    if (this.busy || !this.inputEl || !this.errorEl || !this.createBtn) return;
    this.busy = true;
    this.errorEl.textContent = "";
    this.createBtn.disabled = true;
    this.createBtn.textContent = "Creating...";
    try {
      const result = await createNewDeckInVault(this.app, {
        name: this.inputEl.value,
        style: this.selectedStyle,
        folder: this.options.folder,
      });
      this.close();
      this.options.onCreated(result);
    } catch (error) {
      this.options.onError?.(error);
      const message = errorMessage(error);
      this.errorEl.textContent = message;
      new Notice(`Could not create deck: ${message}`);
    } finally {
      this.busy = false;
      this.createBtn.disabled = false;
      this.createBtn.textContent = "Create";
    }
  }
}

export type DuplicateDeckChoice = "separate" | "share" | "dismissed";

export function fileNameFromPath(filePath: string): string {
  return filePath.replace(/\\/g, "/").split("/").at(-1) ?? filePath;
}

export class DuplicateDeckModal extends ChoiceModal<DuplicateDeckChoice> {
  constructor(
    app: App,
    existingPath: string,
    resolveChoice: (choice: DuplicateDeckChoice) => void,
  ) {
    const fileName = fileNameFromPath(existingPath);
    super(app, resolveChoice, "dismissed", {
      modalTitle: "Duplicate deck",
      classes: ["slide-ink-modal", "slide-ink-duplicate-modal"],
      testid: "slide-ink-duplicate-modal",
      paragraphs: [
        [
          `This looks like a copy of ${fileName}. Should it have its own ink?`,
          "slide-ink-modal-desc slide-ink-duplicate-question",
        ],
        [
          "If you share ink, writing on either file updates both.",
          "slide-ink-modal-desc slide-ink-duplicate-hint",
        ],
      ],
      buttons: [
        {
          text: "Share ink",
          choice: "share",
          class: "slide-ink-touch-btn",
          data: { testid: "duplicate-share-btn" },
        },
        {
          text: "Use separate ink",
          choice: "separate",
          class: "mod-cta slide-ink-touch-btn",
          data: { testid: "duplicate-separate-btn" },
        },
      ],
    });
  }
}
