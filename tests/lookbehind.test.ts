import { readdir, readFile } from "node:fs/promises";
import { expect, it } from "vitest";

it("has no text in src that reads as a regex lookbehind", async () => {
  const names = (await readdir("src", { recursive: true })).filter((name) => name.endsWith(".ts"));
  const found = [];
  for (const name of names) {
    if (/\?<[=!]/.test(await readFile(`src/${name}`, "utf8"))) found.push(name);
  }
  expect(names.length).toBeGreaterThan(0);
  expect(found).toEqual([]);
});
