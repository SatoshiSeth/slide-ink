import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import ts from "typescript";

const roots = ["src", "helper", "harness", "scripts", "tests"];
const failures = [];

for (const root of roots.filter(existsSync)) {
  for (const name of await readdir(root, { recursive: true })) {
    if (name.includes("node_modules")) continue;
    const path = `${root}/${name}`;
    if (/\.css$/.test(name) && (await readFile(path, "utf8")).includes("/*")) failures.push(path);
    if (!/\.(ts|mjs|js)$/.test(name)) continue;
    const text = await readFile(path, "utf8");
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      const ranges = [
        ...(ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []),
        ...(ts.getTrailingCommentRanges(text, node.getEnd()) ?? []),
      ];
      if (node.kind !== ts.SyntaxKind.JsxText) {
        for (const range of ranges) failures.push(`${path}:${file.getLineAndCharacterOfPosition(range.pos).line + 1}`);
      }
      node.getChildren(file).forEach(visit);
    };
    visit(file);
  }
}

if (failures.length) {
  console.error([...new Set(failures)].join("\n"));
  process.exit(1);
}
