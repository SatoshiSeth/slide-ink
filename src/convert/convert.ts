import type { ConvertPptx } from "./types";
import { drawChart } from "./chart";
import { createFontBook } from "./fonts";
import { createPdf } from "./pdf";
import { convertWith } from "./slide";
import { drawTable } from "./table";
import { drawText } from "./text";

export const convertPptx: ConvertPptx = (bytes, host, onSlide, sourceComment) =>
  convertWith(
    bytes,
    { createPdf: () => createPdf(sourceComment), createFontBook, drawText, drawTable, drawChart },
    host,
    onSlide,
  );
