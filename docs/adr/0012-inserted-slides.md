# 0012 Slides can be inserted anywhere, in any deck

## Status

Accepted on 2026-12-25.
It replaces two rules of ADR 0005: that pages are only added at the end, and that imported decks never grow.

## Context

People want to insert a slide before or after the one they are on, and to do so in imported PDFs, converted PowerPoint files and Google Slides imports.
Ink files are named by slide position, and an imported deck is named by the hash of its bytes, so changing the pages of the file itself would detach or shift ink.
Versions 0.1.3 and 0.1.4 may still run on another device that syncs the same vault.

## Decision

### Page keys

- Every slide has a page key, a whole number that never changes. `slide-0001.json` is named by key, not by position.
- The pages of the original PDF have the keys 1, 2, 3 and so on, so every existing ink file already has the right name and nothing is migrated.
- An inserted slide gets a random key of at least 1,000,000,000, so two offline devices never pick the same one.
- Position is only used to show a slide number, to pick a PDF page and to order exports. Everything that is stored, undone, saved or merged uses the key.

### The page list

- `Slide Ink/<deck id>/pages.json` lists the inserted slides. Each entry holds the key, the key it follows (0 is the start of the deck), the page style, the size, and times used for merging.
- Merging two lists is a union by key. Slides inserted after the same slide are ordered newest first, so an insert always lands right next to the slide it was made on, and every device computes the same order.
- An entry is never erased. Undoing an insert marks it as removed. A removed slide that has ink from another device is shown again, so ink is never hidden.
- Entries whose neighbour is unknown go to the end of the deck. They are never dropped.
- Conflict copies of the list, such as `pages 2.json`, are merged on open, on an outside change and before each save, as for ink.
- One entry that cannot be read never hides the others. It is kept and written back. A page style from a later version is shown as a blank slide. A file that cannot be read at all is copied aside before anything is written.
- Ink whose key is in no list is kept and never overwritten. It shows once its entry arrives. If the entry is still missing after the lists and the PDF were read, the user is told and can add the slide back at the end. The real entry still wins if it arrives later.
- Unknown fields are kept, which leaves room for deleting, reordering and duplicating slides later.

### The PDF

- The original bytes are never changed. Inserted slides go into the removable part after them that ADR 0009 introduced: first the slides, then the ink.
- The deck id and the helper's check of the converted file therefore stay the same.
- Each inserted page dictionary carries a `SlideInkPage` entry with its list entry. A device that receives the PDF before `pages.json`, or only the PDF, still knows the slides. The page list in use is the merge of both.
- A physical page without that entry is an original page, numbered in order among the original pages.
- Slide Ink builds the pages it displays from the original bytes and the page list, so the display does not depend on when the PDF is written.
- The record on the last line gains a `pages` hash next to `ink`. The PDF is written again when either differs.
- The setting that turns ink in the PDF off, and "Remove ink from this PDF", affect only ink. Inserted slides stay in the PDF.
- Encrypted, signed, damaged and read-only PDFs refuse the insert with a message and stay unchanged.

### Older versions

- 0.1.3 and 0.1.4 cut the file at the recorded original length. They show the deck without the inserted slides, with all ink on the right slides.
- If they write the PDF they drop the inserted pages from it. The next newer device puts them back from `pages.json`.

### The current slide

- "Before" and "after" refer to the slide in the slide indicator, and the menu names its number.
- That is the slide last tapped, drawn on or added, while at least half of it shows. Otherwise it is the slide nearest to a line that moves from the top of the view at the start of the deck to the bottom at the end.
- The middle of the view alone is not enough: on a phone, where several slides fit, the first and last slide could never be the current one.

### New decks

- "Add page" at the end inserts after the last slide in the same way, so two offline devices no longer share one new page.
- Pages that older versions add to the original part keep working, because they are the next original pages.

### Changed sources

- When a source is converted again, the deck gets a new id, as before. The question about keeping ink also covers the inserted slides and names how many there are.
- Inserted slides keep the slide number they followed. If the new version has fewer slides, they go to the end.
- If another app rewrites the PDF and keeps the inserted pages but not their entries, the ink is carried over by position, so it stays on the slide it was drawn on. This needs two signs: the new page count equals the old total, and every page where an inserted slide was is still an empty page of the same size. The count alone is not enough, because a changed source can have one more slide by chance.
- If another app moved an inserted page, its place in the file wins.

### Exports

- Exported PDFs contain the inserted slides in order, without ids.
- PowerPoint export that reuses the original `.pptx` matches original pages to visible slides by key and adds a new slide for each inserted one.

## Consequences

- An inserted slide has the shown size of its neighbour, including rotation and cropping.
- Page labels stored inside a PDF are not renumbered.
- Rejected: placing new pages at the end of the file and sorting them only in Slide Ink. It is simpler, but every other PDF app would show them in the wrong place.
- Rejected: a new deck id for every insert. Older versions would offer to copy ink by position, onto the wrong slides.
