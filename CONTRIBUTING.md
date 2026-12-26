# Contributing

Read [GLOSSARY.md](GLOSSARY.md), [docs/SPEC.md](docs/SPEC.md) and the decisions in [docs/adr](docs/adr) before a larger change.
Open an issue first if you want to change how something works.

## Build

You need Node 24 or newer.

```sh
npm ci
npm run check
```

`npm run check` runs the type check, Obsidian's lint rules, the unit tests and the build.
Copy the files from `dist/slide-ink` into `<vault>/.obsidian/plugins/slide-ink/` to try your change.
Use a vault made for testing.

## Rules

- Source files have no comments.
  Reasons go in `docs/adr`.
- Two devices with the same ink must write the same PDF bytes, see [ADR 0009](docs/adr/0009-ink-in-the-pdf.md).
- The network is used only for the Google Slides import, and nothing is ever sent automatically.
- Copied code must have an MIT or similarly open license.
  Run `npm run notices` after changing a dependency.

## App tests

The `scripts/e2e-*.mjs` tests drive a real copy of Obsidian on macOS with its own vault and settings folder.
Run `npm run build` first, then for example `node scripts/e2e-core.mjs`.

## Slide Ink Helper

The helper lives in `helper/` and shares code with Slide Ink.
Obsidian needs one repository per plugin, so `node scripts/helper-repository.mjs <folder>` writes the files of the helper's own repository.
Send helper changes here, not there.

## Release

1. Set the version in `manifest.json`, `package.json` and `versions.json`.
2. Push a tag with exactly that version, without a leading `v`.

The release workflow checks the version, runs the checks, builds the files, records where they were built and publishes the release.
