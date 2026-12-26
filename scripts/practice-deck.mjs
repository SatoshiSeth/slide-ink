import { writeFile } from "node:fs/promises";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

const W = 960;
const H = 540;
const ink = rgb(0.09, 0.11, 0.15);
const soft = rgb(0.42, 0.45, 0.5);
const line = rgb(0.82, 0.85, 0.89);
const blue = rgb(0.11, 0.31, 0.85);

const doc = await PDFDocument.create();
const bold = await doc.embedFont(StandardFonts.HelveticaBold);
const body = await doc.embedFont(StandardFonts.Helvetica);

function slide(title, hint, dark = false) {
  const page = doc.addPage([W, H]);
  if (dark) page.drawRectangle({ x: 0, y: 0, width: W, height: H, color: rgb(0.07, 0.09, 0.13) });
  page.drawText(title, { x: 56, y: 468, size: 32, font: bold, color: dark ? rgb(1, 1, 1) : ink });
  page.drawText(hint, { x: 56, y: 438, size: 16, font: body, color: dark ? rgb(0.7, 0.74, 0.8) : soft });
  return page;
}

const write = slide("Write a few sentences", "Use your normal size and speed. Small writing is the hardest test.");
for (let y = 380; y >= 60; y -= 40) {
  write.drawLine({ start: { x: 56, y }, end: { x: 904, y }, thickness: 1, color: line });
}

const mark = slide("Mark up this text", "Underline, circle and highlight. Highlights should never wash out your ink.");
[
  "Photosynthesis turns light energy into chemical energy.",
  "Light reactions happen in the thylakoid membranes.",
  "The Calvin cycle uses ATP and NADPH to fix carbon dioxide.",
  "Warmer leaves work faster until the enzymes lose their shape.",
].forEach((text, i) => {
  const y = 350 - i * 74;
  mark.drawCircle({ x: 66, y: y + 8, size: 4, color: blue });
  mark.drawText(text, { x: 86, y, size: 24, font: body, color: ink });
});

const draw = slide("Label the graph", "Draw curves, arrows and labels. Zoom in with two fingers for small details.");
draw.drawLine({ start: { x: 140, y: 80 }, end: { x: 140, y: 390 }, thickness: 2, color: ink });
draw.drawLine({ start: { x: 140, y: 80 }, end: { x: 820, y: 80 }, thickness: 2, color: ink });
for (let i = 1; i <= 6; i++) {
  draw.drawLine({ start: { x: 140, y: 80 + i * 48 }, end: { x: 820, y: 80 + i * 48 }, thickness: 0.75, color: line });
}
draw.drawText("Light", { x: 456, y: 48, size: 18, font: body, color: soft });
draw.drawText("Rate", { x: 80, y: 230, size: 18, font: body, color: soft });

slide("Rest your palm and write", "Your palm should not scroll the slide or leave marks.");
slide("Dark slide", "Try the white pen and the highlighter here.", true);
slide("Blank space", "Write as fast as you can, then check that no strokes are missing.");

await writeFile(process.argv[2], await doc.save());
