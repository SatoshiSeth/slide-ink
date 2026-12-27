# 0015 PowerPoint conversion is built in

## Status

Accepted on 2026-12-26.
It replaces the helper plugin and the last two sentences of ADR 0001.

## Context

The helper needs a Mac, a second plugin and LibreOffice, which is 808 MB.
ADR 0001 rejected JavaScript renderers because missing fonts move text between devices.
That only matters when every device renders the source again.
A source that is converted once to a PDF looks the same everywhere.
`@silurus/ooxml`, an MIT library that draws slides on a canvas, showed that good results are possible, but it adds about 1.3 MB of compressed code and gives pictures instead of text.

## Decision

- Slide Ink converts `.pptx` files itself, on every device, without other programs or network requests.
- The converter reads the slide XML and writes PDF drawing commands directly. There is no canvas in between, so text and shapes stay sharp.
- It is plain TypeScript in `src/convert/` that also runs in Node. Only the optional `ConvertHost` uses browser features.
- The same source always gives the same bytes: no dates, no random ids, no device fonts for the characters of Western European languages.
  The exceptions are listed under Consequences.
- The deck id of a converted PDF comes from the PowerPoint file, whose hash is on line 2 of the PDF, not from the bytes of the PDF.
  Two devices that convert the same source get the same deck id even when their PDFs differ, so their ink meets.
  Converting the same source again with a newer Slide Ink also keeps the ink.
- Five font families with the widths of Calibri, Cambria, Arial, Times New Roman and Courier New are included, cut down to common characters and renamed as their license asks.
- They are stored compressed in the form PDF uses, so they are copied into the PDF without work.
  The characters that encode them do not include `<`, because the font data could then contain `?<!`, which Obsidian's plugin review reads as a regex lookbehind that iOS does not support.
- Arial and Courier New italics have the same widths as the upright fonts, so they are slanted instead of stored.
- Characters that no included font has are drawn by the device and stored as pictures.
  These are Greek, Cyrillic, Japanese and emoji, and most accented letters of languages such as Polish, Czech and Turkish.
  Such text cannot be selected or searched.
- The picture data of JPEG files is copied as it is, without metadata such as location, camera and color profile.
- PNG files without transparency are copied without decoding, unless they are interlaced.
- Conversion of `.key`, `.ppt` and `.odp` ends. People export a PDF from Keynote or PowerPoint, or save as `.pptx`.
- LibreOffice and `@silurus/ooxml` are only used as references in tests.

## Consequences

- Rare chart types, unreadable pictures, SmartArt without a stored drawing and damaged objects are left out, and the user is told so.
- Effects such as 3D and glow are simplified or left out without a message.
- Text drawn by the device can differ between devices.
  So can pictures that the device has to decode, such as WebP, TIFF and recolored JPEG files.
- Links to other slides are left out. Links to websites are kept.
