# 0013 Finished ink is reused when the PDF is written again

## Status

Accepted on 2026-12-25.
It changes how ADR 0009 writes ink, not what it writes.

## Context

Writing ink into the PDF drew and compressed every slide again, even when one stroke had changed.
With 60 slides of 60 strokes this blocked the app for more than five seconds on a Mac, usually while the deck was closing.
ADR 0009 needs two devices with the same ink to produce the same bytes, so a faster path must not change a single byte.

## Decision

- The PDF on disk already holds the finished, compressed drawing of each slide. When a slide has not changed, those bytes are copied from it instead of being drawn again.
- After each write Slide Ink remembers a reuse table for the deck: the SHA-256 of the whole file, a format number, and for each slide its key, where its drawing starts, how long it is, and the resources it needs.
- The slide key is a hash of everything that affects the drawing: page box, rotation, scale, slide size, the visible strokes and objects in drawing order, and which images and fonts could be loaded.
- A drawing is reused only if the file hash, the format number and the slide key all match, and the bytes around it are the start and end of a PDF stream. In every other case the slide is drawn from scratch. The result has the same bytes either way.
- Tables are kept in memory for up to 12 decks, and on the device in Obsidian's local storage. The stored part is limited to 600,000 characters, newest decks first, because all plugins share a few megabytes there. A table that does not fit stays in memory only.
- Tables are never synced. Losing one only makes the next write slower.
- Writing gives the main thread back about every 12 milliseconds, except when the app is hidden, because it may be stopped soon. The ink is copied first, and the checks for a busy pencil and a changed file still run right before the file is replaced.

## Consequences

- Any change to how ink is drawn needs a higher `PDF_INK_REUSE_FORMAT`, or unchanged slides would keep their old look. A test compares a fingerprint of drawn ink and fails until both are updated.
- The first write of a deck after its file changed elsewhere is as slow as before in total, but no longer blocks the app for seconds.
- Compressing one slide is a single step that cannot be interrupted. A slide with very much ink can still block for about 60 milliseconds.
- Rejected: keeping the compressed drawings in memory. It would cost megabytes and be lost whenever the app restarts.
