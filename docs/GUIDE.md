# Slide Ink guide

The full list of what Slide Ink does, its commands and its shortcuts.
Start with the [README](../README.md) for installing and privacy.

## Features

- Create new blank, lined or grid PDF decks (960 x 540 pt) from the command palette, the ribbon icon, a folder's file menu, Obsidian's **New tab** page or the **+** menu on iPhone.
- Add blank slides anywhere in a deck, including imported PDF, PowerPoint, Keynote and Google Slides decks: before or after the current slide from the toolbar, the **+** menu on narrow panes, the **...** menu or the command palette, or at the end with the **Add slide** button.
  A new slide has the size of the slide next to it, and the original PowerPoint, Keynote or Google Slides file is never changed.
  Encrypted, signed, damaged and read-only PDFs are left as they are.
- Open any PDF in Slide Ink from the command palette or the file menu while keeping Obsidian's core PDF viewer as the default.
- Open `.pptx` files directly on Mac, iPad and iPhone.
  Slide Ink converts `Deck.pptx` to `Deck.pptx.pdf` on your device without outside programs or network requests, and re-converts automatically when the source changes while letting you carry over your notes.
  Renaming or moving a `.pptx` file moves its Slide Ink PDF copy along with it.
  Existing `.ppt`, `.odp` and `.key` files still open if a converted PDF is already beside them, or ask you to save as `.pptx` or export a PDF.
- Import public Google Slides decks from a pasted link directly into your vault as a PDF.
- Compact single-row toolbar with three customizable pen presets, graphite pencil, highlighter, eraser, select tool, undo, redo and slide indicator.
- Select, move and group ink: hold a finger or Apple Pencil still on ink to pick up a word or group and drag it, or use the Select tool (`S`) to draw a loop, tap to select, shift-click to add or remove, and group, ungroup, duplicate, recolour or delete from the floating action bar.
- Add pictures with the toolbar, a file drop or the clipboard.
  Pictures are copied into the deck, so editing or deleting the original does not change the slide.
- Add text boxes with the Text tool (`T`), then type in place and set the font, size, colour, bold, italic, underline, alignment, bullets and background.
  Drag while placing a box to set its width, and double-tap or press Enter on a selected box to edit it again.
- Select, move, resize, rotate, group, duplicate, reorder and delete pictures and text boxes with the same Select tool and action bar as ink.
- Organise a deck into layers: add, rename, reorder, hide, lock and delete layers, and move a selection to another layer.
  Hidden layers stay out of presenting, slide thumbnails and exports, and locked layers reject drawing, selection and moves.
- Ink in the PDF and separate JSON storage: ink is stored per slide as mergeable JSON files under `Slide Ink/<deck id>/slide-0001.json` next to `deck.json`, and is also appended to the PDF as removable standard annotations so Obsidian's PDF viewer, Quick Look, Preview and other viewers show it.
  Pictures live in `Slide Ink/<deck id>/images/` named by their hash, and layers live in `Slide Ink/<deck id>/layers.json`.
  The original PDF bytes stay untouched as the prefix, and running **Remove ink from this PDF** takes the ink out again while keeping your notes in Slide Ink.
  Without added slides, that gives back the exact original file. Added slides stay in the PDF.
  Added slides are listed in `Slide Ink/<deck id>/pages.json`.
  Encrypted, signed, damaged and read-only PDFs are left unchanged, and PDFs over 50 MB ask before the first write.
  Every write is backed up in IndexedDB and verified on readback so an interrupted write recovers automatically on startup or reopen.
- Safe sync and conflict handling: merges on external changes, before every save and when iCloud conflict copies appear, and reloads open Slide Ink decks when a synced device adds pages. Unparseable ink files are copied aside before any write.
- Duplicate deck detection: if a copy of a Slide Ink deck is opened while the original still exists, Slide Ink asks whether the copy should keep separate ink, while plain renames and moves keep ink automatically.
- Vector PDF export to `<deck> (ink).pdf` with support for rotated pages and crop box offsets. Exported copies do not carry the Slide Ink deck id, so they never show ink twice.
- PowerPoint export to `<deck> (ink).pptx` with vector ink shapes named "Slide Ink 1", "Slide Ink 2", and so on.
- Presenter mode from Obsidian: full-screen single-display presentation with auto-hiding controls, neighbour slide prefetching, live ink, laser pointer, black screen, lazy slide overview, Wake Lock, and a Keynote-inspired presenter plus clean audience window on Mac with a second display.
  Presenting and the slide overview show pictures and text boxes from visible layers and leave hidden layers out.
- Built-in "Run Pencil test" view for measuring input and frame timing.

## Exporting to PowerPoint and Google Slides

Use the export button in the deck header or the **Export deck with ink to PowerPoint** command to save `<deck> (ink).pptx` beside your deck.
If the deck was converted from a `.pptx` file that is still in your vault and has not changed since conversion, Slide Ink adds your ink to a copy of that file so existing text and shapes remain editable.
Otherwise, Slide Ink exports each page as a full-slide picture with your vector ink above it.

Pictures are embedded as pictures and text boxes stay editable text in PowerPoint exports, and hidden layers are left out of both PDF and PowerPoint exports.
To open an exported `.pptx` file in Google Slides, upload the file to Google Drive and then open it with Google Slides.
Export runs entirely on your device and Slide Ink never uploads files to Google Drive or anywhere else.

## What a report contains

- **What is logged**: Slide Ink keeps a local activity log of up to 300 recent plugin events, including session starts, suspected foreground crashes, deck opens (source kind, slide count, size bucket, load time), PowerPoint conversions (duration, slide count, size in KB, warning count, error code), deck creation (page style), added slides (start, middle or end, and kind of deck), duplicate fork counts, per-minute save summaries, save failure and recovery notices, PDF ink write, skip and recovery summaries (counts, size buckets and duration buckets only), external sync merges that changed ink, conflict copies, quarantined corrupt ink files, disk reloads, ink carry-over, per-minute Pencil recovery counts, zoom and canvas pixel counts, slow frames, export and import results, and errors from this plugin (error name, errno-style code, cleaned Slide Ink stack frames, and sanitized messages for JavaScript engine errors only).
  The log never contains file, folder, or vault names, links, slide text, ink strokes, or note content.
- **Where it stays**: The activity log is stored only on the current device using Obsidian's local storage (`app.saveLocalStorage`), so it does not sync across devices. You can view, clear, or turn off the activity log at any time in **Settings -> Slide Ink** (turning it off also clears it).
- **What a report contains**: Open **Report a problem or send feedback** from the deck view header, the Slide Ink settings tab, or the command palette. Choose **Problem** or **Idea**, write a note, and expand the preview to inspect the exact Markdown text before saving or copying it. Saving writes `Slide Ink/reports/report-<date and time>.md` in your vault, where it may sync to other devices. When details are included (on by default for problems, off by default for ideas), the report attaches plugin and Obsidian versions, platform and OS version, screen size and pixel ratio, pointer event feature support, non-private tool settings, and the local activity log. You can toggle details off before saving or copying.
- **Open on GitHub**: This button opens a prefilled issue in your browser.
  Nothing is submitted until you press Submit on GitHub, and GitHub issues are public.

## Commands

- **New deck**: create a blank, lined or grid PDF deck in Obsidian's default new-file folder and open it in Slide Ink.
- **Add slide before current slide** and **Add slide after current slide**: insert a blank slide next to the one shown in the slide indicator.
- **Add slide at the end**: add a blank slide after the last one.
- **Open PDF**: open the active PDF (or choose one from your vault) in Slide Ink.
- **Convert PowerPoint again**: convert the active `.pptx` (or the `.pptx` behind a `.pptx.pdf`) to PDF again, asking first when the existing PDF has ink or was not created by Slide Ink.
- **Import Google Slides deck**: paste a Google Slides link shared with "Anyone with the link" to download and open it as a PDF.
- **Export deck with ink to PDF**: write a new `<deck> (ink).pdf` copy with vector strokes embedded.
- **Export deck with ink to PowerPoint**: write a new `<deck> (ink).pptx` copy with vector ink shapes on each slide.
- **Remove ink from this PDF**: take the ink out of the PDF while keeping your notes in Slide Ink and any added slides, and stop writing ink back to that PDF until you turn it on again.
- **Show ink in this PDF**: re-enable writing Slide Ink annotations into a PDF where ink was previously removed.
- **Present deck**: start presenting the active deck from the current slide.
- **Run Pencil test**: open the Pencil input diagnostics view.
- **Report a problem or send feedback**: open the report window to preview, save to the vault, or copy a problem report or feedback.

## Keyboard Shortcuts (macOS / Desktop)

Scoped to the active Slide Ink view:

- `1`, `2`, `3`: select pen presets 1 to 3
- `P`: select pencil
- `H`: select highlighter
- `E`: select eraser
- `S`: select tool
- `T`: text box tool
- `L`: open or close the layers panel
- `Enter`: edit the selected text box
- `Cmd/Ctrl + Z`: undo
- `Cmd/Ctrl + Shift + Z` or `Cmd/Ctrl + Y`: redo
- `Cmd/Ctrl + =` / `Cmd/Ctrl + -` / `Cmd/Ctrl + 0`: zoom in, zoom out, reset zoom
- `Up` / `Down` or `PageUp` / `PageDown`: previous or next slide (or nudge a selection by 1 pt; `Shift + Arrow` nudges by 10 pt)
- `Delete` / `Backspace`, `Escape`, `Cmd/Ctrl + D`, `Cmd/Ctrl + G`, `Cmd/Ctrl + Shift + G`: delete, clear, duplicate, group or ungroup the active selection

## Presenting Shortcuts

Active while presenting (captured so Obsidian shortcuts and notes are not triggered):

- `Right` / `Down` / `PageDown` / `Space` / `Enter`: next slide
- `Left` / `Up` / `PageUp` / `Backspace`: previous slide
- `Home` / `End`: first or last slide
- `0` to `9` then `Enter`: jump to slide number
- `B` or `.`: toggle black screen
- `L`: toggle laser pointer
- `Cmd/Ctrl + Z` / `Cmd/Ctrl + Shift + Z` or `Cmd/Ctrl + Y`: undo or redo ink
- `Escape`: close slide overview, clear number jump, or exit presenting

See [PRESENTING.md](PRESENTING.md) for architecture and device behavior.
