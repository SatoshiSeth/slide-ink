import { build } from "esbuild";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";

const OUTPUT = "THIRD-PARTY-NOTICES.md";
const EXTRA_LICENSE_FILES = { pako: ["lib/zlib/README"] };
const entryPoints = ["src/main.ts", "helper/src/main.ts"].filter(existsSync);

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

const notices =
  "# Third-party notices\n\n" +
  "The released plugin files contain the packages below.\n" +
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
