import { describe, expect, it, vi } from "vitest";
import { formatSlideInkSourceComment } from "../../src/deck/sourceComment";
import { computeDeckId } from "../../src/deck/id";
import { InkStorage } from "../../src/deck/storage";
import { makeSlideInk, makeStroke } from "../helpers/builders";
import { MemoryStorageAdapter } from "../helpers/memoryAdapter";

vi.mock("obsidian", async () => (await import("../helpers/obsidianMock")).createObsidianMock());

const SOURCE = "Talk.pptx";
const PDF = "Talk.pptx.pdf";
const convertedOn = (device: string): Uint8Array =>
  new TextEncoder().encode(
    `%PDF-1.7\n${formatSlideInkSourceComment("ab".repeat(32))}\n1 0 obj\n<< /Device (${device}) >>\nendobj\n%%EOF\n`,
  );

async function syncedVault(...inkFrom: string[]) {
  const storage = new InkStorage({ adapter: new MemoryStorageAdapter(), now: () => 1700000000000 });
  for (const device of inkFrom) {
    const deckId = await computeDeckId(convertedOn(device));
    await storage.saveSlideInk(deckId, PDF, makeSlideInk(1, [makeStroke({ id: `from-${device}` })]), SOURCE);
  }
  const resolution = await storage.resolveDeck(PDF, convertedOn("mac"), SOURCE);
  const ink = await storage.loadAllSlideInk(resolution.deckId);
  return { resolution, strokes: ink.get(1)?.strokes.map((stroke) => stroke.id) ?? [] };
}

describe("one PowerPoint file converted to different bytes on two devices", () => {
  it("shows the ink on both devices when the synced PDF came first", async () => {
    const { resolution, strokes } = await syncedVault("mac");
    expect(resolution.matchedBy).toBe("hash");
    expect(strokes).toEqual(["from-mac"]);
  });

  it("shows the ink of the device whose PDF was replaced", async () => {
    const { resolution, strokes } = await syncedVault("phone");
    expect(resolution.matchedBy).toBe("hash");
    expect(strokes).toEqual(["from-phone"]);
  });

  it("keeps the ink of both devices together", async () => {
    const { strokes } = await syncedVault("mac", "phone");
    expect([...strokes].sort()).toEqual(["from-mac", "from-phone"]);
  });

  it("gives an edited PowerPoint file a new deck", async () => {
    const edited = new TextEncoder().encode(`%PDF-1.7\n${formatSlideInkSourceComment("cd".repeat(32))}\n%%EOF\n`);
    expect(await computeDeckId(edited)).not.toBe(await computeDeckId(convertedOn("mac")));
  });
});
