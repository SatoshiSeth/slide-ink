# Slide Ink Helper

Converts PowerPoint, OpenDocument and Keynote files in your vault to PDF on a Mac, so [Slide Ink](https://github.com/SatoshiSeth/slide-ink) can open them on your Mac, iPad and iPhone.

`Talk.pptx` becomes `Talk.pptx.pdf` in the same folder.
The original file is never changed.

## What you need

- A Mac with the Obsidian desktop app.
- [LibreOffice](https://www.libreoffice.org) in your Applications folder for `.pptx`, `.ppt` and `.odp` files.
- Keynote in your Applications folder for `.key` files.
  Keynote conversion is new and has had little testing.

## Using it

New and changed slide files are converted by themselves while Obsidian is open.
You can also run these commands:

- **Convert current slide file to PDF** converts the open file again.
  It asks first if a current PDF already exists.
- **Convert all slide files to PDF** converts files that have no PDF, have changed or failed before.

## What it does outside Obsidian

- It starts LibreOffice, or controls Keynote through `osascript`, to make the PDF.
  macOS may ask you to allow Obsidian to control Keynote.
- It writes a temporary folder in the system's temporary files and removes it after each conversion.
- It looks for LibreOffice and Keynote in `/Applications` and `~/Applications`.
- It runs `brctl download` for a slide file that is still in iCloud.
- It makes no network requests of its own, sends no usage data, and needs no account or payment.

It never replaces a PDF that it did not make.
[How it works](docs/HELPER.md) has the details.

## Install

In Obsidian, open **Settings -> Community plugins -> Browse**, search for **Slide Ink Helper**, then choose **Install** and **Enable**.

To install by hand, download `main.js` and `manifest.json` from the [latest release](https://github.com/SatoshiSeth/slide-ink-helper/releases/latest) into `<vault>/.obsidian/plugins/slide-ink-helper/`.

## Help and source

Report problems at [Slide Ink's issues](https://github.com/SatoshiSeth/slide-ink/issues).
The helper is developed in the [Slide Ink repository](https://github.com/SatoshiSeth/slide-ink), and its own repository is written from there.

## License

MIT.
See `LICENSE` and `THIRD-PARTY-NOTICES.md`.

Slide Ink Helper is an independent project, not affiliated with Obsidian, Apple, Microsoft or The Document Foundation.
