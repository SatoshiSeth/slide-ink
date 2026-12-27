# Slide Ink spec

## Goal

Writing on slides with Apple Pencil in Obsidian on iPad should feel good enough to take lecture notes with.
Handwriting quality decides every tradeoff.
The plugin also works on macOS with a mouse or trackpad.

## Version 1

- Open a PDF through a command or the file menu. The core PDF viewer stays the default.
- Open `.pptx` files directly on every device by converting them to a PDF copy inside the plugin.
  See ADR 0015.
- Open `.ppt`, `.odp` and `.key` files to show an existing converted PDF if present, or tell the user to save as `.pptx` or export a PDF.
- Import a Google Slides deck from a pasted link that anyone can view. Save it as a PDF in the vault.
- Pen, highlighter, eraser, undo and redo. Three pen presets with colour and width.
- Undo and redo still work after opening another file and coming back, until Obsidian closes.
- Ink autosaves. Sources such as `.pptx` files are never changed. Ink is added to the PDF as removable annotations. See ADR 0009.
- Pencil texture, opacity for every tool, and hold-to-shape for lines, circles and ellipses. See ADR 0007.
- Pick up, select, move and group ink. See ADR 0008.
- Present full screen, with a presenter window on a Mac with a second display. See ADR 0010.
- Add images and simple text boxes, and arrange everything in layers. See ADR 0011.
- Export a copy of the deck with the ink drawn into it as vectors.
- Create a new blank, lined or grid deck. See ADR 0005.
- Add blank slides anywhere in any deck, including imported ones. See ADR 0012.
- Export to PowerPoint with the ink as vector shapes. See ADR 0006.

Out of version 1: OCR, converting `.ppt`, `.odp` and `.key` files, private Google decks, editing the text and shapes that came with a slide, direct upload to Google Slides.

## Input rules

- Pencil draws. One finger scrolls with native momentum. Two fingers pinch to zoom.
- The mouse draws when a drawing tool is active.
- While the Pencil is down, and for 500 ms after, touches do nothing.
- A Pencil stroke never triggers an Obsidian sidebar swipe, text selection, Scribble, the callout menu or scrolling.
- Pencil hover never draws.

## Known WebKit limits

- [Bug 301405](https://bugs.webkit.org/show_bug.cgi?id=301405): pointer and touch events stop arriving during fast writing. The report says that a `gesturestart` listener and slow work or DOM changes in event handlers cause it. It does not reproduce in the simulator.
- [Bug 294338](https://bugs.webkit.org/show_bug.cgi?id=294338): app web views are reported to be limited to 60 frames per second.
- `pointerrawupdate` is not available. `desynchronized` canvases have no effect.
- One canvas can hold at most 16,777,216 pixels, and total canvas memory is limited.

## Ink engine rules

- Never register `gesturestart`, `gesturechange` or `gestureend` on any element.
- Event handlers only copy samples into a preallocated buffer. They do not allocate per sample where avoidable, read layout, change the DOM, write files or log.
- One `requestAnimationFrame` loop draws. It runs only while there is wet ink or a pending redraw.
- Use `getCoalescedEvents()` for real samples. Use `getPredictedEvents()` only for a temporary tail that is never stored.
- Cache the canvas position at pointer down.
- Three layers per visible slide: PDF canvas, dry ink canvas, wet ink canvas. Finishing a stroke draws it once onto the dry canvas. It does not redraw the other strokes.
- The finished stroke must look the same as the wet stroke. No visible jump on Pencil up.
- Dots and very short strokes must appear, because they are i-dots and full stops.
- A cancelled pointer keeps the ink drawn so far.
- Saving waits until 800 ms after the last stroke, but never longer than about 10 seconds during nonstop writing. It also runs when the view closes or the app goes to the background.

## Performance budget

Measured on a slide with 1,000 strokes:

| Measure | Budget |
|---|---|
| Pointer handler, 95th percentile | under 0.5 ms |
| Wet ink frame, 95th percentile | under 4 ms on the Mac |
| Finish stroke | under 4 ms |
| Lost strokes in the stress test | 0 |
| All canvases together, any zoom, 1366 by 1024 at 2x | under 48,000,000 pixels |

## Diagnostics

A command, "Run Pencil test", opens a blank test page inside Obsidian.
It shows events per second, frames per second, handler time, input-to-frame delay and suspected lost strokes.
A suspected lost stroke is a `touchstart` from the Pencil with no matching `pointerdown`, or the reverse, or a gap over 100 ms inside a moving stroke.
A Copy results button copies the numbers as text.

## Reports and activity log

- A "Report a problem or send feedback" button is in the deck view header and in settings. A command opens the same window.
- The window has two choices, problem or idea, one text box, a preview of the attached details, and a switch to leave the details out.
- The activity log follows `docs/adr/0003-local-diagnostics.md`. It can be turned off and cleared in settings.
- Logging never runs work inside a Pencil event handler and never writes to storage while the Pencil is down.
