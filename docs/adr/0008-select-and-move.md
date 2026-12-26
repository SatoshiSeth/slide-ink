# 0008 Selecting, moving and grouping ink

## Status

Accepted on 2026-12-25.

## Decision

- Holding still on ink for half a second, with a finger or the Pencil, picks it up so it can be dragged.
- If the ink belongs to a group, the whole group is picked up. Otherwise the plugin picks up the strokes written close together, such as a word.
- A Select tool draws a loop around ink. Tapping ink with it selects that ink, and tapping empty space clears the selection.
- A selection can be moved, grouped, ungrouped, duplicated, deleted or recoloured.
- A group is a shared `group` id on its strokes.
- Strokes stay immutable. Changing one removes it and adds a new stroke with a new id, which is how undo already works, so merging between devices is unchanged.
- Selections stay on one slide.

## Consequences

- If two devices move the same ink while offline, both moved copies remain after syncing. Losing ink would be worse.
