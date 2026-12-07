/**
 * Voice as a front end for the Dispatcher (client delegation).
 *
 * GPT-Live talks; the existing Dispatcher thinks and starts the work. When
 * the voice model delegates (session.delegation.created), the bridge:
 *
 * 1. says "Checking with the Dispatcher." at once (session.commentary.append);
 * 2. sends what the person said since the last delegation, from the input
 *    transcript, to the Dispatcher's chat agent as an ordinary chat message
 *    with source 'voice' (dispatcher-port);
 * 3. speaks the Dispatcher's final answer for that turn as commentary, and
 *    the delegation ends there.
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
import type { DispatcherRole, VoiceDispatcherPort } from './dispatcher-port';

const NS = 'voice:bridge';

export const CHECKING_LINE = 'Checking with the Dispatcher.';
export const NEEDS_YOU_LINE = 'This needs you in Clubhouse.';
export const NO_ANSWER_LINE = "The Dispatcher is still working on it. You'll see the result in Clubhouse.";
export const UNAVAILABLE_LINE = "The Dispatcher isn't running right now.";
/** A delegation with no answer by then is ended with NO_ANSWER_LINE. */
export const DELEGATION_TIMEOUT_MS = 120_000;
const SPOKEN_MAX_CHARS = 1_200;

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
  sent: boolean;
  answer: string | null;
  timer: unknown;
}

/**
 * Text fit to be spoken: markdown and code dropped, whitespace folded, cut.
 * Only ever applied to the Dispatcher's own answer, never to a permission or
 * question (those are never spoken).
 */
export function speakable(text: string): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, ' (code in Clubhouse) ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > SPOKEN_MAX_CHARS ? `${plain.slice(0, SPOKEN_MAX_CHARS)}… The rest is in Clubhouse.` : plain;
}

/** A Dispatcher event that asks a person for something. Its content is never read here. */
function asksPerson(event: ChatEvent): boolean {
  return event.type === 'permission_request' || event.type === 'question';
}

export class VoiceDispatcherBridge {
  private heard = '';
  private heardComplete = false;
  private said = '';
  private readonly queue: Delegation[] = [];
  private readonly offs: Array<() => void> = [];
  private stopped = false;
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
        if (event.target === 'client') void this.delegate(event.delegationId);
        break;
      default:
        break;
    }
  }

  private async delegate(delegationId: string): Promise<void> {
    const request = this.heard.trim();
    this.heard = '';
    this.heardComplete = false;
    const delegation: Delegation = { id: delegationId, sent: false, answer: null, timer: null };
    this.queue.push(delegation);
    this.speak(delegation, CHECKING_LINE, false);
    await this.flushSaid();
    if (!request) {
      this.finish(delegation, "I didn't catch that. Could you say it again?");
      return;
    }
    let outcome: 'sent' | 'unavailable';
    try {
      outcome = await this.port.sendVoiceMessage(request);
    } catch (err) {
      // telemetry-exempt: logged by kind; the person hears UNAVAILABLE_LINE.
      this.log(NS, 'warn', 'Voice message to the Dispatcher failed', { meta: { kind: err instanceof Error ? err.name : typeof err } });
      outcome = 'unavailable';
    }
    if (outcome === 'unavailable') {
      this.finish(delegation, UNAVAILABLE_LINE);
      return;
    }
    delegation.sent = true;
    // Already asking a person something: say so now. The words wait in the
    // queue as a message; they answer nothing.
    if (this.port.waitingOnPerson()) {
      this.finish(delegation, NEEDS_YOU_LINE);
      return;
    }
    delegation.timer = this.setTimer(() => this.finish(delegation, NO_ANSWER_LINE), this.timeoutMs);
  }

  private onDispatcherEvent(event: ChatEvent, role: DispatcherRole): void {
    if (this.stopped) return;
    const front = this.queue.find((d) => d.sent);
    if (!front) return;
    if (asksPerson(event)) {
      // Never the title, the questions or the options: only that it needs them.
      this.finish(front, NEEDS_YOU_LINE);
      return;
    }
    if (role !== 'chat') return;
    if (event.type === 'agent_message' && !event.data.subagentId && event.data.text.trim()) {
      front.answer = event.data.text;
      return;
    }
    if (event.type === 'turn_ended' && front.answer !== null) {
      // The final answer of the turn. If something still waits on a person,
      // that comes first.
      this.finish(front, this.port.waitingOnPerson() ? NEEDS_YOU_LINE : speakable(front.answer) || NO_ANSWER_LINE);
    }
  }

  /** Speak the last line for a delegation and end it. */
  private finish(delegation: Delegation, line: string): void {
    const index = this.queue.indexOf(delegation);
    if (index < 0) return;
    this.queue.splice(index, 1);
    this.clearTimer(delegation.timer);
    this.speak(delegation, line, true);
  }

  private speak(delegation: Delegation, line: string, last: boolean): void {
    try {
      this.session.appendCommentary(delegation.id, line);
    } catch (err) {
      // telemetry-exempt: the session ended or isn't attached; the chat still has the answer.
      this.log(NS, 'warn', 'Voice could not speak for a delegation', { meta: { last, kind: err instanceof Error ? err.name : typeof err } });
    }
  }

  private async flushSaid(): Promise<void> {
    const text = this.said.trim();
    this.said = '';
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
