import { clamp, isFiniteNumber } from "../util/numbers";

export interface SpeakerNotes {
  getNotes(slide: number): string | null;
  hasNotes(): boolean;
  subscribe?(listener: () => void): () => void;
}

export const EMPTY_DECK_NOTES_MESSAGE = "No notes for this deck";
export const EMPTY_SLIDE_NOTES_MESSAGE = "No notes for this slide";
export const DEFAULT_NOTES_FONT_SIZE = 16;
export const MIN_NOTES_FONT_SIZE = 12;
export const MAX_NOTES_FONT_SIZE = 32;
export const NOTES_FONT_SIZE_STEP = 2;

export function clampNotesFontSize(value: unknown): number {
  return isFiniteNumber(value)
    ? clamp(Math.round(value), MIN_NOTES_FONT_SIZE, MAX_NOTES_FONT_SIZE)
    : DEFAULT_NOTES_FONT_SIZE;
}

export function stepNotesFontSize(current: number, deltaSteps: number): number {
  return clampNotesFontSize(clampNotesFontSize(current) + deltaSteps * NOTES_FONT_SIZE_STEP);
}

type NotesInput = Iterable<[number, string]> | Record<number, string>;

function buildNotesMap(entries: NotesInput): Map<number, string> {
  const map = new Map<number, string>();
  const pairs: Iterable<[number, string]> =
    Symbol.iterator in Object(entries)
      ? (entries as Iterable<[number, string]>)
      : Object.entries(entries).map(([k, v]) => [Number.parseInt(k, 10), v] as [number, string]);
  for (const [slide, text] of pairs) {
    const trimmed = text.trim();
    if (Number.isFinite(slide) && slide >= 1 && trimmed.length > 0) {
      map.set(Math.floor(slide), trimmed);
    }
  }
  return map;
}

export class EmptySpeakerNotes implements SpeakerNotes {
  getNotes(): string | null {
    return null;
  }

  hasNotes(): boolean {
    return false;
  }
}

export class StaticSpeakerNotes implements SpeakerNotes {
  protected notesBySlide: Map<number, string>;

  constructor(entries: NotesInput = []) {
    this.notesBySlide = buildNotesMap(entries);
  }

  getNotes(slide: number): string | null {
    return this.notesBySlide.get(slide) ?? null;
  }

  hasNotes(): boolean {
    return this.notesBySlide.size > 0;
  }
}

export class DynamicSpeakerNotes extends StaticSpeakerNotes {
  private readonly listeners = new Set<() => void>();

  setNotes(entries: NotesInput): void {
    this.notesBySlide = buildNotesMap(entries);
    for (const listener of this.listeners) listener();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export function resolveSpeakerNotesView(
  source: SpeakerNotes,
  slide: number,
): { text: string | null; emptyMessage: string } {
  if (!source.hasNotes()) return { text: null, emptyMessage: EMPTY_DECK_NOTES_MESSAGE };
  const trimmed = source.getNotes(slide)?.trim() ?? "";
  return { text: trimmed || null, emptyMessage: EMPTY_SLIDE_NOTES_MESSAGE };
}
