/**
 * The seam between the voice broker and the host's call log: the one writer
 * of a call's transcript, its memory page and its summary (mbp-voice-calllog,
 * #5154 / #5159). The broker never writes any of those itself; it hands each
 * turn to the log as it is said and asks for one cleanup when the call ends,
 * and it reads back through here for the caller's after-call retrieval.
 *
 * Every method is idempotent by sessionId and safe to retry. The log stores
 * text already redacted by the broker (and may redact again); it never
 * stores audio, SDP, a key or a provider token.
 *
 * Storage and lifetime (the host's implementation,
 * dispatcher/voice-broker-call-log.ts): a live call's turns are held in
 * memory, bound to the caller, and handed to the Dispatcher's call log (the
 * one writer of the memory page) when the call ends. The in-memory copy is
 * dropped only after that page write has committed; a call whose page
 * couldn't be written keeps it, so its transcript stays readable. A host
 * crash or quit during a call loses that call's turns: there is no
 * recovery yet.
 */
import type {
  VoiceBrokerCaller, VoiceBrokerEndReason, VoiceBrokerSummaryStatus, VoiceBrokerTranscriptTurn,
} from './voice-broker';

/** One turn: consecutive words from one speaker, redacted and bounded. */
export type VoiceCallTurn = VoiceBrokerTranscriptTurn;

/** Where a call's summary is. */
export type VoiceCallSummaryStatus = VoiceBrokerSummaryStatus;

/** What the log knows of a call, for retrieval. */
export interface VoiceCallRecord {
  /** The device and pairing incarnation that made the call. Retrieval is refused to anyone else. */
  owner: VoiceBrokerCaller;
  status: VoiceCallSummaryStatus;
  /** Present when status is 'written'. */
  summary?: string;
  /** ISO 8601 UTC, once the call has ended. */
  endedAt?: string;
  endReason?: VoiceBrokerEndReason;
}

/** What a finished cleanup reports. */
export interface VoiceCallFinished {
  /** 'pending' when the summary was left for the host's memory upkeep to ask again. */
  status: VoiceCallSummaryStatus;
  /** The Dispatcher chat message holding the call's summary card; null if the chat couldn't take one. */
  cardMessageId: string | null;
}

/**
 * The summary card's body: a host-owned Dispatcher chat message of kind
 * 'voice_call_summary'. It reaches a phone or a remote desktop through
 * normal chat sync; "View transcript" uses the broker's summary and
 * transcript reads.
 */
export interface VoiceCallSummaryCard {
  kind: 'voice_call_summary';
  sessionId: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  /** Short text; absent while pending. */
  summary?: string;
  status: VoiceCallSummaryStatus;
  transcriptRef: { sessionId: string };
  /** The memory page, `calls/<page>`, once written. */
  memoryPage?: string;
}

export interface VoiceCallLog {
  /**
   * A call started. `chainId` is the first session of a resume chain (the
   * session's own id when it isn't a resume), so the log may write one
   * memory page for a chain.
   */
  begin(sessionId: string, info: { owner: VoiceBrokerCaller; chainId: string; startedAt: string }): Promise<void>;
  /** Save one turn incrementally, in order, so a crash loses as little as possible. */
  append(sessionId: string, turn: VoiceCallTurn): Promise<void>;
  /**
   * The call ended: the one cleanup for every ending. In this order:
   *
   * 1. the Dispatcher chat gets ONE host-owned message of kind
   *    'voice_call_summary' for the session, saying "Summary pending"
   *    (created once; a retry finds the same message);
   * 2. the transcript goes to memory (a committed memory page write);
   * 3. the summary is made by the minimum controller helper, with bounded
   *    retries;
   * 4. that same message is updated in place, by its id, with the summary
   *    (or marked unavailable). Never a second message.
   *
   * Resolves at step 4 with the status and the card's chat message id. The
   * incremental transcript is deleted only after step 2 committed, or under
   * the log's explicit retention rule; never because a recovery was tried.
   * A summary failure leaves the transcript readable.
   */
  finish(sessionId: string, ending: { endedAt: string; endReason: VoiceBrokerEndReason }): Promise<VoiceCallFinished>;
  /** The call's record, or null when it is unknown or archived. */
  record(sessionId: string): Promise<VoiceCallRecord | null>;
  /** Up to `limit` turns from `offset`, and how many there are; null when unknown or archived. */
  turns(sessionId: string, offset: number, limit: number): Promise<{ turns: VoiceCallTurn[]; total: number } | null>;
}
