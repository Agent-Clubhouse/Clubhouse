/**
 * The voice broker's call log (src/shared/voice-call-log.ts) over the
 * Dispatcher's own (dispatcher-voice-call-log.ts). It is a thin adapter: it
 * stores nothing itself.
 *
 * - While a call is live, its turns are held here in memory, bound to the
 *   device and pairing incarnation that made it. Every turn is kept as said:
 *   nothing of the person's is dropped or rewritten here.
 * - When the call ends, the finished call goes to storeCallLog, which stays
 *   the ONE writer: it redacts once, writes the memory page and its timeline
 *   line, and asks for the summary. It is called at most once per session.
 * - Reads go through a session → {owner, page} index: the record from the
 *   page's header, the transcript from readCallTranscript. A page that was
 *   retired into the archive reads as unknown.
 *
 * The in-memory turns are dropped only after the page write committed. A
 * call whose page couldn't be written (voice turned off, a write failure)
 * keeps them, so its transcript stays readable until the index lets it go.
 *
 * The summary card: the Dispatcher's call log posts its own card for each
 * stored call (one per call, replaced in place by call id), so this adapter
 * posts none by default. `card` is the seam for a different chat surface.
 * Without one, finish() reports cardMessageId null, which the broker's
 * contract allows.
 */
import { appLog } from '../log-service';
import type { VoiceCallLog as StoredCallLog } from '../voice/voice-call-log';
import { MAX_CALL_TRANSCRIPT_CHARS } from '../voice/voice-call-log';
import { parseTranscriptTurns, storeCallLog } from './dispatcher-voice-call-log';
import { readCallTranscript } from './dispatcher-memory-calls';
import {
  VOICE_BROKER_END_REASONS, VOICE_BROKER_SESSION_ID,
  type VoiceBrokerCaller, type VoiceBrokerEndReason,
} from '../../../shared/voice-broker';
import type {
  VoiceCallFinished, VoiceCallLog, VoiceCallRecord, VoiceCallSummaryCard, VoiceCallSummaryStatus, VoiceCallTurn,
} from '../../../shared/voice-call-log';

const NS = 'core:dispatcher';

/** The most calls the index remembers; past it, the oldest finished call is forgotten (reads as unknown). */
export const BROKER_CALL_LOG_MAX_SESSIONS = 500;
/** The most turns one read returns. */
const MAX_READ_TURNS = 1_000;
/** Said in place of the rest of a call too long to keep. */
const CUT_TEXT = '[the rest of the call was too long to keep]';

/** A chat surface for the call's card: posted once, then replaced in place. */
export interface VoiceCallCardPort {
  /** Show the card; resolves its chat message id. Called at most once per session. */
  post(card: VoiceCallSummaryCard): Promise<string>;
  /** Replace that message's card. */
  update(messageId: string, card: VoiceCallSummaryCard): Promise<void>;
}

/** What a stored page says, as read back. */
interface StoredPage {
  status: VoiceCallSummaryStatus;
  summaryText: string;
  transcript: string;
}

export interface BrokerCallLogDeps {
  /** The one writer. Default: the Dispatcher's storeCallLog. */
  store(log: StoredCallLog): Promise<{ page: string; summary: Promise<void> } | null>;
  /** A stored page, or null when it is gone (retired into the archive, or deleted). */
  read(page: string, root: string | undefined): Promise<StoredPage | null>;
  /** The memory root the store writes under; undefined for the Dispatcher's own (as the store's default). */
  memoryRoot(): string | undefined;
  /** Null: no card from here (the Dispatcher's call log posts its own). */
  card: VoiceCallCardPort | null;
  maxSessions: number;
}

const defaultDeps: BrokerCallLogDeps = {
  store: (log) => storeCallLog(log),
  read: async (page, root) => {
    const stored = await readCallTranscript(page, root);
    return stored && { status: stored.log.header.summary, summaryText: stored.log.summaryText, transcript: stored.transcript };
  },
  memoryRoot: () => undefined,
  card: null,
  maxSessions: BROKER_CALL_LOG_MAX_SESSIONS,
};

interface Entry {
  owner: VoiceBrokerCaller;
  chainId: string;
  startedAt: string;
  /** Held until the page write commits; null after. */
  turns: VoiceCallTurn[] | null;
  chars: number;
  cut: boolean;
  ending: { endedAt: string; endReason: VoiceBrokerEndReason } | null;
  page: string | null;
  status: VoiceCallSummaryStatus;
  summary: string | null;
  finishing: Promise<VoiceCallFinished> | null;
  settled: boolean;
  card: { posted: boolean; id: string | null; status: VoiceCallSummaryStatus | null };
}

const isText = (v: unknown, max = 100_000): v is string => typeof v === 'string' && v.length <= max;

function isOwner(v: unknown): v is VoiceBrokerCaller {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return isText(o.deviceId, 128) && o.deviceId !== '' && isText(o.pairingIncarnation, 256) && o.pairingIncarnation !== '';
}

function isTurn(v: unknown): v is VoiceCallTurn {
  if (!v || typeof v !== 'object') return false;
  const t = v as Record<string, unknown>;
  return (t.speaker === 'person' || t.speaker === 'voice') && isText(t.at, 64) && typeof t.text === 'string';
}

function kindOf(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

export function createBrokerCallLog(over: Partial<BrokerCallLogDeps> = {}): VoiceCallLog {
  const deps: BrokerCallLogDeps = { ...defaultDeps, ...over };
  const entries = new Map<string, Entry>();

  /** Forget the oldest finished calls past the cap. A live or finishing call is never forgotten. */
  function evict(): void {
    for (const [id, e] of entries) {
      if (entries.size <= deps.maxSessions) return;
      if (e.settled) entries.delete(id);
    }
  }

  function cardOf(sessionId: string, e: Entry): VoiceCallSummaryCard | null {
    if (!e.ending) return null;
    const durationMs = Math.max(0, Date.parse(e.ending.endedAt) - Date.parse(e.startedAt)) || 0;
    return {
      kind: 'voice_call_summary',
      sessionId,
      startedAt: e.startedAt,
      endedAt: e.ending.endedAt,
      durationMs,
      ...(e.status === 'written' && e.summary ? { summary: e.summary } : {}),
      status: e.status,
      transcriptRef: { sessionId },
      ...(e.page ? { memoryPage: e.page } : {}),
    };
  }

  /** Post the card once; afterwards only update that same message. */
  async function showCard(sessionId: string, e: Entry): Promise<void> {
    const port = deps.card;
    const card = cardOf(sessionId, e);
    if (!port || !card) return;
    try {
      // Marked before each await: a slow or failed post is never followed by a second message,
      // and two reads at once never update the card twice for one change.
      if (!e.card.posted) {
        e.card.posted = true;
        e.card.status = card.status;
        e.card.id = await port.post(card);
      } else if (e.card.id && e.card.status !== card.status) {
        e.card.status = card.status;
        await port.update(e.card.id, card);
      }
    } catch (err) {
      // telemetry-exempt: the card is display only; the call log is kept either way
      appLog(NS, 'warn', 'Could not show the voice call card', { meta: { kind: kindOf(err) } });
    }
  }

  /** Bring the entry's summary status up to the page's. */
  function adopt(e: Entry, stored: StoredPage): void {
    e.status = stored.status;
    e.summary = stored.status === 'written' ? stored.summaryText.trim() || null : null;
  }

  async function finishOnce(sessionId: string, e: Entry): Promise<VoiceCallFinished> {
    const ending = e.ending;
    if (!ending) return { status: 'unavailable', cardMessageId: null };
    let stored: { page: string; summary: Promise<void> } | null = null;
    try {
      stored = await deps.store({
        callId: sessionId,
        startedAt: e.startedAt,
        endedAt: ending.endedAt,
        endReason: ending.endReason,
        turns: (e.turns ?? []).map((t) => ({ speaker: t.speaker, at: t.at, text: t.text })),
      });
    } catch (err) {
      // telemetry-exempt: kind only; the turns stay in memory, so the transcript stays readable
      appLog(NS, 'warn', 'Could not store the voice call log', { meta: { kind: kindOf(err) } });
    }
    if (!stored) {
      // Nothing said, voice off, or the write failed: no page, no summary; the turns stay readable.
      e.status = 'unavailable';
    } else {
      // The page write committed: from here the page is the transcript.
      e.page = stored.page;
      e.turns = null;
      await showCard(sessionId, e);
      try {
        await stored.summary;
      } catch (err) {
        // telemetry-exempt: the Dispatcher's call log logs its own summary failures; kind only
        appLog(NS, 'warn', 'Voice call summary failed', { meta: { kind: kindOf(err) } });
      }
      try {
        const page = await deps.read(stored.page, deps.memoryRoot());
        if (page) adopt(e, page);
      } catch (err) {
        // telemetry-exempt: kind only; the record reads the page again later
        appLog(NS, 'warn', 'Could not read the voice call log', { meta: { kind: kindOf(err) } });
      }
    }
    await showCard(sessionId, e);
    return { status: e.status, cardMessageId: e.card.id };
  }

  return {
    async begin(sessionId, info) {
      if (!VOICE_BROKER_SESSION_ID.test(sessionId) || entries.has(sessionId)) return;
      if (!info || !isOwner(info.owner) || !isText(info.chainId, 64) || !isText(info.startedAt, 64)) return;
      entries.set(sessionId, {
        // Copied: the binding can't change after begin.
        owner: { deviceId: info.owner.deviceId, pairingIncarnation: info.owner.pairingIncarnation },
        chainId: info.chainId,
        startedAt: info.startedAt,
        turns: [],
        chars: 0,
        cut: false,
        ending: null,
        page: null,
        status: 'pending',
        summary: null,
        finishing: null,
        settled: false,
        card: { posted: false, id: null, status: null },
      });
      evict();
    },

    async append(sessionId, turn) {
      const e = entries.get(sessionId);
      if (!e || e.ending || !e.turns || e.cut || !isTurn(turn)) return;
      if (e.chars + turn.text.length > MAX_CALL_TRANSCRIPT_CHARS) {
        e.cut = true;
        e.turns.push({ speaker: turn.speaker, at: turn.at, text: CUT_TEXT });
        return;
      }
      e.chars += turn.text.length;
      e.turns.push({ speaker: turn.speaker, at: turn.at, text: turn.text });
    },

    finish(sessionId, ending) {
      const e = entries.get(sessionId);
      if (!e) return Promise.resolve({ status: 'unavailable', cardMessageId: null });
      // Every retry gets the one cleanup already under way: one store, one card.
      if (e.finishing) return e.finishing;
      const reason = (VOICE_BROKER_END_REASONS as readonly unknown[]).includes(ending?.endReason) ? ending.endReason : 'hangup';
      e.ending = { endedAt: isText(ending?.endedAt, 64) ? ending.endedAt : new Date().toISOString(), endReason: reason };
      e.finishing = finishOnce(sessionId, e).finally(() => {
        e.settled = true;
        evict();
      });
      return e.finishing;
    },

    async record(sessionId) {
      const e = entries.get(sessionId);
      if (!e) return null;
      if (e.page) {
        const page = await deps.read(e.page, deps.memoryRoot());
        // Retired into the archive, or deleted: unknown from here on.
        if (!page) return null;
        adopt(e, page);
        // A summary written later (memory upkeep's retry) brings the card up to date.
        if (e.settled) void showCard(sessionId, e);
      }
      const owner = { deviceId: e.owner.deviceId, pairingIncarnation: e.owner.pairingIncarnation };
      const record: VoiceCallRecord = { owner, status: e.status };
      if (e.status === 'written' && e.summary) record.summary = e.summary;
      if (e.ending) {
        record.endedAt = e.ending.endedAt;
        record.endReason = e.ending.endReason;
      }
      return record;
    },

    async turns(sessionId, offset, limit) {
      const e = entries.get(sessionId);
      if (!e || !Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 0) return null;
      const n = Math.min(limit, MAX_READ_TURNS);
      let all: VoiceCallTurn[];
      if (e.turns) {
        all = e.turns;
      } else if (e.page) {
        const page = await deps.read(e.page, deps.memoryRoot());
        if (!page) return null;
        all = parseTranscriptTurns(page.transcript);
      } else {
        return null;
      }
      return { turns: all.slice(offset, offset + n).map((t) => ({ speaker: t.speaker, at: t.at, text: t.text })), total: all.length };
    },
  };
}
