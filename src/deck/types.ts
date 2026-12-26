import type { ActiveTool, ToolStyle } from "../contracts";

export const INK_ROOT_FOLDER = "Slide Ink";
export const DECK_META_FILENAME = "deck.json";
export const DECK_LAYERS_FILENAME = "layers.json";
export const DECK_IMAGES_FOLDER = "images";
export const DECK_VIEW_TYPE = "slide-ink-deck";
export const PENCIL_TEST_VIEW_TYPE = "slide-ink-pencil-test";
export const CONVERTIBLE_EXTENSIONS = ["pptx", "ppt", "odp", "key"] as const;
export const PAGE_STYLES = ["blank", "lined", "grid"] as const;
export type PageStyle = (typeof PAGE_STYLES)[number];

export interface DeckMeta {
  version: 1;
  deckId: string;
  deckPath: string;
  sharedPaths?: string[];
  sourcePath?: string;
  sourceHash?: string;
  originalPdfMtimeMs?: number;
  updatedAt: string;
}

export interface DeckResolution {
  deckId: string;
  matchedBy: "hash" | "path" | "new" | "duplicate";
  previousDeckId?: string;
  previousDeckPath?: string;
  duplicateOfPath?: string;
}

export interface ToolPreset {
  id: string;
  label: string;
  color: string;
  width: number;
  opacity?: number;
}

export interface DeckViewBookmark {
  slide: number;
  scrollRatio: number;
  zoom: number;
}

export interface SlideInkSettings {
  penPresets: [ToolPreset, ToolPreset, ToolPreset];
  selectedPenIndex: number;
  pencil: ToolStyle;
  highlighter: ToolStyle;
  activeTool: ActiveTool;
  viewStates: Record<string, DeckViewBookmark>;
  writeInkToPdf?: boolean;
  pdfInkOptOutDecks?: string[];
  largePdfApprovedDecks?: string[];
  presenterNotesFontSize?: number;
}

export const DEFAULT_SETTINGS: SlideInkSettings = {
  penPresets: [
    { id: "pen-1", label: "Black pen", color: "#1c1c1e", width: 2.2, opacity: 1 },
    { id: "pen-2", label: "Blue pen", color: "#1d4ed8", width: 2.2, opacity: 1 },
    { id: "pen-3", label: "Red pen", color: "#dc2626", width: 2.2, opacity: 1 },
  ],
  selectedPenIndex: 0,
  pencil: { color: "#2c2c2e", width: 2.8, opacity: 1 },
  highlighter: { color: "#facc15", width: 16, opacity: 0.34 },
  activeTool: "pen",
  viewStates: {},
  writeInkToPdf: true,
  pdfInkOptOutDecks: [],
  largePdfApprovedDecks: [],
  presenterNotesFontSize: 16,
};
