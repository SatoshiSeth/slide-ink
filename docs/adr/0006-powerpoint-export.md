# 0006 PowerPoint export

## Status

Accepted on 2026-12-25.

## Context

People want to share an annotated deck as PowerPoint, and Google Slides can open PowerPoint files.
Slide Ink shows PDFs, and a PDF cannot be turned back into editable slides reliably.

## Decision

- If the deck was converted from a `.pptx` that is still in the vault, export adds ink to a copy of that file, so its text and shapes stay editable.
- Otherwise each page becomes a full-slide picture with the ink above it.
- Ink is written as separate vector shapes named "Slide Ink 1", "Slide Ink 2" and so on, above everything else on the slide. They are not grouped, because macOS Quick Look shrinks freeform shapes inside any group to a speck. Tests with four kinds of group all failed, and the same shapes without a group were drawn correctly.
- Highlighters sit below pen ink and stay transparent, as on screen.
- Hidden slides are not in the converted PDF, so export skips them when it matches pages to slides.
- If the number of visible slides does not match the number of pages, or the source changed after conversion, export uses pictures and tells the user why.
- Export runs on the device and works on iPad and iPhone. It makes no network requests.
- There is no direct upload to Google Slides, because that needs a Google sign-in.

## Consequences

- The helper must not convert exported files back to PDF.
- PowerPoint cannot copy the pencil grain, so pencil strokes are exported a little lighter to match how dark they look on the slide.
- How Google Slides and PowerPoint show the ink must be checked with real files before we promise it.
- The render check must pass in both LibreOffice and Quick Look.
