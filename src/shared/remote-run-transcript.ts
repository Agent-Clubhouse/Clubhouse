/**
 * Headless run transcripts over Annex (#4668): what a controller desktop
 * reads from the host's run records, the ones the host's own run views read
 * (headless-manager's readTranscript, getTranscriptInfo, readTranscriptPage
 * and readTranscriptFrom). Same readers, same cursor chunking; the wire adds
 * a response cap, and refuses past it rather than cutting a transcript short.
 */
import { isBoolean, openRecord, whole, type Check, type Checked } from './shapes';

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

const count = whole(0);
const isEvents: Check<unknown[]> = Array.isArray;
export const isRunTranscriptInfo = openRecord({ totalEvents: count, fileSizeBytes: count });
export type RunTranscriptInfo = Checked<typeof isRunTranscriptInfo>;
export const isRunTranscriptPage = openRecord({ events: isEvents, totalEvents: count });
export type RunTranscriptPage = Checked<typeof isRunTranscriptPage>;
export const isRunTranscriptChunk = openRecord({ events: isEvents, cursor: count, skipped: count, more: isBoolean, reset: isBoolean });
export type RunTranscriptChunk = Checked<typeof isRunTranscriptChunk>;
