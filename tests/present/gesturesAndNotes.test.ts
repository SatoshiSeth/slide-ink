import { describe, expect, it } from "vitest";
import { classifyPresentGesture } from "../../src/present/gestures";
import {
  DEFAULT_NOTES_FONT_SIZE,
  DynamicSpeakerNotes,
  EMPTY_DECK_NOTES_MESSAGE,
  EMPTY_SLIDE_NOTES_MESSAGE,
  EmptySpeakerNotes,
  MAX_NOTES_FONT_SIZE,
  MIN_NOTES_FONT_SIZE,
  StaticSpeakerNotes,
  clampNotesFontSize,
  resolveSpeakerNotesView,
  stepNotesFontSize,
} from "../../src/present/notes";

describe("present touch gestures and speaker notes", () => {
  it.each([
    [400, 300, 280, 310, 180, "next"],
    [200, 300, 340, 305, 180, "prev"],
    [500, 200, 510, 360, 200, "none"],
    [80, 300, 82, 301, 90, "prev"],
    [920, 300, 922, 300, 90, "next"],
    [500, 300, 502, 302, 90, "toggle-chrome"],
  ] as const)(
    "classifies gesture (%i,%i)->(%i,%i) in %ims as %s",
    (startX, startY, endX, endY, durationMs, expected) => {
      expect(
        classifyPresentGesture({
          startX,
          startY,
          endX,
          endY,
          durationMs,
          containerLeft: 0,
          containerWidth: 1000,
        }),
      ).toBe(expected);
    },
  );

  it("resolves empty deck notes and per-slide notes cleanly", () => {
    const empty = new EmptySpeakerNotes();
    expect(empty.hasNotes()).toBe(false);
    expect(resolveSpeakerNotesView(empty, 1)).toEqual({
      text: null,
      emptyMessage: EMPTY_DECK_NOTES_MESSAGE,
    });

    const notes = new StaticSpeakerNotes({ 1: "  Introduce the outline  ", 3: "   " });
    expect(notes.hasNotes()).toBe(true);
    expect(resolveSpeakerNotesView(notes, 1)).toEqual({
      text: "Introduce the outline",
      emptyMessage: EMPTY_SLIDE_NOTES_MESSAGE,
    });
    expect(resolveSpeakerNotesView(notes, 2)).toEqual({
      text: null,
      emptyMessage: EMPTY_SLIDE_NOTES_MESSAGE,
    });
    expect(resolveSpeakerNotesView(notes, 3)).toEqual({
      text: null,
      emptyMessage: EMPTY_SLIDE_NOTES_MESSAGE,
    });
  });

  it("updates subscribers when DynamicSpeakerNotes loads in the background and clamps notes font size", () => {
    const dynamic = new DynamicSpeakerNotes();
    expect(dynamic.hasNotes()).toBe(false);
    expect(resolveSpeakerNotesView(dynamic, 1)).toEqual({
      text: null,
      emptyMessage: EMPTY_DECK_NOTES_MESSAGE,
    });

    let notified = 0;
    const unsub = dynamic.subscribe(() => {
      notified++;
    });
    dynamic.setNotes(new Map([[2, "Second slide talking points"]]));
    expect(notified).toBe(1);
    expect(dynamic.hasNotes()).toBe(true);
    expect(resolveSpeakerNotesView(dynamic, 1)).toEqual({
      text: null,
      emptyMessage: EMPTY_SLIDE_NOTES_MESSAGE,
    });
    expect(resolveSpeakerNotesView(dynamic, 2)).toEqual({
      text: "Second slide talking points",
      emptyMessage: EMPTY_SLIDE_NOTES_MESSAGE,
    });

    unsub();
    dynamic.setNotes(new Map());
    expect(notified).toBe(1);

    expect(clampNotesFontSize(undefined)).toBe(DEFAULT_NOTES_FONT_SIZE);
    expect(clampNotesFontSize(4)).toBe(MIN_NOTES_FONT_SIZE);
    expect(clampNotesFontSize(99)).toBe(MAX_NOTES_FONT_SIZE);
    expect(stepNotesFontSize(DEFAULT_NOTES_FONT_SIZE, 1)).toBe(DEFAULT_NOTES_FONT_SIZE + 2);
    expect(stepNotesFontSize(MIN_NOTES_FONT_SIZE, -1)).toBe(MIN_NOTES_FONT_SIZE);
    expect(stepNotesFontSize(MAX_NOTES_FONT_SIZE, 1)).toBe(MAX_NOTES_FONT_SIZE);
  });
});
