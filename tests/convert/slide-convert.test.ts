import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { convertWith, type ConvertDeps } from "../../src/convert/slide";
import { createFakeFontBook, createRecordingPdf, type RecordedCalls } from "./recordingPdf";

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02,
  0x08, 0x02, 0x00, 0x00, 0x00,
]);

function makeDeps(): { deps: ConvertDeps; recorded: RecordedCalls } {
  const recorded: RecordedCalls = {
    pages: [],
    textRequests: [],
    tableCalls: [],
    chartCalls: [],
  };
  const deps: ConvertDeps = {
    createPdf: () => {
      const rec = createRecordingPdf();
      const origAdd = rec.pdf.addPage.bind(rec.pdf);
      return {
        ...rec.pdf,
        addPage: (w, h) => {
          const p = origAdd(w, h);
          recorded.pages.push(rec.pages[rec.pages.length - 1]!);
          return p;
        },
      };
    },
    createFontBook: () => createFakeFontBook(),
    drawText: (scope, request) => {
      recorded.textRequests.push({ slideNumber: scope.slideNumber, request });
      return { height: 20 };
    },
    drawTable: (_scope, table, box, styles) => {
      recorded.tableCalls.push({ box, styles, table });
    },
    drawChart: (_scope, chart, box) => {
      recorded.chartCalls.push({ box, chart });
    },
  };
  return { deps, recorded };
}

function buildZip(files: Record<string, string | Uint8Array>): Uint8Array {
  const input: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(files)) {
    input[k] = typeof v === "string" ? strToU8(v) : v;
  }
  return zipSync(input);
}

describe("slide and convertWith", () => {
  it("handles inheritance, placeholders, groups, flips, links, shadows, SmartArt, OLE, AlternateContent, hidden slides, and EMF fallback", async () => {
    const { deps, recorded } = makeDeps();

    const deck = buildZip({
      "_rels/.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
        "</Relationships>",
      "ppt/presentation.xml": `
        <p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <p:sldIdLst>
            <p:sldId id="256" r:id="rId1"/>
            <p:sldId id="257" r:id="rId2"/>
          </p:sldIdLst>
          <p:sldSz cx="12192000" cy="6858000"/>
          <p:defaultTextStyle><a:lvl1pPr algn="l"/></p:defaultTextStyle>
        </p:presentation>`,
      "ppt/_rels/presentation.xml.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>' +
        "</Relationships>",
      "ppt/theme/theme1.xml": `
        <a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <a:themeElements>
            <a:clrScheme name="T">
              <a:dk1><a:srgbClr val="000000"/></a:dk1>
              <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
              <a:dk2><a:srgbClr val="222222"/></a:dk2>
              <a:lt2><a:srgbClr val="EEEEEE"/></a:lt2>
              <a:accent1><a:srgbClr val="336699"/></a:accent1>
            </a:clrScheme>
            <a:fontScheme name="F">
              <a:majorFont><a:latin typeface="Cambria"/></a:majorFont>
              <a:minorFont><a:latin typeface="Calibri"/></a:minorFont>
            </a:fontScheme>
            <a:fmtScheme name="S">
              <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
              <a:lnStyleLst><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
              <a:effectStyleLst/>
              <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
            </a:fmtScheme>
          </a:themeElements>
        </a:theme>`,
      "ppt/slideMasters/slideMaster1.xml": `
        <p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <p:cSld>
            <p:bg><p:bgPr><a:solidFill><a:srgbClr val="F4F4F4"/></a:solidFill></p:bgPr></p:bg>
            <p:spTree>
              <p:sp>
                <p:nvSpPr><p:cNvPr id="2" name="MasterBanner"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
                <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1270000" cy="127000"/></a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></p:spPr>
              </p:sp>
              <p:sp>
                <p:nvSpPr><p:cNvPr id="3" name="MasterTitle"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
                <p:spPr><a:xfrm><a:off x="635000" y="381000"/><a:ext cx="10160000" cy="1270000"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr>
                <p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle><a:lvl1pPr marL="10"/></a:lstStyle><a:p><a:r><a:t>Click to edit Master title</a:t></a:r></a:p></p:txBody>
              </p:sp>
              <p:sp>
                <p:nvSpPr><p:cNvPr id="4" name="MasterFooter"/><p:cNvSpPr/><p:nvPr><p:ph type="ftr"/></p:nvPr></p:nvSpPr>
                <p:spPr><a:xfrm><a:off x="635000" y="6000000"/><a:ext cx="2540000" cy="381000"/></a:xfrm></p:spPr>
                <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Footer prompt</a:t></a:r></a:p></p:txBody>
              </p:sp>
            </p:spTree>
          </p:cSld>
          <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1"/>
          <p:txStyles><p:titleStyle><a:lvl1pPr algn="ctr"/></p:titleStyle><p:bodyStyle/><p:otherStyle/></p:txStyles>
        </p:sldMaster>`,
      "ppt/slideMasters/_rels/slideMaster1.xml.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>' +
        "</Relationships>",
      "ppt/slideLayouts/slideLayout1.xml": `
        <p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <p:cSld>
            <p:spTree>
              <p:sp>
                <p:nvSpPr><p:cNvPr id="5" name="LayoutTitle"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
                <p:spPr><a:xfrm><a:off x="635000" y="508000"/></a:xfrm></p:spPr>
                <p:txBody><a:bodyPr wrap="square"/><a:lstStyle><a:lvl1pPr marL="20"/></a:lstStyle><a:p><a:r><a:t>Click to add title</a:t></a:r></a:p></p:txBody>
              </p:sp>
            </p:spTree>
          </p:cSld>
        </p:sldLayout>`,
      "ppt/slideLayouts/_rels/slideLayout1.xml.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>' +
        "</Relationships>",
      "ppt/slides/slide1.xml": `
        <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram">
          <p:cSld>
            <p:spTree>
              <p:sp>
                <p:nvSpPr><p:cNvPr id="10" name="Title"><a:hlinkClick r:id="rIdLink"/></p:cNvPr><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
                <p:spPr><a:effectLst><a:outerShdw dist="38100" dir="2700000"><a:srgbClr val="000000"><a:alpha val="40000"/></a:srgbClr></a:outerShdw></a:effectLst><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></p:spPr>
                <p:txBody><a:bodyPr lIns="91440"/><a:lstStyle><a:lvl1pPr marL="30"/></a:lstStyle><a:p><a:r><a:t>Hello Slide</a:t></a:r></a:p></p:txBody>
              </p:sp>
              <p:grpSp>
                <p:nvGrpSpPr><p:cNvPr id="11" name="G"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
                <p:grpSpPr>
                  <a:xfrm flipH="1"><a:off x="127000" y="1270000"/><a:ext cx="2540000" cy="1270000"/><a:chOff x="0" y="0"/><a:chExt cx="2540000" cy="1270000"/></a:xfrm>
                  <a:solidFill><a:srgbClr val="00AA00"/></a:solidFill>
                </p:grpSpPr>
                <p:sp>
                  <p:nvSpPr><p:cNvPr id="12" name="Child"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
                  <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1270000" cy="635000"/></a:xfrm><a:prstGeom prst="rect"/><a:grpFill/></p:spPr>
                  <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>GroupText</a:t></a:r></a:p></p:txBody>
                </p:sp>
              </p:grpSp>
              <p:cxnSp>
                <p:nvCxnSpPr><p:cNvPr id="19" name="Arrow"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr>
                <p:spPr><a:xfrm><a:off x="127000" y="2600000"/><a:ext cx="1270000" cy="0"/></a:xfrm><a:ln w="25400"><a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:tailEnd type="triangle" w="med" len="med"/></a:ln></p:spPr>
              </p:cxnSp>
              <p:pic>
                <p:nvPicPr><p:cNvPr id="13" name="Pic"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
                <p:blipFill><a:blip r:embed="rIdPng"><a:alphaModFix amt="80000"/></a:blip><a:srcRect l="10000" t="0" r="10000" b="0"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
                <p:spPr><a:xfrm><a:off x="3810000" y="1270000"/><a:ext cx="1270000" cy="1270000"/></a:xfrm><a:prstGeom prst="ellipse"/></p:spPr>
              </p:pic>
              <p:pic>
                <p:nvPicPr><p:cNvPr id="14" name="EmfPic"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
                <p:blipFill><a:blip r:embed="rIdEmf"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
                <p:spPr><a:xfrm><a:off x="5200000" y="1270000"/><a:ext cx="635000" cy="635000"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr>
              </p:pic>
              <p:graphicFrame>
                <p:nvGraphicFramePr><p:cNvPr id="15" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
                <p:xfrm><a:off x="127000" y="3000000"/><a:ext cx="3810000" cy="1270000"/></p:xfrm>
                <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl/></a:graphicData></a:graphic>
              </p:graphicFrame>
              <p:graphicFrame>
                <p:nvGraphicFramePr><p:cNvPr id="16" name="Chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
                <p:xfrm><a:off x="4000000" y="3000000"/><a:ext cx="3810000" cy="1270000"/></p:xfrm>
                <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="rIdChart"/></a:graphicData></a:graphic>
              </p:graphicFrame>
              <p:graphicFrame>
                <p:nvGraphicFramePr><p:cNvPr id="17" name="SmartArt"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
                <p:xfrm><a:off x="127000" y="4500000"/><a:ext cx="2540000" cy="1270000"/></p:xfrm>
                <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram"><dgm:relIds r:dm="rIdDm"/></a:graphicData></a:graphic>
              </p:graphicFrame>
              <p:graphicFrame>
                <p:nvGraphicFramePr><p:cNvPr id="18" name="Ole"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>
                <p:xfrm><a:off x="3000000" y="4500000"/><a:ext cx="1270000" cy="1270000"/></p:xfrm>
                <a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/presentationml/2006/ole">
                  <mc:AlternateContent>
                    <mc:Choice Requires="v"><p:oleObj/></mc:Choice>
                    <mc:Fallback><p:oleObj><p:pic><p:blipFill><a:blip r:embed="rIdPng"/></p:blipFill></p:pic></p:oleObj></mc:Fallback>
                  </mc:AlternateContent>
                </a:graphicData></a:graphic>
              </p:graphicFrame>
            </p:spTree>
          </p:cSld>
        </p:sld>`,
      "ppt/slides/_rels/slide1.xml.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdLayout" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
        '<Relationship Id="rIdLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://slideink.app" TargetMode="External"/>' +
        '<Relationship Id="rIdPng" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/img1.png"/>' +
        '<Relationship Id="rIdEmf" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/img2.emf"/>' +
        '<Relationship Id="rIdChart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/>' +
        '<Relationship Id="rIdDm" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/diagramData" Target="../diagrams/data1.xml"/>' +
        '<Relationship Id="rIdDsp" Type="http://schemas.microsoft.com/office/2007/relationships/diagramDrawing" Target="../diagrams/drawing1.xml"/>' +
        "</Relationships>",
      "ppt/slides/slide2.xml": '<p:sld show="0"><p:cSld><p:spTree/></p:cSld></p:sld>',
      "ppt/media/img1.png": TINY_PNG,
      "ppt/media/img2.emf": new Uint8Array([1, 2, 3, 4]),
      "ppt/charts/chart1.xml": "<c:chartSpace/>",
      "ppt/diagrams/data1.xml":
        '<dgm:dataModel><dgm:extLst><a:ext><dsp:dataModelExt relId="rIdDsp"/></a:ext></dgm:extLst></dgm:dataModel>',
      "ppt/diagrams/drawing1.xml": `
        <dsp:drawing>
          <dsp:spTree>
            <dsp:sp>
              <dsp:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1270000" cy="635000"/></a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></dsp:spPr>
              <dsp:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>SmartNode</a:t></a:r></a:p></dsp:txBody>
            </dsp:sp>
          </dsp:spTree>
        </dsp:drawing>`,
    });

    const progress: Array<[number, number]> = [];
    const res = await convertWith(deck, deps, {}, (done, total) => progress.push([done, total]));

    expect(res.slides).toBe(1);
    expect(progress).toEqual([[1, 1]]);
    expect(recorded.pages.length).toBe(1);
    expect(recorded.pages[0]!.width).toBeCloseTo(960, 2);
    expect(recorded.pages[0]!.height).toBeCloseTo(540, 2);
    expect(res.warnings.some((w) => w.includes("EMF"))).toBe(true);

    const titleReq = recorded.textRequests.find((r) => r.request.box.x === 50 && r.request.box.y === 40);
    expect(titleReq).toBeDefined();
    expect(titleReq!.request.box.w).toBeCloseTo(800, 2);
    expect(titleReq!.request.styles.map((s) => s.name)).toEqual([
      "titleStyle",
      "lstStyle",
      "lstStyle",
      "lstStyle",
    ]);
    expect(titleReq!.request.bodyProperties.length).toBe(3);

    expect(recorded.textRequests.length).toBe(3);

    const ops = recorded.pages[0]!.ops;
    expect(ops.some((o) => o.op === "link" && o.url === "https://slideink.app")).toBe(true);
    expect(ops.filter((o) => o.op === "image").length).toBe(2);
    expect(ops.some((o) => o.op === "clip")).toBe(true);
    expect(ops.some((o) => o.op === "stroke")).toBe(true);
    expect(recorded.tableCalls.length).toBe(1);
    expect(recorded.chartCalls.length).toBe(1);
  });

  it("uses host.decodeImage for EMF pictures and respects showMasterSp=0", async () => {
    const { deps, recorded } = makeDeps();
    let decodedCount = 0;

    const deck = buildZip({
      "_rels/.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
        "</Relationships>",
      "ppt/presentation.xml":
        '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>',
      "ppt/_rels/presentation.xml.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
        "</Relationships>",
      "ppt/slideMasters/slideMaster1.xml":
        '<p:sldMaster><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="M"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1270000" cy="1270000"/></a:xfrm><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></p:spPr></p:sp></p:spTree></p:cSld></p:sldMaster>',
      "ppt/slideLayouts/slideLayout1.xml": "<p:sldLayout><p:cSld><p:spTree/></p:cSld></p:sldLayout>",
      "ppt/slideLayouts/_rels/slideLayout1.xml.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>',
      "ppt/slides/slide1.xml":
        '<p:sld showMasterSp="0"><p:cSld><p:spTree><p:pic><p:nvPicPr><p:cNvPr id="3" name="E"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rIdE"/></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1270000" cy="1270000"/></a:xfrm></p:spPr></p:pic></p:spTree></p:cSld></p:sld>',
      "ppt/slides/_rels/slide1.xml.rels":
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdL" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
        '<Relationship Id="rIdE" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/pic.emf"/>' +
        "</Relationships>",
      "ppt/media/pic.emf": new Uint8Array([9, 8, 7]),
    });

    const res = await convertWith(deck, deps, {
      decodeImage: async (_bytes, mime) => {
        if (mime === "image/x-emf") {
          decodedCount++;
          return { rgba: new Uint8ClampedArray(16), width: 2, height: 2 };
        }
        return null;
      },
    });
    expect(decodedCount).toBe(1);
    expect(res.warnings).toEqual([]);
    const fills = recorded.pages[0]!.ops.filter((o) => o.op === "fill");
    expect(fills.length).toBe(1);
    expect(recorded.pages[0]!.ops.filter((o) => o.op === "image").length).toBe(1);
  });
});
