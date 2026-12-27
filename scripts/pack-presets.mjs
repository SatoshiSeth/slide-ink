import { readFileSync, writeFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";

const SOURCE = "assets/presets/preset-shape-definitions.xml";
const OUTPUT = "src/convert/presets.ts";

const BUILTINS = [
  "w", "h", "l", "t", "r", "b", "hc", "vc",
  "wd2", "wd3", "wd4", "wd5", "wd6", "wd8", "wd10", "wd12", "wd16", "wd32",
  "hd2", "hd3", "hd4", "hd5", "hd6", "hd8", "hd10", "hd12", "hd16", "hd32",
  "ss", "ssd2", "ssd4", "ssd6", "ssd8", "ssd16", "ssd32",
  "ls", "lsd2", "lsd4", "lsd6", "lsd8", "lsd16", "lsd32",
  "cd2", "cd4", "cd8", "3cd4", "3cd8", "5cd8", "7cd8",
];
const BUILTIN_INDEX = new Map(BUILTINS.map((name, i) => [name, i]));

const AV_NAMES = ["adj", "adj1", "adj2", "adj3", "adj4", "adj5", "adj6", "adj7", "adj8", "hf", "vf"];
const AV_INDEX = new Map(AV_NAMES.map((name, i) => [name, i]));

const OPS = [
  ["val", 1], ["*/", 3], ["+-", 3], ["+/", 3], ["?:", 3],
  ["abs", 1], ["min", 2], ["max", 2], ["pin", 3], ["sqrt", 1],
  ["mod", 3], ["sin", 2], ["cos", 2], ["tan", 2], ["at2", 2],
  ["cat2", 3], ["sat2", 3],
];
const OP_INDEX = new Map(OPS.map(([name], i) => [name, i]));

const FILL_MODES = {
  norm: 0,
  none: 1,
  lighten: 2,
  lightenLess: 3,
  darken: 4,
  darkenLess: 5,
};

const parseXmlSimple = (source) => {
  const top = { name: "", attrs: {}, children: [] };
  const stack = [top];
  let node = top;
  let at = 0;
  for (;;) {
    const open = source.indexOf("<", at);
    if (open < 0) break;
    const next = source.charCodeAt(open + 1);
    if (next === 47) {
      at = source.indexOf(">", open) + 1;
      if (!at || stack.length === 1) break;
      stack.pop();
      node = stack[stack.length - 1];
      continue;
    }
    if (next === 63) {
      at = source.indexOf("?>", open) + 2;
      if (at < 2) break;
      continue;
    }
    if (next === 33) {
      const end = source.startsWith("<!--", open) ? "-->" : ">";
      const close = source.indexOf(end, open);
      if (close < 0) break;
      at = close + end.length;
      continue;
    }
    let i = open + 1;
    while (i < source.length && source.charCodeAt(i) > 32 && source.charCodeAt(i) !== 62 && source.charCodeAt(i) !== 47) i++;
    const rawName = source.slice(open + 1, i);
    const child = { name: rawName.slice(rawName.indexOf(":") + 1), attrs: {}, children: [] };
    node.children.push(child);
    for (;;) {
      while (source.charCodeAt(i) <= 32) i++;
      const code = source.charCodeAt(i);
      if (i >= source.length || code === 62 || code === 47) break;
      const eq = source.indexOf("=", i);
      if (eq < 0) break;
      let q = eq + 1;
      while (source.charCodeAt(q) <= 32) q++;
      const end = source.indexOf(source[q], q + 1);
      if (end < 0) break;
      child.attrs[source.slice(i, eq).trim()] = source.slice(q + 1, end);
      i = end + 1;
    }
    at = source.indexOf(">", i) + 1;
    if (!at) break;
    if (source.charCodeAt(at - 2) !== 47) {
      stack.push(child);
      node = child;
    }
  }
  return top.children[0];
};

const child = (node, name) => node.children.find((entry) => entry.name === name);

const root = parseXmlSimple(readFileSync(SOURCE, "utf8"));

const constFreq = new Map();
const countConst = (value) => constFreq.set(value, (constFreq.get(value) ?? 0) + 1);

const parsedShapes = [];
for (const shape of root.children) {
  const slots = new Map(BUILTIN_INDEX);
  let nextSlot = BUILTINS.length;

  const avs = [];
  for (const gd of (child(shape, "avLst")?.children ?? []).filter((e) => e.name === "gd")) {
    const name = gd.attrs.name;
    const avId = AV_INDEX.get(name);
    if (avId === undefined) throw new Error(`Unknown av name ${name} in ${shape.name}`);
    const fmla = gd.attrs.fmla.trim();
    if (!fmla.startsWith("val ")) throw new Error(`Non-val av formula ${fmla} in ${shape.name}`);
    const val = Number(fmla.slice(4).trim());
    if (!Number.isInteger(val)) throw new Error(`Non-integer av value ${fmla} in ${shape.name}`);
    countConst(val);
    slots.set(name, nextSlot++);
    avs.push([avId, val]);
  }

  const resolveToken = (token) => {
    const slot = slots.get(token);
    if (slot !== undefined) return { kind: "slot", value: slot };
    const n = Number(token);
    if (Number.isInteger(n)) {
      countConst(n);
      return { kind: "const", value: n };
    }
    throw new Error(`Unknown token "${token}" in ${shape.name}`);
  };

  const gds = [];
  for (const gd of (child(shape, "gdLst")?.children ?? []).filter((e) => e.name === "gd")) {
    const parts = gd.attrs.fmla.trim().split(/\s+/);
    const opId = OP_INDEX.get(parts[0]);
    if (opId === undefined) throw new Error(`Unknown op ${parts[0]} in ${shape.name}`);
    const expected = OPS[opId][1];
    if (parts.length - 1 < expected) {
      throw new Error(`Arity mismatch for ${parts[0]} in ${shape.name}: ${gd.attrs.fmla}`);
    }
    const args = parts.slice(1, 1 + expected).map(resolveToken);
    slots.set(gd.attrs.name, nextSlot++);
    gds.push([opId, args]);
  }

  let rect = null;
  const rectNode = child(shape, "rect");
  if (rectNode) {
    const { l = "l", t = "t", r = "r", b = "b" } = rectNode.attrs;
    if (l !== "l" || t !== "t" || r !== "r" || b !== "b") {
      rect = [l, t, r, b].map(resolveToken);
    }
  }

  const paths = [];
  for (const pathNode of (child(shape, "pathLst")?.children ?? []).filter((e) => e.name === "path")) {
    const w = pathNode.attrs.w !== undefined ? Number(pathNode.attrs.w) : null;
    const h = pathNode.attrs.h !== undefined ? Number(pathNode.attrs.h) : null;
    const fill = FILL_MODES[pathNode.attrs.fill ?? "norm"];
    if (fill === undefined) throw new Error(`Unknown fill mode ${pathNode.attrs.fill} in ${shape.name}`);
    const noStroke = pathNode.attrs.stroke === "false" || pathNode.attrs.stroke === "0";
    const cmds = [];
    for (const cmd of pathNode.children) {
      if (cmd.name === "moveTo") {
        const pt = child(cmd, "pt");
        cmds.push([0, resolveToken(pt.attrs.x), resolveToken(pt.attrs.y)]);
      } else if (cmd.name === "lnTo") {
        const pt = child(cmd, "pt");
        cmds.push([1, resolveToken(pt.attrs.x), resolveToken(pt.attrs.y)]);
      } else if (cmd.name === "cubicBezTo") {
        const pts = cmd.children.filter((e) => e.name === "pt");
        cmds.push([2, ...pts.flatMap((pt) => [resolveToken(pt.attrs.x), resolveToken(pt.attrs.y)])]);
      } else if (cmd.name === "quadBezTo") {
        const pts = cmd.children.filter((e) => e.name === "pt");
        cmds.push([3, ...pts.flatMap((pt) => [resolveToken(pt.attrs.x), resolveToken(pt.attrs.y)])]);
      } else if (cmd.name === "arcTo") {
        const a = cmd.attrs;
        cmds.push([4, resolveToken(a.wR), resolveToken(a.hR), resolveToken(a.stAng), resolveToken(a.swAng)]);
      } else if (cmd.name === "close") {
        cmds.push([5]);
      } else {
        throw new Error(`Unknown path command ${cmd.name} in ${shape.name}`);
      }
    }
    paths.push({ w, h, fill, noStroke, cmds });
  }
  parsedShapes.push({ name: shape.name, avs, gds, rect, paths });
}

const consts = [...constFreq.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([v]) => v);
const constIndex = new Map(consts.map((v, i) => [v, i]));

const out = [];
const writeVarint = (n) => {
  let v = n >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
};
const writeSigned = (n) => {
  const u = n >= 0 ? n * 2 : -n * 2 - 1;
  let v = u;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
};
const namesBytes = Buffer.from(parsedShapes.map((s) => s.name).join("\n"), "utf8");
writeVarint(namesBytes.length);
for (const b of namesBytes) out.push(b);

writeVarint(consts.length);
for (const c of consts) writeSigned(c);

for (const shape of parsedShapes) {
  const body = [];
  const pushBodyVarint = (n) => {
    let v = n >>> 0;
    while (v >= 0x80) {
      body.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    body.push(v);
  };
  const pushBodyOp = (op) => {
    pushBodyVarint(op.kind === "slot" ? op.value * 2 : constIndex.get(op.value) * 2 + 1);
  };

  pushBodyVarint(shape.avs.length);
  for (const [avId, val] of shape.avs) {
    body.push(avId);
    pushBodyVarint(constIndex.get(val));
  }
  pushBodyVarint(shape.gds.length);
  for (const [opId, args] of shape.gds) {
    body.push(opId);
    for (const arg of args) pushBodyOp(arg);
  }
  pushBodyVarint((shape.paths.length << 1) | (shape.rect ? 1 : 0));
  if (shape.rect) {
    for (const op of shape.rect) pushBodyOp(op);
  }
  for (const p of shape.paths) {
    const flags =
      p.fill |
      (p.noStroke ? 8 : 0) |
      (p.w !== null ? 16 : 0) |
      (p.h !== null ? 32 : 0);
    body.push(flags);
    if (p.w !== null) pushBodyVarint(p.w);
    if (p.h !== null) pushBodyVarint(p.h);
    pushBodyVarint(p.cmds.length);
    for (const cmd of p.cmds) {
      body.push(cmd[0]);
      for (let i = 1; i < cmd.length; i++) pushBodyOp(cmd[i]);
    }
  }
  writeVarint(body.length);
  for (const b of body) out.push(b);
}

const raw = Buffer.from(out);
const compressed = deflateRawSync(raw, { level: 9 });
const b64 = compressed.toString("base64");

const tsSource = `import { inflateSync } from "fflate";

export type PresetFillMode = "norm" | "none" | "lighten" | "lightenLess" | "darken" | "darkenLess";

export interface PresetPathDef {
  readonly w: number | null;
  readonly h: number | null;
  readonly fill: PresetFillMode;
  readonly stroke: boolean;
  readonly cmds: readonly (readonly number[])[];
}

export interface PresetShapeDef {
  readonly avs: readonly (readonly [string, number])[];
  readonly gds: readonly (readonly [number, ...number[]])[];
  readonly rect: readonly [number, number, number, number] | null;
  readonly paths: readonly PresetPathDef[];
}

export const PRESET_BUILTIN_COUNT = ${BUILTINS.length};

const AV_NAMES = ${JSON.stringify(AV_NAMES)} as const;
const OP_ARITY = [${OPS.map(([, arity]) => arity).join(",")}] as const;
const CMD_ARITY = [2, 2, 6, 4, 4, 0] as const;
const FILL_MODES: readonly PresetFillMode[] = ["norm", "none", "lighten", "lightenLess", "darken", "darkenLess"];

const DATA =
  "${b64}";

interface PackedIndex {
  bytes: Uint8Array;
  consts: Float64Array;
  offsets: Map<string, number>;
  decoded: Map<string, PresetShapeDef>;
}

let index: PackedIndex | null = null;
let cur = 0;

function b64Val(c: number): number {
  if (c >= 65 && c <= 90) return c - 65;
  if (c >= 97 && c <= 122) return c - 71;
  if (c >= 48 && c <= 57) return c + 4;
  return c === 43 ? 62 : 63;
}

function decodeBase64(s: string): Uint8Array {
  const pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((s.length * 3) / 4 - pad);
  for (let i = 0, o = 0; i < s.length; i += 4) {
    const n =
      (b64Val(s.charCodeAt(i)) << 18) |
      (b64Val(s.charCodeAt(i + 1)) << 12) |
      (s.charCodeAt(i + 2) === 61 ? 0 : b64Val(s.charCodeAt(i + 2)) << 6) |
      (s.charCodeAt(i + 3) === 61 ? 0 : b64Val(s.charCodeAt(i + 3)));
    out[o++] = (n >> 16) & 255;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  return out;
}

function readVarint(bytes: Uint8Array): number {
  let result = 0;
  let mult = 1;
  for (;;) {
    const b = bytes[cur++]!;
    result += (b & 0x7f) * mult;
    if (b < 0x80) return result;
    mult *= 128;
  }
}

function loadIndex(): PackedIndex {
  if (index) return index;
  const bytes = inflateSync(decodeBase64(DATA));
  cur = 0;
  const namesLen = readVarint(bytes);
  const names = new TextDecoder().decode(bytes.subarray(cur, cur + namesLen)).split("\\n");
  cur += namesLen;
  const constCount = readVarint(bytes);
  const consts = new Float64Array(constCount);
  for (let i = 0; i < constCount; i++) {
    const u = readVarint(bytes);
    consts[i] = u % 2 === 0 ? u / 2 : -(u + 1) / 2;
  }
  const offsets = new Map<string, number>();
  for (const name of names) {
    const len = readVarint(bytes);
    offsets.set(name, cur);
    cur += len;
  }
  index = { bytes, consts, offsets, decoded: new Map() };
  return index;
}

export function presetConsts(): Float64Array {
  return loadIndex().consts;
}

export function presetNames(): string[] {
  return [...loadIndex().offsets.keys()];
}

export function getPreset(name: string): PresetShapeDef | undefined {
  const idx = loadIndex();
  const cached = idx.decoded.get(name);
  if (cached) return cached;
  const start = idx.offsets.get(name);
  if (start === undefined) return undefined;
  const { bytes, consts } = idx;
  cur = start;
  const avCount = readVarint(bytes);
  const avs: [string, number][] = [];
  for (let i = 0; i < avCount; i++) {
    const avId = bytes[cur++]!;
    avs.push([AV_NAMES[avId]!, consts[readVarint(bytes)]!]);
  }
  const gdCount = readVarint(bytes);
  const gds: [number, ...number[]][] = [];
  for (let i = 0; i < gdCount; i++) {
    const opId = bytes[cur++]!;
    const arity = OP_ARITY[opId]!;
    const entry: [number, ...number[]] = [opId];
    for (let k = 0; k < arity; k++) entry.push(readVarint(bytes));
    gds.push(entry);
  }
  const pathMeta = readVarint(bytes);
  const rect: [number, number, number, number] | null =
    (pathMeta & 1) === 1 ? [readVarint(bytes), readVarint(bytes), readVarint(bytes), readVarint(bytes)] : null;
  const pathCount = pathMeta >> 1;
  const paths: PresetPathDef[] = [];
  for (let i = 0; i < pathCount; i++) {
    const flags = bytes[cur++]!;
    const fill = FILL_MODES[flags & 7] ?? "norm";
    const stroke = (flags & 8) === 0;
    const w = (flags & 16) !== 0 ? readVarint(bytes) : null;
    const h = (flags & 32) !== 0 ? readVarint(bytes) : null;
    const cmdCount = readVarint(bytes);
    const cmds: number[][] = [];
    for (let c = 0; c < cmdCount; c++) {
      const cmdId = bytes[cur++]!;
      const arity = CMD_ARITY[cmdId]!;
      const row = [cmdId];
      for (let k = 0; k < arity; k++) row.push(readVarint(bytes));
      cmds.push(row);
    }
    paths.push({ w, h, fill, stroke, cmds });
  }
  const def: PresetShapeDef = { avs, gds, rect, paths };
  idx.decoded.set(name, def);
  return def;
}
`;

writeFileSync(OUTPUT, tsSource, "utf8");
console.log(
  `Packed ${parsedShapes.length} presets (${consts.length} consts): raw=${raw.byteLength}B, deflate=${compressed.byteLength}B, base64=${b64.length}B, file=${tsSource.length}B`,
);
