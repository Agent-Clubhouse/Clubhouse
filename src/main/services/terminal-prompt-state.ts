import { appLog } from './log-service';
import { createHash } from 'crypto';
import { ANTIGRAVITY_PROVIDER_ID, antigravityHooksSupported } from '../../shared/providers/antigravity';
import { providerDescriptor } from '../../shared/providers/descriptors';
import type { AgentDetailedStatus, TerminalPrompt, TerminalPromptKind } from '../../shared/types';
import { listenerSet } from '../util/listener-set';
import { isHookAsking, onAppEvent, type AppEvent } from './app-event-bus';

// Recognition is bounded to the current screen, never scrollback. Patterns are
// deliberately provider-specific; labels never interpolate any terminal text.
type Patterns = ReadonlyArray<readonly [TerminalPromptKind, RegExp]>;

/**
 * What the CLIs' own prompts say. The words alone prove nothing: an agent, or a
 * message typed to it, can say them too. They count only as part of a prompt.
 */
interface PromptWords {
  /** Beside a menu that offers Yes, and No or a typed reply. */
  answer: Patterns;
  /** Beside a menu with other options. */
  choice?: Patterns;
  /** Starting the last line of the screen, where the CLI waits for a key or a typed answer. */
  line?: Patterns;
}

const YES_NO_LINE = ['confirmation', /^\s?\S.{0,200}(?:\[y\/n\]|\(y\/n\)|\(yes\/no\))\s*[:?>]?$/i] as const;

const PROMPTS: Readonly<Record<string, PromptWords>> = {
  'claude-code': {
    answer: [
      ['trust', /(?:trust (?:this|the) (?:folder|directory)|(?:do you trust|trust the files in) this folder|is this a project you created or one you trust)/i],
      // Only the first of these is in a sample. The edit, create, overwrite and plan prompts are from memory.
      ['permission', /(?:do you want to (?:proceed|allow|make|create|overwrite)|allow (?:this|claude)|would you like to proceed)/i],
    ],
    // The question picker's key hint is from memory.
    choice: [['login', /select login method/i], ['confirmation', /enter to select\b.*\besc to cancel/i]],
    line: [['login', /^\s?paste (?:code here|(?:the )?(?:authentication|authorization) code)/i], YES_NO_LINE],
  },
  // Codex starts its input line with the same mark as a chosen option, so its words are the narrowest.
  'codex-cli': {
    answer: [
      ['trust', /do you trust (?:the contents of )?this (?:folder|directory)\?/i],
      ['permission', /(?:would you like to (?:run|apply|make|grant) (?:the following|these|this)|approve (?:this|the) (?:command|change)\?|press enter to (?:confirm|approve))/i],
    ],
    choice: [['login', /(?:^|\n)sign in with (?:chatgpt|a device code)(?:\n|$)/i]],
    line: [['login', /^\s?(?:paste|enter) (?:your |an )?(?:api key|authorization code)/i], YES_NO_LINE],
  },
  'copilot-cli': {
    answer: [
      ['trust', /(?:trust (?:this|the) (?:folder|directory)|do you trust the files in this folder)/i],
      ['permission', /(?:do you want to (?:run|execute|allow|proceed|edit|create)|allow (?:this|copilot)|approve (?:this|the) (?:command|tool))/i],
    ],
    line: [
      ['login', /^\s?(?:sign in (?:to|with) github|login with github|enter (?:the |your )?(?:one-time|device) code|press enter to (?:open|continue).*browser)/i],
      YES_NO_LINE,
    ],
  },
};

const AGY_PATTERNS: Patterns = [
  // agy 1.5.25. Trust and sign-in are its own screens. The permission panels need a
  // model turn to reach, so their wording is from antigravity.google/docs (modes, sandbox).
  ['trust', /do you trust the contents of this project\?[\s\S]{0,600}?yes, i trust this folder/i],
  ['login', /select login method:[\s\S]{0,200}?google oauth/i],
  ['permission', /(?:do you want to proceed|allow sandbox bypass for command execution)\?[\s\S]{0,1500}?^[^\w\n]*1\.\s*yes\b/im],
  ['permission', /accept this file edit\?[\s\S]{0,600}?yes, accept this change/i],
  ['permission', /allow creation of this file\?[\s\S]{0,600}?yes, allow creation/i],
];

const LABELS: Record<TerminalPromptKind, string> = {
  permission: 'Permission required in terminal',
  trust: 'Folder trust required in terminal',
  confirmation: 'Confirmation required in terminal',
  login: 'Sign in required in terminal',
};

const RULE = /^\s?[╭─]─{9,}/;
/** The CLIs' input line, or the chosen option of a menu. Lines typed after the first sit further in. */
const MARKED = /^\s?[❯›>](?:\s|$)/;
const CHOSEN = /^\s?[❯›>]\s*\d{1,2}\.\s/;
const OPTION = /^\s*(?:[❯›>]\s*)?(\d{1,2})\.\s+(.*)$/;
/** How far above its options a prompt's words can be: a command or a diff may sit between. */
const MENU_REACH = 24;
/** Lines a prompt may have below its options: a wrapped option and a key hint. */
const MENU_FOOTER = 4;

const lastIndex = (lines: string[], test: (line: string, at: number) => boolean): number => {
  let at = lines.length - 1;
  while (at >= 0 && !test(lines[at], at)) at -= 1;
  return at;
};

/** The screen below the last input line. That line holds typed text, and what is above it is past. */
function belowInput(screen: string): string[] {
  const lines = screen.slice(-16_384).split('\n').map((line) => line.replace(/^\s?[│┃|]/, '').replace(/\s*[│┃|]?\s*$/, ''));
  let start = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (!MARKED.test(lines[i])) continue;
    const boxed = i > 0 && RULE.test(lines[i - 1]);
    if (!boxed && CHOSEN.test(lines[i])) continue;
    const end = boxed ? lines.findIndex((line, at) => at > i && /^\s?[╰─]─{9,}/.test(line)) : i;
    if (end < 0) return [];
    start = end + 1;
    i = end;
  }
  return lines.slice(start);
}

/** The menu that ends the screen: numbered options, one of them chosen. */
function menuOf(lines: string[]): { words: string; options: string[] } | undefined {
  const chosen = lastIndex(lines, (line) => CHOSEN.test(line));
  if (chosen < 0) return undefined;
  const first = lastIndex(lines, (line, at) => at <= chosen && OPTION.exec(line)?.[1] === '1');
  const last = lastIndex(lines, (line) => OPTION.test(line));
  const footer = lines.slice(last + 1).filter((line) => line.trim());
  if (first < 0 || last === first || footer.length > MENU_FOOTER) return undefined;
  const options = lines.slice(first, last + 1).flatMap((line) => OPTION.exec(line)?.[2].trim() ?? []);
  return { words: [...lines.slice(Math.max(0, first - MENU_REACH), first), ...footer].join(' ').replace(/\s+/g, ' '), options };
}

const offersYesNo = (options: string[]) => options.some((option) => /^yes(?:$|[,(]|\s+\()/i.test(option))
  && options.some((option) => /^(?:no(?:$|[,(]|\s+\()|type here to tell )/i.test(option));

const find = (patterns: Patterns | undefined, text: string) => patterns?.find(([, pattern]) => pattern.test(text))?.[0];

function promptKind(provider: string, screen: string): TerminalPromptKind | undefined {
  if (provider === ANTIGRAVITY_PROVIDER_ID) return find(AGY_PATTERNS, screen.slice(-16_384));
  const known = PROMPTS[provider];
  if (!known) return undefined;
  const lines = belowInput(screen);
  const menu = menuOf(lines);
  if (!menu) return find(known.line, lines[lastIndex(lines, (line) => !!line.trim())] ?? '');
  return (offersYesNo(menu.options) ? find(known.answer, menu.words) : undefined)
    ?? find(known.choice, [menu.words, ...menu.options].join('\n'));
}

/** The prompt a CLI shows. When the screen leaves doubt it is none: hooks are the stronger sign. */
export function recognizeTerminalPrompt(provider: string, screen: string): TerminalPrompt | undefined {
  const kind = promptKind(provider, screen);
  return kind && { state: 'waiting_input', kind, label: LABELS[kind] };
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
  private readonly answered = listenerSet<[agentId: string]>(() => { appLog('core:annex', 'warn', 'Terminal prompt subscriber failed'); });
  /** An agent stopped waiting, however its prompt ended: answered, dismissed, or gone with its turn. */
  readonly onAnswered = this.answered.on;
  /** Agents that waited when last looked at. */
  private readonly waited = new Set<string>();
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

  private changed(agentId: string): void {
    this.listeners.emit(agentId);
    this.noteAnswered(agentId);
  }

  /** Tells onAnswered when a wait is over. For a question tool only its hooks say so. */
  noteAnswered(agentId: string): void {
    if (this.isWaiting(agentId)) { this.waited.add(agentId); return; }
    // After this step, as an exiting process clears its prompt just before it is gone.
    if (this.waited.delete(agentId)) void Promise.resolve().then(() => { if (!this.isWaiting(agentId)) this.answered.emit(agentId); });
  }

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
    } else if (this.seen.has(agentId)) this.leave(agentId, provider);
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
   * has to stay gone for IDLE_SETTLE_MS. agy has its prompt box to go by instead (fromScreen).
   */
  private leave(agentId: string, provider: string): void {
    if (providerDescriptor(provider)?.terminalActivityFromScreen) return;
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

  /** What an agent's hooks say of its turn: a finished turn or a new prompt means the last wait is over. */
  follow(event: AppEvent): void {
    if (event.type === 'agent.waiting') {
      if (event.via === 'hook' && event.reason === 'question') this.changed(event.agentId);
      return;
    }
    if (event.type !== 'turn.ended' && !(event.type === 'turn.started' && event.prompt)) return;
    if (event.via !== 'hook') return;
    const { agentId } = event;
    if (event.type === 'turn.ended') {
      const kind = this.seen.has(agentId) ? this.get(agentId)?.terminalPrompt?.kind : undefined;
      this.past.set(agentId, { until: Date.now() + IDLE_SETTLE_MS, kind });
    } else this.past.delete(agentId);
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
    return this.prompts.has(agentId) || isHookAsking(agentId);
  }

  // Elapsed time and input bytes are not proof that a prompt was answered.
  // Resumed tool execution, a new approval or exit clears it here. So do the
  // turn ending or a new prompt (follow), the prompt leaving the screen for good
  // (leave), and for a CLI without hooks its prompt box coming back (fromScreen).
  clear(agentId: string): void {
    this.stay(agentId);
    this.seen.delete(agentId);
    this.past.delete(agentId);
    this.prompts.delete(agentId);
    this.working.delete(agentId);
    this.unsettle(agentId);
    this.changed(agentId);
  }
}

export const terminalPromptState = new TerminalPromptState();
onAppEvent((event) => terminalPromptState.follow(event));
