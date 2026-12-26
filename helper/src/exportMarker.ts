import { readFile } from "node:fs/promises";
import { strFromU8, unzipSync } from "fflate";
import { hasSlideInkExportMarkerInCustomProps } from "../../src/deck/exportPptxPackage";
import { getSlideExtension } from "./paths";

export async function isSlideInkExportPackage(absPath: string): Promise<boolean> {
  if (getSlideExtension(absPath) !== ".pptx") return false;
  try {
    const buf = await readFile(absPath);
    if (buf.byteLength < 22) return false;
    const entries = unzipSync(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), {
      filter: (file) => file.name.toLowerCase() === "docprops/custom.xml",
    });
    const custom = Object.values(entries)[0];
    return custom ? hasSlideInkExportMarkerInCustomProps(strFromU8(custom)) : false;
  } catch {
    return false;
  }
}
