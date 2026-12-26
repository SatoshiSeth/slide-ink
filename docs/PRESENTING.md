# Presenting from Obsidian

Slide Ink lets you present any open PDF or converted presentation straight from Obsidian.
Start presenting from the Present button in the deck header or the **Present deck** command.
Presenting starts on the slide currently shown in the deck view and returns to the slide last shown when you exit.

## Single-screen presentation

On iPad, iPhone, and single-display Macs, presenting fills the entire viewport on black and covers Obsidian UI, safe areas, and the mobile toolbar.
The slide is centred and fitted to the available screen.
Pictures and text boxes are drawn by the same ink surface as strokes, and layers marked hidden are left out.
The current slide and its immediate neighbours (`n - 1` and `n + 1`) are kept ready in a bounded cache of at most three full-size canvases so stepping forward and back is instant while keeping canvas memory low.
Swipe left or right, or tap the left and right edges, to change slides.
Tap the centre or move the mouse to show the floating control bar, which hides after three seconds of inactivity.
When supported by the browser or WebView, the Screen Wake Lock API keeps the display awake while presenting.
On macOS desktop, single-screen presenting uses real full screen when triggered by a user gesture.

## Live ink and laser pointer

Presenting reuses `createInkSurface` and the standard Slide Ink save coordinator, undo stack, and deck tool settings (three pen presets, pencil, highlighter, eraser, colours, width, and opacity).
Ink written during a talk is saved to the deck's slide ink files and appears in the deck view after leaving.
Apple Pencil draws immediately on contact regardless of the selected bar tool, unless Laser is turned on.
Fingers never draw, and a drawing stroke never changes the slide.
The laser pointer renders a red dot with a short fading trail on a separate canvas overlay with cached bounds so pointer moves perform zero layout work.
Laser trails are never saved to ink storage.
Holding a finger or Apple Pencil still on ink does not pick it up while presenting, because an ink surface without a selection listener never starts a pick-up.
The same applies to pictures and text boxes, which also never show resize or rotate handles during a talk.
Writing ink into the PDF waits until presenting ends, so a large write never interrupts a talk.
If the deck view was closed during the talk, the plugin writes the ink into the PDF itself after the presentation closes.

## Mac presenter and audience windows

On a Mac with a second display, presenting opens a presenter console in the main window and a clean audience window in an Obsidian popout window.
On a single-display Mac, single-screen mode is the default, and the presenter plus audience layout is available as a choice from the control bar.
The presenter console owns all presentation state and pushes a one-way snapshot containing only the slide number, strokes, objects, layers, laser trail, and black screen flag to the audience window.
The audience window renders saved ink, pictures and text boxes through the real `createInkSurface` GPU renderer and mirrors active live strokes at most once per animation frame directly from the presenter ink canvas, with zero mirror work in single-screen mode.
The presenter console's next-slide preview uses the same objects and visible layers.
The audience window never renders speaker notes, timers, clocks, Obsidian notices, or Obsidian UI.
If the audience window cannot be moved and made full screen on the second display automatically, the presenter console shows a one-line hint explaining how to move it.
Disconnecting the second display switches cleanly to single-screen mode on the current slide.
Closing either window or quitting Obsidian flushes pending ink saves, releases the Wake Lock, and closes the session cleanly.
External PDF reloads on the underlying deck view are postponed until presenting ends, and closing the deck view or deleting the file keeps loaded slides showing while preserving all ink written during the talk.

## Slide overview and speaker notes

The slide overview opens a responsive grid of thumbnails on every device.
Thumbnails render lazily via `IntersectionObserver` with dry ink and object previews so a 60-slide deck opens quickly, hidden layers are left out, and all thumbnail canvases are freed when the overview closes.
Speaker notes read from the `SpeakerNotes` source interface and display "No notes for this deck" when empty.
When a deck was converted from a `.pptx` that is still in the vault, the presenter window loads speaker notes from that `.pptx` in the background without delaying the talk.
Single-screen presenting shows no notes, so it never reads the `.pptx`.
Hidden slides are skipped using the same slide-to-page mapping as PowerPoint export, and if the `.pptx` changed after conversion or its visible slide count does not match the PDF page count, no notes are shown.
Only the notes body placeholder is read, keeping paragraphs and line breaks as plain text while leaving out slide numbers, dates, headers, and footers.
`.ppt`, `.odp`, `.key`, and plain PDFs keep the empty notes message, and the `.pptx` file is never modified.
The speaker notes panel scrolls for long notes and includes A- and A+ buttons to adjust text size, which is remembered between talks.

## Activity log privacy

Presenting records only a single summary event (`present_session`) with mode, slide count, viewed slide count, and duration in seconds.
Deck names, file paths, and speaker notes are never logged.
