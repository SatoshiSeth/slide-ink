# One mergeable JSON file per slide

Ink lives in `Slide Ink/<deck id>/slide-0001.json`, next to a `deck.json` that records the deck path.
The deck id is the first 16 hex characters of the SHA-256 of the PDF bytes, so a rename or move keeps the ink and two offline devices agree on the id.
If a deck's bytes change, `deck.json` still matches by path, and the user is asked whether to carry the ink over.

iCloud and Obsidian Sync keep only the last write of a JSON file.
Each stroke therefore has a random id, and deleted ids are kept in a list.
Merging two versions is the union of the strokes minus the union of the deleted ids.
The plugin merges when a file changes on disk, before every save, and when it finds an iCloud conflict copy such as `slide-0001 2.json`.
Undoing a deletion creates a new id.

Writing ink into the PDF on every stroke was rejected because each save would upload the whole file again.
ADR 0009 later added removable PDF annotations written on close, background or idle while keeping these JSON files as the source of truth.
