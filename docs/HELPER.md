# How Slide Ink Helper works

Desktop-only Obsidian plugin for macOS that converts slide files in a vault into PDF decks so Slide Ink can open and annotate them on iPad and macOS.

## Supported formats

- `.pptx`, `.ppt`, `.odp`: converted with headless LibreOffice (`/Applications/LibreOffice.app/Contents/MacOS/soffice` or `~/Applications/LibreOffice.app/Contents/MacOS/soffice`) using an isolated `-env:UserInstallation` profile per conversion so it works even while LibreOffice is open.
- `.key`: converted with Keynote via `/usr/bin/osascript` passing paths as `argv` when Keynote is installed in `/Applications/Keynote.app` or `~/Applications/Keynote.app`.

Each source file `Deck.pptx` is converted to `Deck.pptx.pdf` in the same folder. Source files are never modified.

## Safety and sync rules

- **Ownership tracking**: The plugin records the SHA-256 hashes of the source and generated PDF in its plugin `data.json`.
  When Slide Ink appends removable ink annotations to a converted PDF (ADR 0009), the helper hashes only the original prefix before the appended ink, so it still recognizes its own output, moves it on rename and reconverts safely when the source changes.
  It never overwrites a `Deck.pptx.pdf` that it did not create, even during manual re-conversion.
- **Content hash stability and renames**: Slide Ink identifies ink files by the SHA-256 of the PDF bytes, and re-converting a deck changes PDF bytes. Automatic conversion skips when the source content hash matches the recorded hash (even if the modified time changed) or when the PDF is newer than the source. When a converted source is renamed or moved, the helper moves its owned PDF via the Obsidian vault API and updates its record so PDF bytes stay identical and no re-conversion runs. Parent folder renames update records in place regardless of event order.
- **Stabilization and iCloud**: Before converting, the helper waits for the source file to stop changing. If a file is an undownloaded iCloud placeholder (`.Name.ext.icloud` or dataless with zero allocated blocks), it triggers download via `brctl download` and waits for materialization.
- **Serialized, atomic, bounded execution**: Conversions run one at a time with a timeout and never through a shell. Each conversion writes into a temporary directory, validates the PDF header, trailer, and page tree (`pdf-lib`), and moves the result into place atomically via a same-directory staging file and `rename`. Failed conversions never replace a good PDF and never retry in a loop until the source content changes or the user runs a manual command.
- **Clear notices**: Missing LibreOffice or Keynote shows a single clear notice naming the program and never installs anything. Automatic conversion failures (including timeouts and iCloud download timeouts) show one notice per source and content hash with the file name and a short reason.

## Commands

- **Convert current slide file to PDF**: Converts the active slide file (or the source of an active `*.pptx.pdf` deck). If an up-to-date helper-owned PDF already exists, asks for confirmation in a modal explaining that ink on that deck will need to be carried over.
- **Convert all slide files to PDF**: Converts only slide files that are missing a PDF, have changed since last conversion, or previously failed, leaving up-to-date PDFs untouched.

## Limitations

- Keynote `.key` conversion requires macOS Keynote to be installed and has not been verified in environments without Keynote.
