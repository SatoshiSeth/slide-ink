# 0011 Images, text boxes and layers

## Status

Accepted on 2026-12-25.

## Decision

### Objects

- Images and text boxes are objects with a position, size, rotation and opacity. They live in the `objects` list of the ink file, next to the strokes.
- Objects follow the same rules as strokes. They are immutable, have an id, and a change removes one and adds another. Deleted ids go in the shared `deleted` list.
- Picture bytes are stored once in `Slide Ink/<deck id>/images/`, named by their hash, so moving an image never uploads it again.
- Adding an image copies it, so deleting or editing the original in the vault does not change the slide.
- Formatting applies to the whole text box: font, size, colour, bold, italic, underline, alignment, bullets and an optional background.
- Fonts are sans, serif and mono. They map to Helvetica, Times and Courier, which Apple devices and PDF viewers share, so text wraps the same everywhere.
- Text is edited in place with the normal keyboard, and a finished text box is drawn by the same renderer as the ink.

### Layers and order

- A deck has one layer to start with. People can add, name, reorder, hide, lock and delete layers.
- Layers belong to the deck and are stored in `layers.json`. Each layer has its own change time, so edits to different layers on two devices both survive.
- `layer` on a stroke or object is the layer id. Without it, the item is on the layer the deck started with, wherever that layer now sits in the order. If that layer was deleted, the item is on the lowest layer.
- Everything is drawn in order of layer, then `z`, then objects, highlighters and pens, then id. `z` is 0 unless the user brings an item to the front or sends it to the back.
- A moved, recoloured, grouped or edited item gets a new id, so it carries `origin`, the id of its first version. Wherever the order uses id, it uses `origin` when present, so changing an item does not bring it to the front. A duplicate has no `origin`.
- Hidden layers are left out of presenting, exports and the ink written into the PDF.
- Locked layers cannot be drawn on, erased, selected or moved.
- Deleting a layer that has content asks first, and undo restores it.

## Consequences

- The highlighter below pen rule now holds within one layer and one `z` value.
- Decoded pictures on slides that are not on screen are freed above 16 million pixels, so a deck full of photos does not use up the memory of an iPad.
- Presenting draws on the active layer, or on the top visible unlocked layer when the active one is hidden or locked.
- Picture bytes are kept while any ink file or undo step still refers to them.
- Text that Helvetica, Times or Courier cannot show in a PDF, such as Japanese or emoji, is written there as a picture.
