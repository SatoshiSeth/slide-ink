import type { ConversionRecord, HelperData, HelperPersistence } from "./types";

const STRING_KEYS = ["sourcePath", "pdfPath", "sourceHash", "pdfHash"] as const;
const NUMBER_KEYS = ["sourceMtimeMs", "pdfMtimeMs", "convertedAt"] as const;

function normalizeHelperData(raw: unknown): HelperData {
  const records: Record<string, ConversionRecord> = {};
  const rawRecords =
    typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>).records : null;
  if (typeof rawRecords === "object" && rawRecords !== null) {
    for (const [key, value] of Object.entries(rawRecords as Record<string, unknown>)) {
      if (typeof value !== "object" || value === null) continue;
      const v = value as Record<string, unknown>;
      if (
        STRING_KEYS.every((k) => typeof v[k] === "string") &&
        NUMBER_KEYS.every((k) => typeof v[k] === "number")
      ) {
        records[key] = value as ConversionRecord;
      }
    }
  }
  return { version: 1, records };
}

export class HelperStore {
  private data: HelperData = { version: 1, records: {} };
  private loaded = false;
  private saveChain: Promise<void> = Promise.resolve();

  constructor(private readonly persistence: HelperPersistence) {}

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.data = normalizeHelperData(await this.persistence.load());
    this.loaded = true;
  }

  getRecord(pdfPath: string): ConversionRecord | undefined {
    return this.data.records[pdfPath];
  }

  getAllRecords(): Record<string, ConversionRecord> {
    return { ...this.data.records };
  }

  async setRecord(record: ConversionRecord): Promise<void> {
    await this.ensureLoaded();
    this.data.records[record.pdfPath] = record;
    await this.persist();
  }

  async moveRecord(
    oldPdfPath: string,
    newSourcePath: string,
    newPdfPath: string,
  ): Promise<ConversionRecord | null> {
    await this.ensureLoaded();
    const existing = this.data.records[oldPdfPath];
    if (!existing) return null;
    if (oldPdfPath !== newPdfPath) delete this.data.records[oldPdfPath];
    const updated = { ...existing, sourcePath: newSourcePath, pdfPath: newPdfPath };
    this.data.records[newPdfPath] = updated;
    await this.persist();
    return updated;
  }

  async deleteRecord(pdfPath: string): Promise<void> {
    await this.ensureLoaded();
    if (!(pdfPath in this.data.records)) return;
    delete this.data.records[pdfPath];
    await this.persist();
  }

  private persist(): Promise<void> {
    const snapshot: HelperData = { version: 1, records: { ...this.data.records } };
    this.saveChain = this.saveChain.then(() => this.persistence.save(snapshot));
    return this.saveChain;
  }
}
