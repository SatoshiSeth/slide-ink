import { App, Modal } from "obsidian";
import path from "node:path";

export function confirmReconvertInModal(app: App, pdfPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (confirmed: boolean) => {
      if (settled) return;
      settled = true;
      resolve(confirmed);
    };
    const modal = new (class extends Modal {
      onOpen(): void {
        this.titleEl.setText("Re-convert slide deck?");
        this.contentEl.empty();
        this.contentEl.createEl("p", {
          text:
            `${path.basename(pdfPath)} is already up to date. Re-converting creates a new PDF ` +
            "with different bytes, so any ink on this deck will need to be carried over.",
        });
        const buttons = this.contentEl.createDiv({ cls: "modal-button-container" });
        for (const [text, confirmed, cls] of [
          ["Cancel", false, undefined],
          ["Re-convert", true, "mod-warning"],
        ] as const) {
          buttons.createEl("button", cls ? { text, cls } : { text }).addEventListener("click", () => {
            finish(confirmed);
            this.close();
          });
        }
      }
      onClose(): void {
        this.contentEl.empty();
        finish(false);
      }
    })(app);
    modal.open();
  });
}
