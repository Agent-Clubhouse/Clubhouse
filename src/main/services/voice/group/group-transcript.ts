/**
 * The one authoritative transcript of a group call (#5189), kept on the host
 * that runs the call. Transient: it lives in memory for the call only, is
 * bounded, and is cleared when the call ends. Nothing here is written to the
 * call log or anywhere else; retaining a group transcript needs its own
 * explicit choice, which this version does not offer.
 *
 * Every entry is attributed: the person, or one participant by its label.
 * Entries are partial while words arrive and final once that turn closes.
 *
 * Order: by when an entry began, then by participant order, then by arrival.
 * A person's utterance begins at its speech start, keyed by the backend's
 * per-leg utterance id when it gives one (#5310), so words that arrive after
 * a reply has started still sort before that reply. Without an id, words join
 * the leg's open utterance.
 */
import { GROUP_CALL_TRANSCRIPT_MAX, type GroupTranscriptEntryView } from '../../../../shared/voice-group';

/** Longest text kept in one entry. */
const ENTRY_TEXT_MAX = 4_000;
/** The text without C0 control characters other than tab (U+0009) and newline (U+000A). */
function withoutControls(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a) continue;
    out += ch;
  }
  return out;
}

interface Entry {
  id: string;
  participantId: string | null;
  /** The leg the words came through (the person's words come through the addressed leg). */
  legId: string;
  speaker: string;
  text: string;
  final: boolean;
  startedAt: number;
  seq: number;
  utterance?: string;
}

export interface GroupTranscriptOptions {
  now: () => number;
  /** The participant order, for ties. */
  order: (legId: string) => number;
  personLabel?: string;
  max?: number;
}

export class GroupTranscript {
  private entries: Entry[] = [];
  private seq = 0;
  private readonly openPerson = new Map<string, Entry>();
  private readonly openVoice = new Map<string, Entry>();
  private readonly byUtterance = new Map<string, Entry>();
  private readonly personLabel: string;
  private readonly max: number;

  constructor(private readonly opts: GroupTranscriptOptions) {
    this.personLabel = opts.personLabel ?? 'You';
    this.max = opts.max ?? GROUP_CALL_TRANSCRIPT_MAX;
  }

  /** The person started an utterance on a leg. The voice yields, so its line on that leg closes. */
  personStarted(legId: string, utterance?: string): void {
    this.closeVoice(legId);
    this.finalize(this.openPerson.get(legId));
    if (utterance !== undefined && this.byUtterance.has(this.key(legId, utterance))) {
      this.openPerson.set(legId, this.byUtterance.get(this.key(legId, utterance))!);
      return;
    }
    const entry = this.add(legId, null, this.personLabel, utterance);
    this.openPerson.set(legId, entry);
  }

  personWords(legId: string, delta: string, utterance?: string): void {
    let entry = utterance !== undefined ? this.byUtterance.get(this.key(legId, utterance)) : this.openPerson.get(legId);
    if (!entry) {
      entry = this.add(legId, null, this.personLabel, utterance);
      this.openPerson.set(legId, entry);
    }
    this.append(entry, delta);
  }

  /** Words a participant's voice said. A reply closes what the person was saying (on any leg). */
  voiceWords(legId: string, speaker: string, delta: string): void {
    for (const open of this.openPerson.values()) this.finalize(open);
    this.openPerson.clear();
    let entry = this.openVoice.get(legId);
    if (!entry) {
      entry = this.add(legId, legId, speaker, undefined);
      this.openVoice.set(legId, entry);
    }
    this.append(entry, delta);
  }

  /** A participant's turn ended: its playback drained, it was stopped, or the leg ended. */
  closeVoice(legId: string): void {
    this.finalize(this.openVoice.get(legId));
    this.openVoice.delete(legId);
  }

  /** The leg paused or ended: everything it had open is final. */
  closeLeg(legId: string): void {
    this.closeVoice(legId);
    this.finalize(this.openPerson.get(legId));
    this.openPerson.delete(legId);
  }

  /**
   * A 1:1 call became this group call: its words so far (already redacted)
   * open the transcript, final and attributed: the voice's to that call's
   * leg, the person's to the person.
   */
  seed(turns: ReadonlyArray<{ speaker: 'person' | 'voice'; at: number; text: string }>, legId: string, label: string): void {
    for (const turn of turns) {
      if (!turn.text) continue;
      const voice = turn.speaker === 'voice';
      const entry = this.add(legId, voice ? legId : null, voice ? label : this.personLabel, undefined);
      entry.startedAt = Number.isFinite(turn.at) ? turn.at : entry.startedAt;
      this.append(entry, turn.text);
      entry.final = true;
    }
  }

  view(): GroupTranscriptEntryView[] {
    return [...this.entries]
      .filter((e) => e.text.length > 0)
      .sort((a, b) => a.startedAt - b.startedAt || this.rank(a) - this.rank(b) || a.seq - b.seq)
      .map(({ id, participantId, speaker, text, final }) => ({ id, participantId, speaker, text, final }));
  }

  /** Forget everything: the call ended. */
  clear(): void {
    this.entries = [];
    this.openPerson.clear();
    this.openVoice.clear();
    this.byUtterance.clear();
  }

  private rank(e: Entry): number {
    // The person's words come before a participant's reply that began in the same instant.
    return e.participantId === null ? -1 : this.opts.order(e.legId);
  }

  private key(legId: string, utterance: string): string {
    return `${legId}\0${utterance}`;
  }

  private add(legId: string, participantId: string | null, speaker: string, utterance: string | undefined): Entry {
    const seq = ++this.seq;
    const entry: Entry = { id: `t${seq}`, participantId, legId, speaker, text: '', final: false, startedAt: this.opts.now(), seq, utterance };
    this.entries.push(entry);
    if (utterance !== undefined) this.byUtterance.set(this.key(legId, utterance), entry);
    while (this.entries.length > this.max) {
      const dropped = this.entries.shift()!;
      if (dropped.utterance !== undefined) this.byUtterance.delete(this.key(dropped.legId, dropped.utterance));
      if (this.openPerson.get(dropped.legId) === dropped) this.openPerson.delete(dropped.legId);
      if (this.openVoice.get(dropped.legId) === dropped) this.openVoice.delete(dropped.legId);
    }
    return entry;
  }

  private append(entry: Entry, delta: string): void {
    if (entry.text.length >= ENTRY_TEXT_MAX) return;
    // No C0 controls but newline and tab: JSON writes each as 6 bytes, which would put a full transcript past
    // what a phone takes in one pull (GROUP_CALL_TRANSCRIPT_MAX entries of ENTRY_TEXT_MAX characters).
    entry.text = (entry.text + withoutControls(delta)).slice(0, ENTRY_TEXT_MAX);
  }

  private finalize(entry: Entry | undefined): void {
    if (entry) entry.final = true;
  }
}
