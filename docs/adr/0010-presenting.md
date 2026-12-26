# 0010 Presenting from Obsidian

## Status

Accepted on 2026-12-25.

## Context

The user wants to present straight from Obsidian.
Obsidian on iPad and iPhone gives a plugin one web view, so a plugin cannot show different content on a second display there.

## Decision

- Presenting shows one slide at a time, fills the screen and starts at the current slide.
- On a Mac with a second display, the audience sees a clean slide in its own window. The presenter window shows the current slide, the next slide, a timer, the clock and speaker notes.
- On one screen, and always on iPad and iPhone, there is a single clean slide with controls that hide themselves. Screen mirroring shows the audience the same picture.
- The Pencil writes on the slide while presenting. Ink uses the normal ink surface and is saved like any other ink.
- A laser pointer leaves a short fading trail and is never saved.
- Arrow keys, space, Page Up, Page Down and presentation remotes change slides. Swiping does the same on touch screens.
- The presenter window owns the state, and the audience window only displays it.
- Obsidian settings, notes and notices never appear in the audience window.

## Consequences

- Speaker notes exist only for decks converted from a `.pptx` that is still in the vault.
- Slide animations and videos are not played, because every deck is a PDF.
