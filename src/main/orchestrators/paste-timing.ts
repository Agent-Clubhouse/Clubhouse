import type { PasteSubmitTiming } from './types';

/** Works for Claude Code's paste preview flow, and stands in where the provider is unknown. */
export const DEFAULT_PASTE_TIMING: PasteSubmitTiming = {
  initialDelayMs: 500,
  retryDelayMs: 300,
  finalCheckDelayMs: 250,
  chunkSize: 512,
  chunkDelayMs: 50,
  postEndMarkerDelayMs: 150,
};

/** Waits until the terminal's buffer is quiet before Enter; the fixed delays are caps. */
export const QUIESCENT_PASTE_TIMING: PasteSubmitTiming = {
  initialDelayMs: 2500, // raised cap; quiescence usually fires earlier
  retryDelayMs: 800,
  finalCheckDelayMs: 400,
  chunkSize: 256,
  chunkDelayMs: 120,
  postEndMarkerDelayMs: 300,
  quiescenceMs: 200,
  quiescencePollMs: 50,
};
