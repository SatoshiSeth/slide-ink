import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const tag = process.argv[2];
const failures = [];
const expect = (ok, message) => ok || failures.push(message);

for (const root of [".", "helper"]) {
  const path = `${root}/manifest.json`;
  if (!existsSync(path)) continue;
  const { id, name, version, minAppVersion, description, author } = await readJson(path);
  expect(/^[a-z]+(-[a-z]+)*$/.test(id) && !/obsidian|plugin$/.test(id), `${path}: id "${id}"`);
  expect(!/obsidian|plugin/i.test(name), `${path}: name "${name}"`);
  expect(/^\d+\.\d+\.\d+$/.test(version), `${path}: version "${version}"`);
  expect(/^\d+\.\d+\.\d+$/.test(minAppVersion), `${path}: minAppVersion "${minAppVersion}"`);
  expect(description.length <= 250 && description.endsWith("."), `${path}: description`);
  expect(author, `${path}: author`);
}

const { version, minAppVersion } = await readJson("manifest.json");
expect((await readJson("package.json")).version === version, "package.json has another version");
expect((await readJson("versions.json"))[version] === minAppVersion, `versions.json lacks ${version}`);
if (tag) expect(tag === version, `Tag ${tag} is not the manifest version ${version}`);

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
