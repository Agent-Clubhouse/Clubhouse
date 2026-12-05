/**
 * Headless run transcripts over Annex (#4668): what a controller desktop
 * reads from the host's run records, the ones the host's own run views read
 * (headless-manager's readTranscript, getTranscriptInfo, readTranscriptPage
 * and readTranscriptFrom). Same readers, same cursor chunking; the wire adds
 * a response cap, and refuses past it rather than cutting a transcript short.
 */

export const RUN_TRANSCRIPT_PATH = (agentId: string) => `/api/v1/mobile/agents/${encodeURIComponent(agentId)}/run-transcript`;

export type RunTranscriptOp = 'full' | 'info' | 'page' | 'from';

export const RUN_TRANSCRIPT_LIMITS = {
  /** Largest response body, for any op. A bigger answer is 413 `transcript_too_large`. */
  maxResponseBytes: 16 * 1024 * 1024,
  /** Most events one page may ask for. The run views ask for 100. */
  maxPageEvents: 1000,
  /** Highest offset or byte cursor accepted. */
  maxPosition: Number.MAX_SAFE_INTEGER,
} as const;

/** A run's id as the host names its record file (`<id>.jsonl`): never a path. */
export function isRunTranscriptAgentId(agentId: unknown): agentId is string {
  return typeof agentId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(agentId);
}

export interface RunTranscriptInfo { totalEvents: number; fileSizeBytes: number }
export interface RunTranscriptPage { events: unknown[]; totalEvents: number }
export interface RunTranscriptChunk { events: unknown[]; cursor: number; skipped: number; more: boolean; reset: boolean }

const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

export function isRunTranscriptInfo(value: unknown): value is RunTranscriptInfo {
  const v = value as RunTranscriptInfo | null;
  return !!v && typeof v === 'object' && count(v.totalEvents) && count(v.fileSizeBytes);
}
export function isRunTranscriptPage(value: unknown): value is RunTranscriptPage {
  const v = value as RunTranscriptPage | null;
  return !!v && typeof v === 'object' && Array.isArray(v.events) && count(v.totalEvents);
}
export function isRunTranscriptChunk(value: unknown): value is RunTranscriptChunk {
  const v = value as RunTranscriptChunk | null;
  return !!v && typeof v === 'object' && Array.isArray(v.events) && count(v.cursor) && count(v.skipped)
    && typeof v.more === 'boolean' && typeof v.reset === 'boolean';
}
