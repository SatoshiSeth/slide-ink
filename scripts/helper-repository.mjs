import { build } from "esbuild";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

const target = process.argv[2];
if (!target) {
  console.error("Usage: node scripts/helper-repository.mjs <new folder>");
  process.exit(1);
}
const out = resolve(target);
if (existsSync(out) && (await readdir(out)).some((name) => name !== ".git")) {
  console.error(`${out} is not empty`);
  process.exit(1);
}

async function put(from, to = from) {
  await mkdir(dirname(resolve(out, to)), { recursive: true });
  await cp(from, resolve(out, to), { recursive: true });
}

const helperTests = (await readdir("tests/helper"))
  .filter((name) => name.endsWith(".test.ts"))
  .map((name) => `tests/helper/${name}`);
const { metafile } = await build({
  entryPoints: ["helper/src/main.ts", ...helperTests],
  bundle: true,
  write: false,
  metafile: true,
  platform: "node",
  format: "esm",
  packages: "external",
  outdir: "unused",
});
const sources = new Set(Object.keys(metafile.inputs));
for (const name of await readdir("helper/src")) sources.add(`helper/src/${name}`);
for (const path of [...sources]) {
  for (const [, specifier] of (await readFile(path, "utf8")).matchAll(/from "(\.[^"]+)"/g)) {
    const found = `${resolve(dirname(path), specifier)}.ts`.slice(process.cwd().length + 1);
    if (existsSync(found)) sources.add(found);
  }
}

const shared = [
  ".gitignore",
  ".github",
  "LICENSE",
  "esbuild.config.mjs",
  "eslint.config.mjs",
  "tsconfig.json",
  "package-lock.json",
  "docs/HELPER.md",
  "scripts/check-comments.mjs",
  "scripts/check-release.mjs",
  "scripts/write-notices.mjs",
  ...(existsSync("vitest.config.ts") ? ["vitest.config.ts"] : []),
];
for (const path of [...sources, ...shared]) await put(path);
await put("helper/README.md", "README.md");
await put("helper/manifest.json");
await put("helper/manifest.json", "manifest.json");

const manifest = JSON.parse(await readFile("helper/manifest.json", "utf8"));
const pkg = JSON.parse(await readFile("package.json", "utf8"));
const lock = JSON.parse(await readFile("package-lock.json", "utf8"));
const identity = { name: manifest.id, version: manifest.version };
const repository = { ...pkg.repository, url: pkg.repository.url.replace("slide-ink", manifest.id) };
const writeJson = (name, value) => writeFile(resolve(out, name), `${JSON.stringify(value, null, 2)}\n`);
await writeJson("package.json", { ...pkg, ...identity, repository });
Object.assign(lock.packages[""], identity);
await writeJson("package-lock.json", { ...lock, ...identity });
await writeJson("versions.json", { [manifest.version]: manifest.minAppVersion });
console.log(`Wrote ${sources.size} source files to ${out}`);
