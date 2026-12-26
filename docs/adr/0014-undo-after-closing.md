# 0014 Undo history outlives a closed deck

## Status

Accepted on 2026-12-26.

## Context

Opening another file cleared the undo history, so a mistake seen after coming back could not be undone.
Restoring an erased item gives it a new id, as in ADR 0002, but older steps still named the old id.
Drawing, erasing and undoing twice therefore left the stroke on the slide, and redo added a second copy.

## Decision

- When a deck closes, its undo and redo steps stay in memory under the deck id. Opening the deck again takes them back.
- The last 12 decks are kept, with up to 200 steps each.
- A view takes the steps out when it opens the deck, so two views of one deck never share a history.
- When an item is restored under a new id, every other step that names the old id is changed to the new one.

## Consequences

- Steps name items by id and slides by permanent page key, so they stay correct when another device changed the deck in between. A step for an item that is gone does nothing.
- Closing Obsidian or turning the plugin off clears the history. Steps are not written to disk, because they would have to be synced and merged with the ink files.
