import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";

const targets = [
  { entry: "src/main.ts", root: ".", out: "dist/slide-ink", platform: "browser" },
  { entry: "helper/src/main.ts", root: "helper", out: "dist/slide-ink-helper", platform: "node" },
  { entry: "harness/main.ts", root: "harness", out: "dist/harness", platform: "browser" },
];

await Promise.all(
  targets
    .filter(({ entry }) => existsSync(entry))
    .map(async ({ entry, root, out, platform }) => {
      await mkdir(out, { recursive: true });
      await build({
        entryPoints: [entry],
        outfile: `${out}/main.js`,
        bundle: true,
        format: out.endsWith("harness") ? "iife" : "cjs",
        platform,
        target: "es2022",
        external: ["obsidian", "electron"],
        minify: true,
      });
      for (const name of ["manifest.json", "styles.css", "index.html"]) {
        if (existsSync(`${root}/${name}`)) await copyFile(`${root}/${name}`, `${out}/${name}`);
      }
    }),
);
