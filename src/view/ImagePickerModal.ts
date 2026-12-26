import type { App, TFile } from "obsidian";
import { ChoiceModal, VaultFilePickerModal } from "./Modals";

const VAULT_IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif", "heic", "heif", "bmp"]);

export function isVaultImageFile(file: TFile): boolean {
  return VAULT_IMAGE_EXTENSIONS.has(file.extension.toLowerCase());
}

export class VaultImagePickerModal extends VaultFilePickerModal {
  constructor(app: App, onChoose: (file: TFile) => void) {
    super(
      app,
      "Choose an image from your vault...",
      (f) => isVaultImageFile(f) && !f.path.startsWith("Slide Ink/"),
      onChoose,
    );
  }
}

export class DeleteLayerModal extends ChoiceModal<boolean> {
  constructor(app: App, layerName: string, itemCount: number, onResult: (confirmed: boolean) => void) {
    const itemWord = itemCount === 1 ? "item" : "items";
    super(app, onResult, false, {
      classes: ["slide-ink-delete-layer-modal"],
      heading: `Delete layer "${layerName}"?`,
      paragraphs: [
        `This removes ${itemCount} ${itemWord} across this deck.` +
          " You can restore the layer and its contents with Undo.",
      ],
      buttons: [
        { text: "Cancel", choice: false, class: "slide-ink-touch-btn", data: { modalAction: "cancel" } },
        {
          text: "Delete layer",
          choice: true,
          class: "mod-warning slide-ink-touch-btn",
          data: { modalAction: "confirm-delete-layer" },
        },
      ],
    });
  }
}
