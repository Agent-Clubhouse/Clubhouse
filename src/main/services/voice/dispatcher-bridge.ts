/**
 * Voice as a front end for the Dispatcher (client delegation).
 *
 * GPT-Live talks; the existing Dispatcher thinks and starts the work. When
 * the voice model delegates (session.delegation.created), the bridge:
 *
 * 1. says "Checking with the Dispatcher." at once (session.commentary.append);
 * 2. sends what the person said since the last delegation, from the input
 *    transcript, to the Dispatcher's chat agent as an ordinary chat message
 *    with source 'voice' (dispatcher-port). Sends go one at a time, in the
 *    order the delegations came;
 * 3. speaks the final answer of the turn that message started, and the
 *    delegation ends there.
 *
 * Answers are matched by turn, never by position: the chat's turns may answer
 * someone typing, or an earlier message. A delegation follows its own
 * message: its user_message (stamped with the turn it went into), or, when it
 * waited in the queue, the turn that starts once the queue hands it over. A
 * delegation that timed out is gone, so its late answer is spoken to nobody.
 *
 * Safety: voice never answers an approval or a Needs-you item. If the
 * Dispatcher asks a person anything (a permission or a question), the voice
 * says only NEEDS_YOU_LINE: never the question, its options or their labels.
 * Words spoken while something waits on a person go in as a queued chat
 * message, not as an answer. The bridge holds a VoiceDispatcherPort, which has
 * no call that answers anything.
 *
 * Both sides of the talk land in the Dispatcher chat: the person's delegated
 * words as their voice message, the rest as display-only notes.
 */
import type { ChatEvent } from '../../../shared/chat';
import { appLog } from '../log-service';
import type { LiveServerEvent } from './live-protocol';
import type { LiveSessionClosed } from './live-session';
import type { DispatcherRole, VoiceDispatcherPort, VoiceSendOutcome } from './dispatcher-port';

const NS = 'voice:bridge';

export const CHECKING_LINE = 'Checking with the Dispatcher.';
export const NEEDS_YOU_LINE = 'This needs you in Clubhouse.';
export const NO_ANSWER_LINE = "The Dispatcher is still working on it. You'll see the result in Clubhouse.";
export const UNAVAILABLE_LINE = "The Dispatcher isn't running right now.";
export const NOT_HEARD_LINE = "I didn't catch that. Could you say it again?";
export const SLASH_LINE = 'Slash commands need the keyboard.';
export const REVERTING_LINE = 'The Dispatcher is restoring files right now. Ask again when that is done.';
/** A delegation with no answer by then is ended with NO_ANSWER_LINE. */
export const DELEGATION_TIMEOUT_MS = 120_000;
const SPOKEN_MAX_CHARS = 1_200;
/** speakable reads no more than this, so no pattern ever runs over a long answer. */
const SPEAKABLE_INPUT_MAX = 8 * 1024;

/** The part of a LiveSession the bridge uses, so a fake can stand in. */
export interface VoiceLiveSession {
  onEvent(listener: (event: LiveServerEvent) => void): () => void;
  onClosed(listener: (closed: LiveSessionClosed) => void): () => void;
  appendCommentary(delegationId: string, content: string): string;
}

export interface VoiceBridgeOptions {
  timeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: typeof appLog;
}

interface Delegation {
  id: string;
  request: string;
  /** The chat message carrying the request, once known. */
  messageId: string | null;
  /** Waiting in the queue: its turn is the one that starts after the queue hands it over. */
  queued: boolean;
  /** Its message was handed over (or sent with no turn yet): the next turn_started is its own. */
  awaitingTurn: boolean;
  /** The turn answering it. */
  turnId: string | null;
  answer: string | null;
  timer: unknown;
}

/**
 * Text fit to be spoken: markdown and code dropped, whitespace folded, cut.
 * Reads at most SPEAKABLE_INPUT_MAX characters, and every pattern is bounded,
 * so its time is linear in that. Only ever applied to the Dispatcher's own
 * answer, never to a permission or question (those are never spoken).
 */
export function speakable(text: string): string {
  const input = text.length > SPEAKABLE_INPUT_MAX ? text.slice(0, SPEAKABLE_INPUT_MAX) : text;
  const plain = input
    .replace(/```[^`]{0,8192}```/g, ' (code in Clubhouse) ')
    .replace(/`([^`\n]{0,500})`/g, '$1')
    .replace(/!\[[^\]\n]{0,200}\]\([^)\s]{0,500}\)/g, '')
    .replace(/\[([^\]\n]{1,200})\]\([^)\s]{0,500}\)/g, '$1')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]{0,3}>[ \t]?/gm, '')
    // Emphasis marks at the edges of words only: snake_case and a > b keep theirs.
    .replace(/(^|\s)[*_~]{1,3}(?=\S)/g, '$1')
    .replace(/(\S)[*_~]{1,3}(?=\s|$|[.,!?;:)])/g, '$1')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cut = text.length > SPOKEN_MAX_CHARS || plain.length > SPOKEN_MAX_CHARS;
  return cut ? `${plain.slice(0, SPOKEN_MAX_CHARS)}… The rest is in Clubhouse.` : plain;
}

/** A Dispatcher event that asks a person for something. Its content is never read here. */
function asksPerson(event: ChatEvent): boolean {
  return event.type === 'permission_request' || event.type === 'question';
}

const OUTCOME_LINES: Record<Exclude<VoiceSendOutcome['kind'], 'sent'>, string> = {
  unavailable: UNAVAILABLE_LINE,
  slash: SLASH_LINE,
  reverting: REVERTING_LINE,
};

export class VoiceDispatcherBridge {
  private heard = '';
  private heardComplete = false;
  private said = '';
  private readonly queue: Delegation[] = [];
  private readonly offs: Array<() => void> = [];
  private stopped = false;
  /** The delegation whose message is being sent right now: its user_message is the next voice one. */
  private sending: Delegation | null = null;
  /** Sends run one after another, in delegation order. */
  private sendChain: Promise<void> = Promise.resolve();
  private readonly timeoutMs: number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly log: typeof appLog;

  constructor(private readonly session: VoiceLiveSession, private readonly port: VoiceDispatcherPort, options: VoiceBridgeOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DELEGATION_TIMEOUT_MS;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.log = options.log ?? appLog;
    this.offs.push(session.onEvent((event) => this.onLiveEvent(event)));
    this.offs.push(session.onClosed(() => { void this.stop(); }));
    this.offs.push(port.onDispatcherEvent((event, role) => this.onDispatcherEvent(event, role)));
  }

  /** Delegations still waiting on the Dispatcher, oldest first. For tests and status. */
  get pending(): string[] { return this.queue.map((d) => d.id); }

  /** Detach. What was said and heard but not yet noted goes into the chat. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const off of this.offs.splice(0)) off();
    for (const d of this.queue.splice(0)) this.clearTimer(d.timer);
    await this.flushSaid();
    await this.flushHeard();
  }

  private onLiveEvent(event: LiveServerEvent): void {
    if (this.stopped) return;
    switch (event.type) {
      case 'session.input_transcript.delta':
        // The person starts again after the voice model spoke: earlier words
        // that went to nobody are noted, and what the model said is noted.
        if (this.said) void this.flushSaid();
        if (this.heardComplete) void this.flushHeard();
        this.heard += event.delta;
        break;
      case 'session.output_transcript.delta':
        if (this.heard) this.heardComplete = true;
        this.said += event.delta;
        break;
      case 'session.delegation.created':
        if (event.target === 'client') this.delegate(event.delegationId);
        break;
      default:
        break;
    }
  }

  private delegate(delegationId: string): void {
    const request = this.heard.trim();
    this.heard = '';
    this.heardComplete = false;
    const d: Delegation = { id: delegationId, request, messageId: null, queued: false, awaitingTurn: false, turnId: null, answer: null, timer: null };
    this.queue.push(d);
    this.speak(d, CHECKING_LINE);
    d.timer = this.setTimer(() => this.finish(d, NO_ANSWER_LINE), this.timeoutMs);
    // What the voice model said so far is noted before the words go, and each send waits for the one before it.
    const said = this.takeSaid();
    this.sendChain = this.sendChain.then(() => this.send(d, said));
  }

  private async send(d: Delegation, said: string): Promise<void> {
    if (said) await this.note('said', said);
    if (this.stopped || !this.queue.includes(d)) return;
    if (!d.request) { this.finish(d, NOT_HEARD_LINE); return; }
    let outcome: VoiceSendOutcome;
    this.sending = d;
    try {
      outcome = await this.port.sendVoiceMessage(d.request);
    } catch (err) {
      // telemetry-exempt: logged by kind; the person hears UNAVAILABLE_LINE.
      this.log(NS, 'warn', 'Voice message to the Dispatcher failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
      outcome = { kind: 'unavailable' };
    } finally {
      this.sending = null;
    }
    if (outcome.kind !== 'sent') { this.finish(d, OUTCOME_LINES[outcome.kind]); return; }
    if (!d.messageId && outcome.messageId) {
      // Its user_message wasn't seen: follow the message by id from here.
      d.messageId = outcome.messageId;
      if (outcome.delivery === 'queued') d.queued = true;
    }
    // Already asking a person something: say so now. The words wait in the
    // queue as a message; they answer nothing.
    if (this.port.waitingOnPerson()) this.finish(d, NEEDS_YOU_LINE);
  }

  private onDispatcherEvent(event: ChatEvent, role: DispatcherRole): void {
    if (this.stopped) return;
    if (asksPerson(event)) {
      // Never the title, the questions or the options: only that it needs them.
      // A chat question belongs to its turn; anything the coordinator asks can
      // come of any delegation whose turn is running.
      const turnId = role === 'chat' ? event.turnId : undefined;
      for (const d of [...this.queue]) {
        if (d.turnId !== null && (turnId === undefined || d.turnId === turnId)) this.finish(d, NEEDS_YOU_LINE);
      }
      return;
    }
    if (role !== 'chat') return;
    switch (event.type) {
      case 'user_message': {
        // The voice message being sent, as the runtime took it.
        const d = this.sending;
        if (!d || d.messageId || event.data.source !== 'voice') return;
        d.messageId = event.data.messageId;
        if (event.data.delivery === 'queued') d.queued = true;
        else if (event.turnId) d.turnId = event.turnId;
        else d.awaitingTurn = true;
        return;
      }
      case 'queue_state': {
        const { messageIds, status } = event.data.transition;
        for (const d of [...this.queue]) {
          if (!d.messageId || !messageIds.includes(d.messageId)) continue;
          if (status === 'dispatching') { d.queued = false; d.awaitingTurn = true; }
          else if (status === 'removed' || status === 'failed') this.finish(d, NO_ANSWER_LINE);
        }
        return;
      }
      case 'turn_started': {
        const d = this.queue.find((x) => x.awaitingTurn);
        if (d && event.turnId) { d.turnId = event.turnId; d.awaitingTurn = false; }
        return;
      }
      case 'agent_message': {
        const d = this.forTurn(event.turnId);
        if (d && !event.data.subagentId && event.data.text.trim()) d.answer = event.data.text;
        return;
      }
      case 'turn_ended': {
        const d = this.forTurn(event.turnId);
        if (!d) return;
        // The final answer of its turn. If something still waits on a person, that comes first.
        this.finish(d, this.port.waitingOnPerson() ? NEEDS_YOU_LINE : (d.answer && speakable(d.answer)) || NO_ANSWER_LINE);
        return;
      }
      default:
        return;
    }
  }

  private forTurn(turnId: string | undefined): Delegation | undefined {
    return turnId ? this.queue.find((d) => d.turnId === turnId) : undefined;
  }

  /** Speak the last line for a delegation and end it. Anything for it afterwards goes nowhere. */
  private finish(d: Delegation, line: string): void {
    const index = this.queue.indexOf(d);
    if (index < 0) return;
    this.queue.splice(index, 1);
    this.clearTimer(d.timer);
    this.speak(d, line);
  }

  private speak(d: Delegation, line: string): void {
    try {
      this.session.appendCommentary(d.id, line);
    } catch (err) {
      // telemetry-exempt: the session ended or isn't attached; the chat still has the answer.
      this.log(NS, 'warn', 'Voice could not speak for a delegation', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    }
  }

  private takeSaid(): string {
    const text = this.said.trim();
    this.said = '';
    return text;
  }

  private async flushSaid(): Promise<void> {
    const text = this.takeSaid();
    if (text) await this.note('said', text);
  }

  private async flushHeard(): Promise<void> {
    const text = this.heard.trim();
    this.heard = '';
    this.heardComplete = false;
    if (text) await this.note('heard', text);
  }

  private async note(kind: 'said' | 'heard', text: string): Promise<void> {
    try {
      await this.port.addVoiceNote(kind, text);
    } catch (err) {
      // telemetry-exempt: a lost transcript note is logged by kind; the conversation goes on.
      this.log(NS, 'warn', 'Voice note could not be added to the Dispatcher chat', { meta: { kind: err instanceof Error ? err.name : typeof err } });
    }
  }
}
