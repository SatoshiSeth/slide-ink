# 0009 Ink appears in the PDF itself

## Status

Accepted on 2026-12-25.
It replaces the rule that Slide Ink never changes a deck.

## Context

Testing on an iPhone Duo showed that ink seemed to vanish outside Slide Ink, because other viewers only see the untouched PDF.
The user asked for ink to appear on the slide or PDF itself.

## Decision

- When a deck with changed ink is closed, replaced in its tab, sent to the background or idle for 30 seconds, Slide Ink writes the ink into the PDF as standard annotations with their own appearance so any viewer shows them.
- A write on close waits until the Pencil has been up for half a second and no presentation is running, then runs, so closing a deck right after a stroke still updates the PDF.
- Files over 10 MB skip idle writes and write only on close or background so large files are not re-uploaded during a session.
- Files over 50 MB ask once per deck before the first write because sync must upload the whole file again.
- Writes are skipped while a stroke is active or while another feature such as presenting marks the coordinator busy.
- The original bytes are kept unchanged at the start of the file, and the ink is appended as a PDF incremental update matching the file's existing cross-reference format.
- Cutting the file at the recorded length restores the original bytes exactly.
- The last line of the file, after `%%EOF`, is a PDF comment that starts with `%SlideInk` and holds a small JSON record.
- The record holds the deck id, the original length and a deterministic hash of the ink (including layer and z order), so the id does not change, unchanged ink is never written again, and two devices with the same ink produce identical bytes.
- ADR 0005 uses the same line.
- The ink files stay the source of truth, and the annotations are a copy that can always be rebuilt.
- Slide Ink uses only the original bytes when reading, rendering, adding pages and exporting, so ink never shows twice while annotations from other apps still show.
- If another app appends data after our record, Slide Ink keeps that data as the new original and removes only its own annotations before reading or rewriting.
- Each write replaces our earlier appended part, so the file does not keep growing.
- Before writing a PDF, Slide Ink stores the complete new bytes and the hash of the exact bytes being replaced (`baseHash`) in a vault-scoped IndexedDB journal keyed by a per-vault id stored via Obsidian's vault local storage.
- If the backup cannot be stored, Slide Ink does not write the PDF.
- Right before writing, Slide Ink checks that the file's size and modified time still match what was read, re-reading at most twice before giving up quietly.
- After writing, Slide Ink reads back and verifies the file byte for byte before deleting the backup.
- On startup or deck open, recovery restores a valid file only when it still matches `baseHash`, and restores a damaged file only when it is empty or matches the prefix of the pending bytes.
- Unrecognized damaged files are left untouched with the backup kept and one notice to the user.
- Only the device where ink changed locally writes the PDF.
- Without a local change in the session, a device writes only if the newest ink file is newer than the PDF and more than 5 minutes old.
- A setting turns PDF ink writing off, and a command removes the ink from the PDF while keeping the ink in Slide Ink.
- Encrypted, signed, damaged or read-only PDFs are left alone, and the user is told once per deck and pointed to Export.
- Converted decks are written too, and both the helper and PowerPoint export compare the original PDF part and recorded source baseline so reconversion and picture fallback stay accurate.

## Consequences

- iCloud uploads the whole PDF after each writing session, not after each stroke.
- Two devices that edit and close the same deck while offline can create an iCloud conflict copy of the PDF, while a read-only viewer device avoids unnecessary writes and no ink is lost.
