# Slide Ink

Write on slides in Obsidian with Apple Pencil, or with a mouse on a computer.

![A slide with handwriting, a highlighted line and a sketched circle](docs/pictures/deck.png)

- **Write**: pens, a textured pencil, a highlighter and an eraser.
  Hold still at the end of a line or circle to straighten it.
- **Arrange**: pick up handwriting and move, group, recolour or duplicate it.
  Add text boxes, pictures and layers.
- **Present**: show the deck full screen with a laser pointer and live ink.
  A Mac with a second display gets a presenter window with the next slide, a timer and speaker notes.
- **Start or extend a deck**: make a blank, lined or grid deck, or add blank slides to an existing one.
- **Export**: save a PDF or a PowerPoint file with your ink as vector shapes.

![The presenter window with the current slide, the next slide, a timer and notes](docs/pictures/presenter.png)

## Which files work

| File | How it opens |
|---|---|
| PowerPoint (`.pptx`) | Open it directly on Mac, iPad or iPhone; Slide Ink converts it to a PDF copy on your device |
| PDF | Choose **Open in Slide Ink** from the file menu, or run **Open PDF** from the command palette |
| Google Slides | Run **Import Google Slides deck** and paste a link shared with "Anyone with the link" |
| Keynote, older PowerPoint and OpenDocument (`.key`, `.ppt`, `.odp`) | Export the deck as a PDF or save it as `.pptx`, then open that |

Slide Ink converts `.pptx` files on your device without outside programs or network requests.
It never changes your PowerPoint, Keynote or Google Slides originals, and works on a PDF copy.

## Install

Slide Ink needs Obsidian 1.13 or later.

In Obsidian, open **Settings -> Community plugins -> Browse**, search for **Slide Ink**, then choose **Install** and **Enable**.

To install by hand, download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/SatoshiSeth/slide-ink/releases/latest) into `<vault>/.obsidian/plugins/slide-ink/`, then enable Slide Ink under **Community plugins**.

## Where your ink is saved

- Ink, text, pictures and layers are saved in your vault under `Slide Ink/`, one folder per deck.
- Ink is also added to the PDF as standard annotations, so other PDF viewers show it.
  **Remove ink from this PDF** takes it out again and keeps your notes in Slide Ink.
  You can turn this off under **Settings -> Slide Ink**.
- Encrypted, signed, damaged and read-only PDFs are never written to.

Keep a backup of decks that matter to you, as with any plugin that edits files.

## Privacy and network use

- **Network**: Slide Ink connects to one service, Google Slides, and only when you run **Import Google Slides deck**.
  It downloads that deck as a PDF from `docs.google.com`, and Google may redirect the download to its own file servers.
  Opening and converting `.pptx` files uses no network requests and no outside programs.
- **No telemetry**: Slide Ink never sends usage data, errors or files anywhere.
- **Activity log**: Slide Ink keeps up to 300 recent events on your device to help you report a problem.
  The log has no file names, slide text, links or ink.
  You can read it, clear it or turn it off under **Settings -> Slide Ink**.
- **Reports**: a report leaves your device only if you share it.
  You see the exact text first, and can save it, copy it or open it as a GitHub issue in your browser.
- **Files in your vault**: outside its own `Slide Ink/` folder, Slide Ink lists the files in your vault only to show the deck and picture pickers.
- **Files outside your vault**: Slide Ink does not read or write any, except pictures you choose, drop or paste.
- **Clipboard**: Slide Ink uses the clipboard only when you paste a picture, press a copy button, or open a report on GitHub that is too long to fit in the link.
- **Accounts and payments**: none.
  Slide Ink is free, with no ads.

The [guide](docs/GUIDE.md#what-a-report-contains) lists everything the log records.

## Known limits

- Slide Ink is made for iPad, iPhone and Mac.
  It has not been tested on Android, Windows or Linux.
- Handwriting is not converted to text.
- PowerPoint slides are redrawn with included lookalike fonts, so some lines can break in other places than in PowerPoint.
  3D charts are drawn flat, and trend lines, error bars, surface charts, animations and links between slides are left out.
  Greek, Cyrillic, Chinese, Japanese and Korean text, and some accented letters, are stored as pictures, so they cannot be searched or selected.
- PDFs over 50 MB ask before the first time ink is written into them.
- Undo history is kept until Obsidian closes.

## Help

- [Guide](docs/GUIDE.md): every feature, command and shortcut.
- [Report a problem or suggest an idea](https://github.com/SatoshiSeth/slide-ink/issues), or use **Report a problem or send feedback** in Slide Ink.
- [Contributing](CONTRIBUTING.md): how to build and test.

## License

MIT.
See [LICENSE](LICENSE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

Slide Ink is an independent project, not affiliated with Obsidian, Apple, Google or Microsoft.
