import { describe, expect, it } from "vitest";
import { parseXml } from "../../src/convert/xml";
import { applyGuideOp, pathEnds, shapePaths, trimPathEnds } from "../../src/convert/geometry";
import { presetNames } from "../../src/convert/presets";

describe("geometry and presets", () => {
  it("packs and evaluates all 187 ECMA-376 preset shapes with finite coordinates", () => {
    const names = presetNames();
    expect(names.length).toBe(187);

    const box = { x: 10, y: 20, w: 120, h: 80 };
    for (const name of names) {
      const geo = shapePaths(parseXml(`<a:spPr><a:prstGeom prst="${name}"/></a:spPr>`), box);
      expect(geo.paths.length).toBeGreaterThan(0);
      expect(Number.isFinite(geo.textRect.x)).toBe(true);
      expect(Number.isFinite(geo.textRect.w)).toBe(true);
      for (const sub of geo.paths) {
        expect(sub.path.length).toBeGreaterThan(0);
        for (const cmd of sub.path) {
          for (let i = 1; i < cmd.length; i++) {
            expect(Number.isFinite(cmd[i])).toBe(true);
          }
        }
      }
    }
  });

  it("supports all 17 guide formula operators", () => {
    expect(applyGuideOp(0, 42, 0, 0)).toBe(42);
    expect(applyGuideOp(1, 6, 7, 3)).toBe(14);
    expect(applyGuideOp(2, 10, 5, 3)).toBe(12);
    expect(applyGuideOp(3, 10, 8, 2)).toBe(9);
    expect(applyGuideOp(4, 1, 10, 20)).toBe(10);
    expect(applyGuideOp(4, 0, 10, 20)).toBe(20);
    expect(applyGuideOp(5, -7, 0, 0)).toBe(7);
    expect(applyGuideOp(6, 3, 9, 0)).toBe(3);
    expect(applyGuideOp(7, 3, 9, 0)).toBe(9);
    expect(applyGuideOp(8, 0, 15, 10)).toBe(10);
    expect(applyGuideOp(8, 0, -5, 10)).toBe(0);
    expect(applyGuideOp(9, 25, 0, 0)).toBe(5);
    expect(applyGuideOp(10, 3, 4, 0)).toBe(5);
    expect(applyGuideOp(11, 10, 5400000, 0)).toBeCloseTo(10, 5);
    expect(applyGuideOp(12, 10, 5400000, 0)).toBeCloseTo(0, 5);
    expect(applyGuideOp(13, 10, 2700000, 0)).toBeCloseTo(10, 5);
    expect(applyGuideOp(14, 0, 10, 0)).toBeCloseTo(5400000, 3);
    expect(applyGuideOp(15, 10, 3, 4)).toBeCloseTo(6, 5);
    expect(applyGuideOp(16, 10, 3, 4)).toBeCloseTo(8, 5);
  });

  it("applies avLst overrides, arcTo cubic curves, fill modes, and custGeom", () => {
    const box = { x: 0, y: 0, w: 100, h: 60 };
    const sharp = shapePaths(
      parseXml('<a:spPr><a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 0"/></a:avLst></a:prstGeom></a:spPr>'),
      box,
    );
    const pill = shapePaths(
      parseXml('<a:spPr><a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 50000"/></a:avLst></a:prstGeom></a:spPr>'),
      box,
    );
    expect(pill.paths[0]!.path.some((c) => c[0] === "C")).toBe(true);
    expect(sharp.paths[0]!.path).not.toEqual(pill.paths[0]!.path);

    const cube = shapePaths(parseXml('<a:spPr><a:prstGeom prst="cube"/></a:spPr>'), box);
    expect(cube.paths.some((p) => p.fill === "darkenLess")).toBe(true);
    expect(cube.paths.some((p) => p.fill === "lightenLess")).toBe(true);

    const custom = shapePaths(
      parseXml(`
        <a:spPr>
          <a:custGeom>
            <a:avLst><a:gd name="a1" fmla="val 50"/></a:avLst>
            <a:gdLst><a:gd name="mid" fmla="*/ w a1 100"/></a:gdLst>
            <a:rect l="0" t="0" r="mid" b="h"/>
            <a:pathLst>
              <a:path w="100" h="100" fill="norm" stroke="1">
                <a:moveTo><a:pt x="0" y="0"/></a:moveTo>
                <a:quadBezTo><a:pt x="50" y="0"/><a:pt x="100" y="100"/></a:quadBezTo>
                <a:arcTo wR="20" hR="20" stAng="0" swAng="5400000"/>
                <a:close/>
              </a:path>
            </a:pathLst>
          </a:custGeom>
        </a:spPr>
      `),
      box,
    );
    expect(custom.paths.length).toBe(1);
    expect(custom.paths[0]!.path.filter((c) => c[0] === "C").length).toBeGreaterThanOrEqual(2);
    expect(custom.textRect.w).toBeCloseTo(50, 3);

    const lineGeo = shapePaths(parseXml('<a:spPr><a:prstGeom prst="straightConnector1"/></a:spPr>'), box);
    const ends = pathEnds(lineGeo.paths[0]!.path)!;
    expect(ends[0]).toMatchObject({ x: box.x, y: box.y });
    expect(ends[1]).toMatchObject({ x: box.x + box.w, y: box.y + box.h });
    expect(pathEnds(cube.paths[0]!.path)).toBeNull();
    const trimmed = trimPathEnds(lineGeo.paths[0]!.path, 10, 10);
    expect(trimmed[0]![0]).toBe("M");
    expect(trimmed[0]![1]).toBeGreaterThan(0);
  });

  it("drops only the sub path that has a value that is not a number", () => {
    const triangle = (x: string): string =>
      `<a:path w="10" h="10"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="${x}" y="5"/></a:lnTo><a:close/></a:path>`;
    const { paths, textRect } = shapePaths(
      parseXml(`
        <a:spPr>
          <a:custGeom>
            <a:gdLst><a:gd name="broken" fmla="*/ w 1 0"/></a:gdLst>
            <a:rect l="broken" t="t" r="r" b="b"/>
            <a:pathLst>${triangle("broken")}${triangle("missing")}${triangle("")}${triangle("10")}</a:pathLst>
          </a:custGeom>
        </a:spPr>`),
      { x: 0, y: 0, w: 100, h: 100 },
    );
    expect(paths.map(({ path }) => path)).toEqual([[["M", 0, 0], ["L", 100, 50], ["Z"]]]);
    expect(textRect).toEqual({ x: 0, y: 0, w: 100, h: 100 });
  });
});
