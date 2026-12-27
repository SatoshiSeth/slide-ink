import { readFile, writeFile } from "node:fs/promises";
import { zlibSync } from "fflate";

const OUTPUT = "src/convert/fontPack.ts";
const FONT_DIR = "assets/fonts";
const BASE91 =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!#$%&()*+,./:;<=>?@[]^_`{|}~'";

const FACES = [
  "SlideInkHumanist-Regular",
  "SlideInkHumanist-Bold",
  "SlideInkHumanist-Italic",
  "SlideInkHumanist-BoldItalic",
  "SlideInkBook-Regular",
  "SlideInkBook-Bold",
  "SlideInkBook-Italic",
  "SlideInkBook-BoldItalic",
  "SlideInkSans-Regular",
  "SlideInkSans-Bold",
  "SlideInkSerif-Regular",
  "SlideInkSerif-Bold",
  "SlideInkSerif-Italic",
  "SlideInkSerif-BoldItalic",
  "SlideInkMono-Regular",
  "SlideInkMono-Bold",
];

function encodeBase91(bytes) {
  let bits = 0;
  let count = 0;
  const out = [];
  for (let i = 0; i < bytes.length; i++) {
    bits |= bytes[i] << count;
    count += 8;
    if (count > 13) {
      let val = bits & 8191;
      if (val > 88) {
        bits >>= 13;
        count -= 13;
      } else {
        val = bits & 16383;
        bits >>= 14;
        count -= 14;
      }
      out.push(BASE91[val % 91], BASE91[(val / 91) | 0]);
    }
  }
  if (count > 0) {
    out.push(BASE91[bits % 91]);
    if (count > 7 || bits > 90) out.push(BASE91[(bits / 91) | 0]);
  }
  return out.join("");
}

const chunks = [];
const entries = [];
let offset = 0;

for (const name of FACES) {
  const raw = new Uint8Array(await readFile(`${FONT_DIR}/${name}.ttf`));
  const deflated = zlibSync(raw, { level: 9 });
  const encoded = encodeBase91(deflated);
  entries.push([name, offset, encoded.length, raw.byteLength]);
  chunks.push(encoded);
  offset += encoded.length;
}

const payload = chunks.join("");
const indexLines = entries.map(
  ([name, start, len, rawLen]) => `  [${JSON.stringify(name)}, ${start}, ${len}, ${rawLen}],`,
);

const content =
  `export type FontPackEntry = readonly [name: string, start: number, length: number, rawLength: number];\n\n` +
  `export const FONT_PACK_ALPHABET = ${JSON.stringify(BASE91)};\n\n` +
  `export const FONT_PACK_ENTRIES: readonly FontPackEntry[] = [\n` +
  `${indexLines.join("\n")}\n` +
  `];\n\n` +
  `export const FONT_PACK_DATA = ${JSON.stringify(payload)};\n`;

if (process.argv.includes("--check")) {
  const existing = await readFile(OUTPUT, "utf8").catch(() => "");
  if (existing !== content) {
    console.error(`${OUTPUT} is out of date. Run node scripts/pack-fonts.mjs.`);
    process.exit(1);
  }
} else {
  await writeFile(OUTPUT, content);
}
