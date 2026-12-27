import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
import ts from "typescript";

const ref = process.argv[2];
const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });
const list = ref ? git("ls-tree", "-r", "--name-only", ref) : git("ls-files", "-co", "--exclude-standard");
const read = (path) => (ref ? git("show", `${ref}:${path}`) : readFileSync(path, "utf8"));

const AREAS = [
  ["src/convert", /^src\/convert\//],
  ["src/deck", /^src\/deck\//],
  ["src/ink", /^src\/ink\//],
  ["src/present", /^src\/present\//],
  ["src/report", /^src\/report\//],
  ["src/view", /^src\/view\//],
  ["src other", /^src\//],
  ["styles", /styles\.css$/],
  ["scripts", /^(scripts|tests\/harness)\//],
  ["tests", /^tests\//],
];

function countTokens(text) {
  const source = ts.createSourceFile("file.ts", text, ts.ScriptTarget.Latest, false);
  let count = 0;
  const visit = (node) => {
    const children = node.getChildren(source);
    if (children.length === 0) count += node.getWidth(source) > 0 ? 1 : 0;
    else children.forEach(visit);
  };
  visit(source);
  return count;
}

const rows = new Map(AREAS.map(([name]) => [name, { files: 0, lines: 0, tokens: 0, minified: 0, longest: 0 }]));
for (const path of list.split("\n")) {
  if (!/\.(ts|mjs|css)$/.test(path)) continue;
  const area = AREAS.find(([, pattern]) => pattern.test(path));
  if (!area) continue;
  let text;
  try {
    text = read(path);
  } catch {
    continue;
  }
  const row = rows.get(area[0]);
  const lines = text.split("\n").filter((line) => line.trim());
  row.files++;
  row.lines += lines.length;
  row.longest = Math.max(row.longest, ...lines.map((line) => line.length));
  const loader = path.endsWith(".css") ? "css" : path.endsWith(".ts") ? "ts" : "js";
  row.tokens += loader === "css" ? 0 : countTokens(text);
  row.minified += transformSync(text, { loader, minify: true }).code.length;
}
const total = { files: 0, lines: 0, tokens: 0, minified: 0, longest: 0 };
const shipped = { files: 0, lines: 0, tokens: 0, minified: 0, longest: 0 };
for (const [name, row] of rows) {
  for (const key of Object.keys(total)) {
    if (key === "longest") continue;
    total[key] += row[key];
    if (!["tests", "scripts"].includes(name)) shipped[key] += row[key];
  }
}
console.table(Object.fromEntries([...rows, ["shipped code", shipped], ["everything", total]]));
