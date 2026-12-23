import { appLog } from './log-service';
import { createHash } from 'crypto';
import { ANTIGRAVITY_PROVIDER_ID, antigravityHooksSupported } from '../../shared/providers/antigravity';
import { providerDescriptor } from '../../shared/providers/descriptors';
import type { AgentDetailedStatus, TerminalPrompt, TerminalPromptKind } from '../../shared/types';
import { listenerSet } from '../util/listener-set';
import { isHookWaiting, onAppEvent, type AppEvent } from './app-event-bus';

// Recognition is bounded to the current screen, never scrollback. Patterns are
// deliberately provider-specific; labels never interpolate any terminal text.
const PATTERNS: Readonly<Record<string, ReadonlyArray<readonly [TerminalPromptKind, RegExp]>>> = {
  'claude-code': [
    ['trust', /(?:trust (?:this|the) (?:folder|directory)|(?:do you trust|trust the files in) this folder|is this a project you created or one you trust)/i],
    ['login', /(?:select login method|sign in with (?:your )?(?:claude|anthropic)|paste (?:the )?(?:authentication|authorization) code|paste code here|use the url below to sign in)/i],
    ['permission', /(?:do you want to (?:proceed|allow)|allow (?:this|claude)|would you like to proceed)/i],
    ['confirmation', /(?:\[y\/n\]|\(y\/n\)|\(yes\/no\))/i],
  ],
  'codex-cli': [
    ['trust', /(?:trust (?:this|the) (?:folder|directory)|do you trust the contents of this directory)/i],
    ['login', /(?:sign in with (?:chatgpt|a device code)|paste (?:your |an )?api key|enter (?:your )?(?:api key|authorization code))/i],
    ['permission', /(?:would you like to (?:run|apply|make the following edits)|approve (?:this|the) (?:command|change)|press enter to (?:confirm|approve))/i],
    ['confirmation', /(?:\[y\/n\]|\(y\/n\)|\(yes\/no\))/i],
  ],
  'copilot-cli': [
    ['trust', /(?:trust (?:this|the) (?:folder|directory)|do you trust the files in this folder)/i],
    ['login', /(?:sign in (?:to|with) github|login with github|enter (?:the |your )?(?:one-time|device) code|press enter to (?:open|continue).*browser)/i],
    ['permission', /(?:do you want to (?:run|execute|allow|proceed)|allow (?:this|copilot)|approve (?:this|the) (?:command|tool))/i],
    ['confirmation', /(?:\[y\/n\]|\(y\/n\)|\(yes\/no\))/i],
  ],
  // agy 1.5.25. Trust and sign-in are its own screens. The permission panels need a
  // model turn to reach, so their wording is from antigravity.google/docs (modes, sandbox).
  [ANTIGRAVITY_PROVIDER_ID]: [
    ['trust', /do you trust the contents of this project\?[\s\S]{0,600}?yes, i trust this folder/i],
    ['login', /select login method:[\s\S]{0,200}?google oauth/i],
    ['permission', /(?:do you want to proceed|allow sandbox bypass for command execution)\?[\s\S]{0,1500}?^[^\w\n]*1\.\s*yes\b/im],
    ['permission', /accept this file edit\?[\s\S]{0,600}?yes, accept this change/i],
    ['permission', /allow creation of this file\?[\s\S]{0,600}?yes, allow creation/i],
  ],
};

const LABELS: Record<TerminalPromptKind, string> = {
  permission: 'Permission required in terminal',
  trust: 'Folder trust required in terminal',
  confirmation: 'Confirmation required in terminal',
  login: 'Sign in required in terminal',
};

export function recognizeTerminalPrompt(provider: string, screen: string): TerminalPrompt | undefined {
  const bounded = screen.slice(-16_384);
  const match = PATTERNS[provider]?.find(([, pattern]) => pattern.test(bounded));
  return match ? { state: 'waiting_input', kind: match[0], label: LABELS[match[0]] } : undefined;
}

export type TerminalActivity = 'idle' | 'working';

/** A long turn repeats Working this often, so it isn't dropped as stale. */
const WORKING_REFRESH_MS = 10_000;

/**
 * How long the screen must stay unchanged, prompt box showing, before it reads
 * as Idle. A turn keeps redrawing, so one whose "esc to cancel" is missed
 * doesn't settle. Reporting a running turn as Idle is the mistake to avoid:
 * others take Idle to mean finished.
 */
export const IDLE_SETTLE_MS = 3_000;

const isRule = (line: string) => /^─{10,}$/.test(line);

/**
 * Idle or Working, for agy where it has no hooks (#4634). Both need its prompt
 * box (a line starting ">" between two rules). Working is its "esc to cancel"
 * hint, which agy's changelog says it shows during a turn. Idle is the "? for
 * shortcuts" line under the box; one screen showing it isn't enough to report
 * (IDLE_SETTLE_MS). Anything else is unknown.
 */
export function recognizeTerminalActivity(provider: string, screen: string): TerminalActivity | undefined {
  if (!providerDescriptor(provider)?.terminalActivityFromScreen) return undefined;
  const lines = screen.slice(-16_384).split('\n').map((line) => line.trimEnd());
  while (lines.length > 0 && !lines[lines.length - 1]) lines.pop();
  let bottom = lines.length - 1;
  while (bottom >= 0 && !isRule(lines[bottom])) bottom -= 1;
  let top = bottom - 1;
  while (top >= 0 && !isRule(lines[top])) top -= 1;
  if (top < 0 || !lines[top + 1].startsWith('>')) return undefined;
  // From a few lines above the box, where a spinner line would sit.
  if (/\besc to cancel\b/i.test(lines.slice(Math.max(0, top - 4)).join('\n'))) return 'working';
  return lines.slice(bottom + 1).some((line) => /^\s*\? for shortcuts\b/.test(line)) ? 'idle' : undefined;
}

/** agy's screen is read only where its hooks can't run; the other CLIs' prompts everywhere. */
const readsScreen = (provider: string) => !providerDescriptor(provider)?.terminalActivityFromScreen || !antigravityHooksSupported();

/** Tracks which prompts wait for the person. It never answers one; terminal-input-guard asks it before typing. */
export class TerminalPromptState {
  private readonly listeners = listenerSet<[agentId: string]>(() => { appLog('core:annex', 'warn', 'Terminal prompt subscriber failed'); });
  readonly onChange = this.listeners.on;
  private readonly changed = this.listeners.emit;
  private readonly prompts = new Map<string, AgentDetailedStatus>();
  /** When Working was last reported from a screen. */
  private readonly working = new Map<string, number>();
  /** The last screen that looked idle, by hash, and the wait for it to hold still. */
  private readonly settling = new Map<string, { hash: string; timer: ReturnType<typeof setTimeout> }>();
  /** Agents whose recorded prompt was on their screen, so its leaving the screen means something. */
  private readonly seen = new Set<string>();
  /** The wait for a prompt that left the screen to stay gone. */
  private readonly leaving = new Map<string, ReturnType<typeof setTimeout>>();
  /** A turn ended: words left on its last screen are output, not a prompt, until they go. */
  private readonly past = new Map<string, { until: number; kind?: TerminalPromptKind }>();
  /** Agents whose hooks last reported a question tool, which draws its own picker. */
  private readonly questions = new Set<string>();

  /**
   * A new status to report now: a prompt (with `terminalPrompt`) or Working.
   * Idle comes later through `onSettled`, if no different screen arrives first.
   */
  observe(agentId: string, provider: string, screen: string, onSettled?: (status: AgentDetailedStatus) => void): AgentDetailedStatus | undefined {
    if (!readsScreen(provider)) return undefined;
    const prompt = recognizeTerminalPrompt(provider, screen);
    if (this.isPast(agentId, prompt)) return undefined;
    if (prompt) {
      this.stay(agentId);
      this.seen.add(agentId);
    } else if (this.seen.has(agentId)) this.leave(agentId, provider, screen);
    const activity = prompt ? undefined : recognizeTerminalActivity(provider, screen);
    if (activity === 'idle') {
      this.settle(agentId, screen, onSettled);
      return undefined;
    }
    this.unsettle(agentId);
    if (activity === 'working') return this.reportWorking(agentId);
    if (!prompt || this.get(agentId)?.terminalPrompt?.kind === prompt.kind) return undefined;
    return this.set(agentId, prompt);
  }

  private reportWorking(agentId: string): AgentDetailedStatus | undefined {
    const now = Date.now();
    const last = this.working.get(agentId);
    if (last !== undefined && now - last < WORKING_REFRESH_MS) return undefined;
    this.working.set(agentId, now);
    return this.fromScreen(agentId, 'working', now);
  }

  // The same screen arriving again neither restarts the wait nor reports Idle twice.
  private settle(agentId: string, screen: string, onSettled?: (status: AgentDetailedStatus) => void): void {
    const hash = createHash('sha1').update(screen.slice(-16_384)).digest('hex');
    if (this.settling.get(agentId)?.hash === hash) return;
    this.unsettle(agentId);
    const timer = setTimeout(() => {
      this.working.delete(agentId);
      onSettled?.(this.fromScreen(agentId, 'idle', Date.now()));
    }, IDLE_SETTLE_MS);
    this.settling.set(agentId, { hash, timer });
  }

  private unsettle(agentId: string): void {
    clearTimeout(this.settling.get(agentId)?.timer);
    this.settling.delete(agentId);
  }

  private isPast(agentId: string, prompt: TerminalPrompt | undefined): boolean {
    const past = this.past.get(agentId);
    if (!past) return false;
    const drawing = Date.now() < past.until;
    if (prompt && (drawing || prompt.kind === past.kind)) {
      past.kind = prompt.kind;
      return true;
    }
    if (!drawing) this.past.delete(agentId);
    return false;
  }

  /**
   * The prompt is no longer on the screen. One frame can be half drawn, so it
   * has to stay gone for IDLE_SETTLE_MS. A prompt a narrow screen wraps is still
   * there. agy has its prompt box to go by instead (fromScreen).
   */
  private leave(agentId: string, provider: string, screen: string): void {
    if (providerDescriptor(provider)?.terminalActivityFromScreen) return;
    if (recognizeTerminalPrompt(provider, screen.replace(/[\s│┃|]+/g, ' '))) return this.stay(agentId);
    if (this.leaving.has(agentId)) return;
    this.leaving.set(agentId, setTimeout(() => this.forgetPrompt(agentId), IDLE_SETTLE_MS));
  }

  private stay(agentId: string): void {
    clearTimeout(this.leaving.get(agentId));
    this.leaving.delete(agentId);
  }

  private forgetPrompt(agentId: string): void {
    this.stay(agentId);
    this.seen.delete(agentId);
    if (this.prompts.delete(agentId)) this.changed(agentId);
  }

  /** What an agent's hooks say of its turn: a question waits; a finished turn or a new prompt means the last wait is over. */
  follow(event: AppEvent): void {
    if (event.type === 'agent.waiting') {
      if (event.via !== 'hook' || event.reason !== 'question') return;
      this.questions.add(event.agentId);
      this.changed(event.agentId);
      return;
    }
    if (event.type !== 'turn.ended' && !(event.type === 'turn.started' && event.prompt)) return;
    if (event.via !== 'hook') return;
    const { agentId } = event;
    if (event.type === 'turn.ended') {
      const kind = this.seen.has(agentId) ? this.get(agentId)?.terminalPrompt?.kind : undefined;
      this.past.set(agentId, { until: Date.now() + IDLE_SETTLE_MS, kind });
    } else this.past.delete(agentId);
    this.questions.delete(agentId);
    this.forgetPrompt(agentId);
  }

  // The prompt box is back, so a prompt that was waiting is over.
  private fromScreen(agentId: string, state: TerminalActivity, timestamp: number): AgentDetailedStatus {
    this.stay(agentId);
    this.seen.delete(agentId);
    this.prompts.delete(agentId);
    this.changed(agentId);
    return { state, message: state === 'working' ? 'Working' : 'Idle', timestamp };
  }

  hookTimedOut(agentId: string): AgentDetailedStatus {
    // The CLI draws its own prompt next; until it does, a screen without one says nothing.
    this.stay(agentId);
    this.seen.delete(agentId);
    this.past.delete(agentId);
    return this.set(agentId, { state: 'waiting_input', kind: 'permission', label: LABELS.permission });
  }

  private set(agentId: string, prompt: TerminalPrompt): AgentDetailedStatus {
    const status: AgentDetailedStatus = {
      state: 'waiting_input', message: prompt.label, terminalPrompt: prompt, timestamp: Date.now(),
    };
    this.prompts.set(agentId, status);
    this.changed(agentId);
    this.working.delete(agentId);
    return status;
  }

  get(agentId: string): AgentDetailedStatus | undefined { return this.prompts.get(agentId); }

  /** Whether the CLI shows something only an answer in its terminal moves on: a recorded prompt or a question. */
  isWaiting(agentId: string): boolean {
    return this.prompts.has(agentId) || (this.questions.has(agentId) && isHookWaiting(agentId));
  }

  // Elapsed time and input bytes are not proof that a prompt was answered.
  // Resumed tool execution, a new approval or exit clears it here. So do the
  // turn ending or a new prompt (follow), the prompt leaving the screen for good
  // (leave), and for a CLI without hooks its prompt box coming back (fromScreen).
  clear(agentId: string): void {
    this.stay(agentId);
    this.seen.delete(agentId);
    this.past.delete(agentId);
    this.questions.delete(agentId);
    this.prompts.delete(agentId);
    this.working.delete(agentId);
    this.unsettle(agentId);
    this.changed(agentId);
  }
}

export const terminalPromptState = new TerminalPromptState();
onAppEvent((event) => terminalPromptState.follow(event));
