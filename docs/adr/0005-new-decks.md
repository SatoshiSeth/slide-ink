# 0005 New decks carry their own id

## Status

Accepted on 2026-12-25.
ADR 0012 replaces the rules that pages are only added at the end and that imported decks never grow.

## Context

People want to start a blank deck on an iPad or iPhone and add pages while writing.
ADR 0002 names a deck by the hash of its PDF bytes, so adding a page would give the deck a new id and detach its ink.

## Decision

- A new deck is still a PDF, so ADR 0001 holds and every other app can open it.
- Slide Ink writes a random deck id and the page style (blank, lined or grid) into the last line of the file, a PDF comment after `%%EOF` that starts with `%SlideInk`. It can be read without parsing the PDF.
- `computeDeckId` returns that id when it finds one, and the hash of the bytes otherwise.
- Pages are only added at the end, so slide numbers and ink files never shift.
- Only decks made by Slide Ink can grow.
  Imported decks never have pages added, though ADR 0009 appends removable ink annotations after the original bytes.
- If a second file with the same id exists, the user is asked whether the copy should have its own ink. If yes, the copy gets a new id and a copy of the ink.
- Exported copies never keep the id, because their ink is already drawn into the pages.
- Ink for a page that is missing from the PDF is kept, and it shows again when the page exists.

## Consequences

- Two devices that add pages while offline can produce an iCloud conflict copy of the PDF, but the ink still merges.
- If another app rewrites the PDF and drops the id, the path match from ADR 0002 offers to carry the ink over.

## Addition: Obsidian's own plus button

- "Deck" is in the menu of Obsidian's **+** button on iPhone, and "New deck" is on its New tab page, which **+** opens on iPad and Mac.
- Obsidian has no plugin hook for either. The menu is extended by wrapping `mobileNavbar.createNewMenu`, and the button is added to the action list of empty views.
- Both are checked before use. If a later Obsidian version changes them, only these entries disappear, and the ribbon, folder menu and command keep working.
- Unloading the plugin puts the original function back and removes the button.
- The Android plus button builds its list another way and is not covered.
