# 0007 Pencil texture, opacity and hold-to-shape

## Status

Accepted on 2026-12-25.

## Decision

- `pencil` is a third stroke tool with its own colour, width and opacity.
- Its grain is computed in the fragment shader from slide coordinates, so it stays still while writing and zooming and needs no image file.
- Pencil pressure changes darkness more than width, like graphite.
- Every tool has an opacity setting, stored on the stroke as `opacity`. Old strokes without it use 1, and highlighters use 0.34.
- A stroke still covers each sample once, so a see-through stroke does not darken where it crosses itself.
- Holding the Pencil still for half a second at the end of a stroke turns it into a clean line, circle or ellipse, if the stroke clearly looks like one.
- While the Pencil stays down, moving it adjusts the shape. Lifting keeps it.
- A shape is saved as an ordinary stroke with clean points, so sync, erasing, export and undo need nothing new.
- Small marks never become shapes, so pausing while writing a letter does not change it.

## Consequences

- PDF and PowerPoint export must show opacity, and must show pencil strokes acceptably even where the grain cannot be copied exactly.
