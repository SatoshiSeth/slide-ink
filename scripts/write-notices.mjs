import { build } from "esbuild";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";

const OUTPUT = "THIRD-PARTY-NOTICES.md";
const EXTRA_LICENSE_FILES = { pako: ["lib/zlib/README"] };
const ASSET_NOTICES = [
  { name: "Standard shape definitions (Apache POI)", license: "Apache-2.0", file: "assets/presets/LICENSE.txt" },
  { name: "Caladea 1.002 (SlideInk Book)", license: "Apache-2.0", file: "assets/fonts/Caladea-LICENSE.txt" },
  { name: "Carlito 1.103 (SlideInk Humanist)", license: "OFL-1.1", file: "assets/fonts/Carlito-LICENSE.txt" },
  {
    name: "Liberation Fonts 2.1.5 (SlideInk Sans, SlideInk Serif, SlideInk Mono)",
    license: "OFL-1.1",
    file: "assets/fonts/Liberation-LICENSE.txt",
  },
];
const entryPoints = ["src/main.ts"].filter(existsSync);

const { metafile } = await build({
  entryPoints,
  bundle: true,
  write: false,
  metafile: true,
  platform: "node",
  external: ["obsidian", "electron"],
  outdir: "unused",
});

const packages = new Set();
for (const input of Object.keys(metafile.inputs)) {
  const name = input.match(/.*node_modules\/((?:@[^/]+\/)?[^/]+)\//)?.[1];
  if (name) packages.add(name);
}

const sections = [];
for (const name of [...packages].sort()) {
  const folder = `node_modules/${name}`;
  const { version, license } = JSON.parse(await readFile(`${folder}/package.json`, "utf8"));
  const licenseFile = (await readdir(folder)).find((file) => /^licen[sc]e/i.test(file));
  if (!licenseFile) throw new Error(`${name} has no license file`);
  const files = [licenseFile, ...(EXTRA_LICENSE_FILES[name] ?? [])];
  const texts = await Promise.all(files.map((file) => readFile(`${folder}/${file}`, "utf8")));
  const text = texts.map((part) => part.replaceAll("\r\n", "\n").trim()).join("\n\n");
  sections.push(`## ${name} ${version}\n\nLicense: ${license}\n\n\`\`\`text\n${text}\n\`\`\`\n`);
}

for (const asset of ASSET_NOTICES) {
  if (!existsSync(asset.file)) continue;
  const text = (await readFile(asset.file, "utf8")).replaceAll("\r\n", "\n").trim();
  sections.push(`## ${asset.name}\n\nLicense: ${asset.license}\n\n\`\`\`text\n${text}\n\`\`\`\n`);
}

const notices =
  "# Third-party notices\n\n" +
  "The released plugin files contain the packages, fonts and data below.\n" +
  "`npm run notices` writes this file from what the build includes, so do not edit it by hand.\n\n" +
  sections.join("\n");

if (process.argv.includes("--check")) {
  if ((await readFile(OUTPUT, "utf8")) !== notices) {
    console.error(`${OUTPUT} is out of date. Run npm run notices.`);
    process.exit(1);
  }
} else {
  await writeFile(OUTPUT, notices);
}
