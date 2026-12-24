import { appLog } from './log-service';
import { createHash } from 'crypto';
import { ANTIGRAVITY_PROVIDER_ID, antigravityHooksSupported } from '../../shared/providers/antigravity';
import { providerDescriptor } from '../../shared/providers/descriptors';
import type { AgentDetailedStatus, TerminalPrompt, TerminalPromptKind } from '../../shared/types';
import { listenerSet } from '../util/listener-set';
import { endHookRequest, endOwnQuestions, hookWaitsOnSubagent, isHookAsking, onAppEvent, onlyHookRequest, type AppEvent, type HookTool } from './app-event-bus';

// Recognition is bounded to the current screen, never scrollback. Patterns are
// deliberately provider-specific; labels never interpolate any terminal text.
type Patterns = ReadonlyArray<readonly [TerminalPromptKind, RegExp]>;

/**
 * What the CLIs' own prompts say. The words alone prove nothing: an agent, or a
 * message typed to it, can say them too. A menu is known by its form (menuOf),
 * and these choose its label.
 */
interface PromptWords {
  /** Beside a menu that offers Yes, and No or a typed reply. */
  answer?: Patterns;
  /** Beside a menu with other options. */
  choice?: Patterns;
  /** Starting the last line of the screen, where the CLI waits for a key or a typed answer. */
  line?: Patterns;
  /** Anywhere on a page with no input line and no marked option. Typed or quoted words always have an input line near them. */
  signIn?: RegExp;
  /** Anywhere on the screen, for a CLI whose prompts have been captured whole. */
  screen?: Patterns;
}

const YES_NO_LINE = ['confirmation', /^\s?\S.{0,200}(?:\[y\/n\]|\(y\/n\)|\(yes\/no\))\s*[:?>]?$/i] as const;
/** Alone on its line, or after one short sentence. */
const CONTINUE_LINE = ['confirmation', /^\s?(?:\S[^.!?]{0,60}[.!?]\s+)?press (?:enter|return|any key) to continue\W*$/i] as const;

const PROMPTS: Readonly<Record<string, PromptWords>> = {
  'claude-code': {
    answer: [
      ['trust', /(?:trust (?:this|the) (?:folder|directory)|(?:do you trust|trust the files in) this folder|is this a project you created or one you trust)/i],
      // Only the first of these is in a sample. The edit, create, overwrite and plan prompts are from memory.
      ['permission', /(?:do you want to (?:proceed|allow|make|create|overwrite)|allow (?:this|claude)|would you like to proceed)/i],
    ],
    // The question picker's key hint is from memory.
    choice: [['login', /select login method/i], ['confirmation', /enter to select\b.*\besc to cancel/i]],
    line: [['login', /^\s?paste (?:code here|(?:the )?(?:authentication|authorization) code)/i], YES_NO_LINE, CONTINUE_LINE],
    signIn: /(?:select login method|sign in with (?:your )?(?:claude|anthropic)|paste (?:the )?(?:authentication|authorization) code|paste code here|use the url below to sign in)/i,
  },
  // Codex starts its input line with the same mark as a chosen option, so its words are the narrowest.
  'codex-cli': {
    answer: [
      ['trust', /do you trust (?:the contents of )?this (?:folder|directory)\?/i],
      ['permission', /(?:would you like to (?:run|apply|make|grant) (?:the following|these|this)|approve (?:this|the) (?:command|change)\?|press enter to (?:confirm|approve))/i],
    ],
    choice: [['login', /(?:^|\n)sign in with (?:chatgpt|a device code)(?:\n|$)/i]],
    line: [['login', /^\s?(?:paste|enter) (?:your |an )?(?:api key|authorization code)/i], YES_NO_LINE, CONTINUE_LINE],
    signIn: /(?:sign in with (?:chatgpt|a device code)|paste (?:your |an )?api key|enter (?:your )?(?:api key|authorization code))/i,
  },
  'copilot-cli': {
    answer: [
      ['trust', /(?:trust (?:this|the) (?:folder|directory)|do you trust the files in this folder)/i],
      ['permission', /(?:do you want to (?:run|execute|allow|proceed|edit|create)|allow (?:this|copilot)|approve (?:this|the) (?:command|tool))/i],
    ],
    line: [
      ['login', /^\s?(?:sign in (?:to|with) github|login with github|enter (?:the |your )?(?:one-time|device) code|press enter to (?:open|continue).*browser)/i],
      YES_NO_LINE, CONTINUE_LINE,
    ],
    signIn: /(?:sign in (?:to|with) github|login with github|enter (?:the |your )?(?:one-time|device) code|press enter to (?:open|continue).*browser)/i,
  },
  [ANTIGRAVITY_PROVIDER_ID]: { screen: [
    // agy 1.5.25. Trust and sign-in are its own screens. The permission panels need a
    // model turn to reach, so their wording is from antigravity.google/docs (modes, sandbox).
    ['trust', /do you trust the contents of this project\?[\s\S]{0,600}?yes, i trust this folder/i],
    ['login', /select login method:[\s\S]{0,200}?google oauth/i],
    ['permission', /(?:do you want to proceed|allow sandbox bypass for command execution)\?[\s\S]{0,1500}?^[^\w\n]*1\.\s*yes\b/im],
    ['permission', /accept this file edit\?[\s\S]{0,600}?yes, accept this change/i],
    ['permission', /allow creation of this file\?[\s\S]{0,600}?yes, allow creation/i],
  ] },
};

const LABELS: Record<TerminalPromptKind, string> = {
  permission: 'Permission required in terminal',
  trust: 'Folder trust required in terminal',
  confirmation: 'Confirmation required in terminal',
  login: 'Sign in required in terminal',
};

const RULE = /^\s?[╭─]─{9,}/;
const BOX_END = /^\s?[╰─]─{9,}/;
/** The CLIs' input line, or the chosen option of a menu. Lines typed after the first sit further in. */
const MARKED = /^\s?[❯›>](?:\s|$)/;
const CHOSEN = /^\s?[❯›>]\s*(\d{1,2})\.\s/;
const OPTION = /^\s*(?:[❯›>]\s*)?(\d{1,2})\.\s+(.*)$/;
/** A radio or checkbox option. Plain dashes are left out: people type lists with them. */
const BULLET = /^\s*(?:[❯›>]\s*)?(?:[○◯●◉◌☐☑☒✔□■◻◼]|\[[ x✓✔]?\]|\([ ox•*]?\))\s+\S/;
/** What a menu says its keys do. */
const KEY_HINT = /(?:\b(?:enter|return|space)|[⏎↵])(?: key)?\W{0,3}(?:to )?(?:confirm|select|continue|choose|approve|accept|submit|proceed|toggle|open|apply)\b|\besc(?:ape)? to (?:cancel|exit|close|go back)\b|\barrow keys\b|[↑↓] ?(?:to )?navigate\b/i;
/** The line under an input line, never under a prompt. */
const INPUT_HINT = /\? for shortcuts|\bcontext left\b|(?:\bto|[⏎↵]) send\b|\bnewline\b/i;
/** How far above its options a prompt's words can be: a command or a diff may sit between. */
const MENU_REACH = 24;
/** Lines below the options that still leave a menu at the end of the screen, on a narrow one too. */
const MENU_FOOTER = 12;
/** How many of the last lines a wrapped key hint can take. */
const HINT_LINES = 8;

const lastIndex = (lines: string[], test: (line: string, at: number) => boolean): number => {
  let at = lines.length - 1;
  while (at >= 0 && !test(lines[at], at)) at -= 1;
  return at;
};
const written = (lines: string[]) => lines.filter((line) => line.trim());
/** Whether the paragraph that ends these lines is a key hint. */
function hinted(lines: string[]): boolean {
  const end = lastIndex(lines, (line) => !!line.trim());
  const start = lastIndex(lines.slice(0, end + 1), (line) => !line.trim()) + 1;
  return KEY_HINT.test(lines.slice(Math.max(start, end + 1 - HINT_LINES), end + 1).join(' ').replace(/\s+/g, ' '));
}
/** Whether one of these lines, or a hint they wrap, says what a menu's keys do. */
const saysKeys = (lines: string[]) => KEY_HINT.test(lines.join(' ').replace(/\s+/g, ' '));
/** The lines below the paragraph that `at` is in. */
function belowParagraph(lines: string[], at: number): string[] {
  let end = at;
  while (lines[end + 1]?.trim()) end += 1;
  return lines.slice(end + 1);
}
const optionNumber = (line: string) => Number(OPTION.exec(line)?.[1]);

/** The screen's lines, and the last input box on it: an input line between two rules. */
function readScreen(screen: string): { lines: string[]; box?: { from: number; to: number } } {
  const lines = screen.slice(-16_384).split('\n').map((line) => line.replace(/^\s?[│┃|]/, '').replace(/\s*[│┃|]?\s*$/, ''));
  let box: { from: number; to: number } | undefined;
  for (let i = 1; i < lines.length; i += 1) {
    if (!MARKED.test(lines[i]) || !RULE.test(lines[i - 1])) continue;
    const to = lines.findIndex((line, at) => at > i && BOX_END.test(line));
    // A menu can have rules between its options, but only a menu says what its keys do.
    if (to < 0 || (CHOSEN.test(lines[i]) && saysKeys(lines.slice(to + 1)))) continue;
    box = { from: i, to };
    i = to;
  }
  return { lines, box };
}

interface Menu { words: string; options: string[]; shown: string[] }
/** What tells that a prompt is still up: a menu's options, or the line that asks. */
interface Shown { options?: string[]; line?: string }
/** Without a box around the input line, a screen can't always tell a draft from a menu. */
const drawsBox = (provider: string) => !providerDescriptor(provider)?.terminalInputWithoutBox;

/** A line without what a redraw changes: spaces, the mark, a checkbox. */
const squash = (line: string) => line.replace(/\[[ x✓✔]?\]|\([ ox•*]?\)|[\s❯›>○◯●◉◌☐☑☒✔✓□■◻◼…]/g, '');

/** The options as shown, each with the lines it wraps to; without numbers, the lines around the marked one. */
function shownOptions(lines: string[], first: number, last: number, at: number): string[] {
  const shown: string[] = [];
  if (OPTION.test(lines[last])) {
    for (let i = first; i < lines.length && (i <= last || lines[i].trim()); i += 1) {
      if (OPTION.test(lines[i])) shown.push(squash(lines[i]));
      else if (shown.length && lines[i].trim() && !RULE.test(lines[i])) shown.push(shown.pop() + squash(lines[i]));
    }
    return shown;
  }
  let from = at;
  while (from > 0 && lines[from - 1].trim()) from -= 1;
  for (let i = from; lines[i]?.trim(); i += 1) if (i <= at || !KEY_HINT.test(lines[i])) shown.push(squash(lines[i]));
  return shown;
}

/**
 * Whether that prompt is still on the screen, at any width. A line shows an
 * option when it is all of it or its start, and one of the last two is enough,
 * as the rest can scroll away or be half drawn. Text typed in the input box
 * doesn't count. A line that asks is up while it is the last, with or without
 * an answer typed after it.
 */
function stillShows(shown: Shown | undefined, screen: string): boolean {
  if (!shown) return false;
  const { lines, box } = readScreen(screen);
  if (shown.line) return squash(written(lines).pop() ?? '').startsWith(shown.line);
  const drawn = lines.filter((_line, i) => !box || i < box.from || i > box.to).map(squash).filter((line) => line.length > 1);
  return !!shown.options?.slice(-2).some((option) => drawn.some((line) => option.startsWith(line)));
}

/**
 * The menu that ends the screen, whatever it says: a list with one option
 * marked, or a marked line with a key hint below it. A hint in the marked text
 * or above it is only text, and where a draft has no box around it (`boxed`),
 * so is one that no blank line sets apart. A menu missed lets Enter accept its
 * default; one too many only delays a message.
 */
function menuOf(lines: string[], boxed: boolean): Menu | undefined {
  if (INPUT_HINT.test(lines[lastIndex(lines, (line) => !!line.trim())] ?? '')) return undefined;
  const near = (at: number, reach: number, test: (line: string) => boolean) => lines.some((line, i) => i !== at && Math.abs(i - at) <= reach && test(line));
  let at = lastIndex(lines, (line) => MARKED.test(line));
  const end = Math.max(at, lastIndex(lines, (line) => OPTION.test(line) || /^\s*[❯›>]\s+\S/.test(line)));
  const hint = boxed ? saysKeys(lines.slice(end + 1)) : hinted(belowParagraph(lines, end));
  if (at < 0 && hint) at = lastIndex(lines, (line) => /^\s*[❯›>]\s+\S/.test(line));
  const number = optionNumber(lines[at] ?? '');
  // Without a mark (shown by color alone), numbered options need the key hint.
  const isMenu = at < 0 ? hint && lines.filter((line) => OPTION.test(line)).length > 1
    : hint || (CHOSEN.test(lines[at]) && near(at, MENU_FOOTER, (line) => Math.abs(optionNumber(line) - number) === 1))
      || (BULLET.test(lines[at]) && near(at, 3, (line) => BULLET.test(line)));
  if (!isMenu) return undefined;
  const last = Math.max(at, lastIndex(lines, (line) => OPTION.test(line)));
  const footer = written(lines.slice(last + 1));
  if (footer.length > MENU_FOOTER) return undefined;
  const one = lastIndex(lines, (line, i) => (at < 0 || i <= at) && optionNumber(line) === 1);
  const first = one < 0 ? Math.max(at, 0) : one;
  const options = lines.slice(first, last + 1).flatMap((line): string | string[] => OPTION.exec(line)?.[2].trim() ?? []);
  return { words: [...lines.slice(Math.max(0, first - MENU_REACH), first), ...footer].join(' ').replace(/\s+/g, ' '), options, shown: shownOptions(lines, first, last, at) };
}

const offersYesNo = (options: string[]) => options.some((option) => /^yes(?:$|[,(]|\s+\()/i.test(option))
  && options.some((option) => /^(?:no(?:$|[,(]|\s+\()|type here to tell )/i.test(option));

const find = (patterns: Patterns | undefined, text: string) => patterns?.find(([, pattern]) => pattern.test(text))?.[0];

/** The prompt that ends the screen, and what shows that it is still up. */
function readPrompt(provider: string, screen: string): { kind: TerminalPromptKind; shown?: Shown } | undefined {
  const known = PROMPTS[provider];
  if (!known) return undefined;
  const worded = find(known.screen, screen.slice(-16_384));
  if (worded) return { kind: worded };
  const { lines, box } = readScreen(screen);
  const below = lines.slice(box ? box.to + 1 : 0);
  const rest = below.slice(lastIndex(below, (line) => MARKED.test(line)) + 1);
  const asks = rest[lastIndex(rest, (text) => !!text.trim())] ?? '';
  const line = find(known.line, asks);
  if (line) return { kind: line, shown: { line: squash(asks) } };
  // A draft taller than the screen hides its mark, but not the rule or the hint below it.
  const page = lines.slice(lastIndex(lines, (text) => BOX_END.test(text)) + 1).join('\n');
  if (known.signIn?.test(page) && !INPUT_HINT.test(asks) && !lines.some((text) => MARKED.test(text))) return { kind: 'login' };
  const menu = menuOf(below, drawsBox(provider));
  // The words only choose the label.
  const kind = menu && ((offersYesNo(menu.options) ? find(known.answer, menu.words) : undefined)
    ?? find(known.choice, [menu.words, ...menu.options].join('\n')) ?? 'confirmation');
  return kind && { kind, shown: { options: menu.shown } };
}

/**
 * The CLI's input line, when it shows one: `free` when empty, or `typed`, both
 * of which mean that no prompt has the keys. `beside`: something above it could
 * be a prompt drawn together with it, so it proves nothing about one never seen.
 */
type InputLine = 'free' | 'typed' | 'beside';
export function recognizeInputLine(provider: string, screen: string): InputLine | undefined {
  if (!PROMPTS[provider] || PROMPTS[provider].screen || readPrompt(provider, screen)) return undefined;
  const { lines, box } = readScreen(screen);
  // Codex draws no box, and a suggestion in an empty line reads like typed text.
  const from = box ? box.from : INPUT_HINT.test(written(lines).pop() ?? '') ? lastIndex(lines, (line) => MARKED.test(line)) : -1;
  if (from < 0) return undefined;
  const empty = !box || /^\s?[❯›>]\s*(?:Try ".*)?$/.test(lines.slice(from, box.to).join(' ').trimEnd());
  const above = lines.slice(0, from);
  const prompting = above.some((line) => /^\s*[❯›>]\s*\d{1,2}\.\s/.test(line) || YES_NO_LINE[1].test(line)
    || (/^\s*[❯›>]/.test(line) && BULLET.test(line))) || KEY_HINT.test(above.slice(-MENU_REACH).join(' '));
  if (prompting) return 'beside';
  return empty ? 'free' : 'typed';
}

/** The prompt a CLI shows at the end of its screen. One quoted or typed above an input line is none. */
export function recognizeTerminalPrompt(provider: string, screen: string): TerminalPrompt | undefined {
  const kind = readPrompt(provider, screen)?.kind;
  return kind && promptOf(kind);
}
const promptOf = (kind: TerminalPromptKind): TerminalPrompt => ({ state: 'waiting_input', kind, label: LABELS[kind] });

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
  /** What the last prompt seen showed, to tell when it is gone whatever else is on the screen. */
  private readonly shown = new Map<string, Shown>();
  /** Agents whose CLI draws a box around its input line, so that a screen without one may still hide a prompt. */
  private readonly boxed = new Set<string>();
  /** Agents whose last screen showed that prompt, or still what it asks. */
  private readonly up = new Set<string>();
  /** Agents handed a request while a prompt was up, which may be another one: its going isn't enough. */
  private readonly handed = new Set<string>();
  /** The hook request a prompt on the screen belongs to, where that is certain. */
  private readonly asker = new Map<string, HookTool>();
  /** The wait for a prompt that left the screen to stay gone. */
  private readonly leaving = new Map<string, ReturnType<typeof setTimeout>>();
  /** Agents whose question picker was on their screen. */
  private readonly picker = new Set<string>();
  /** What each agent's last screen showed of its input line. */
  private readonly input = new Map<string, InputLine>();
  /** A turn ended: words left on its last screen are output, not a prompt, until they go. */
  private readonly past = new Map<string, { until: number; kind?: TerminalPromptKind }>();

  private changed(agentId: string): void {
    this.listeners.emit(agentId);
    this.noteAnswered(agentId);
  }

  /** Tells onAnswered when a wait is over. */
  noteAnswered(agentId: string): void {
    this.noteAsker(agentId);
    if (this.isWaiting(agentId)) { this.waited.add(agentId); return; }
    // After this step, as an exiting process clears its prompt just before it is gone.
    if (this.waited.delete(agentId)) void Promise.resolve().then(() => { if (!this.isWaiting(agentId)) this.answered.emit(agentId); });
  }

  private noteAsker(agentId: string): void {
    if (!this.up.has(agentId) || this.asker.has(agentId) || this.get(agentId)?.terminalPrompt?.kind !== 'permission') return;
    const request = onlyHookRequest(agentId);
    if (request) this.asker.set(agentId, request);
  }

  /**
   * A new status to report now: a prompt (with `terminalPrompt`) or Working.
   * Idle comes later through `onSettled`, if no different screen arrives first.
   */
  observe(agentId: string, provider: string, screen: string, onSettled?: (status: AgentDetailedStatus) => void): AgentDetailedStatus | undefined {
    if (!readsScreen(provider)) return undefined;
    const read = readPrompt(provider, screen);
    const prompt = read && promptOf(read.kind);
    const input = prompt ? undefined : recognizeInputLine(provider, screen);
    if (drawsBox(provider)) this.boxed.add(agentId);
    if (input) this.input.set(agentId, input);
    else this.input.delete(agentId);
    if (this.isPast(agentId, prompt)) return undefined;
    if (read) {
      this.stay(agentId);
      if (!this.up.has(agentId)) {
        // Newly drawn, so it is what was handed over, and nobody's until told.
        this.handed.delete(agentId);
        this.asker.delete(agentId);
      }
      this.up.add(agentId);
      this.seen.add(agentId);
      this.shown.set(agentId, read.shown ?? {});
      if (isHookAsking(agentId)) this.picker.add(agentId);
    } else {
      if (stillShows(this.shown.get(agentId), screen)) this.up.add(agentId);
      else this.up.delete(agentId);
      if (this.isLeaving(agentId)) this.leave(agentId, provider);
      else this.stay(agentId);
    }
    const activity = prompt ? undefined : recognizeTerminalActivity(provider, screen);
    if (activity === 'idle') {
      this.settle(agentId, screen, onSettled);
      return undefined;
    }
    this.unsettle(agentId);
    if (activity === 'working') return this.reportWorking(agentId);
    if (!prompt) return undefined;
    if (this.get(agentId)?.terminalPrompt?.kind !== prompt.kind) return this.set(agentId, prompt);
    this.noteAsker(agentId);
    return undefined;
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
   * Whether the screen says a wait is over: a prompt that was on it is gone,
   * options and all, and the input line is back, as another view can cover a
   * prompt. Codex's input line isn't always recognized, so there it isn't needed,
   * except for a question picker or a request handed over meanwhile. A prompt
   * never recognized on the screen needs an empty one.
   */
  private isLeaving(agentId: string): boolean {
    const input = this.input.get(agentId);
    if (this.seen.has(agentId)) return !this.up.has(agentId) && (!!input || (!this.boxed.has(agentId) && !this.handed.has(agentId)));
    return (this.prompts.has(agentId) && input === 'free') || (this.picker.has(agentId) && !this.up.has(agentId) && !!input);
  }

  /**
   * The prompt is no longer on the screen. One frame can be half drawn, so it
   * has to stay gone for IDLE_SETTLE_MS. agy has its prompt box to go by instead (fromScreen).
   */
  private leave(agentId: string, provider: string): void {
    if (providerDescriptor(provider)?.terminalActivityFromScreen) return;
    this.startLeaving(agentId);
  }

  private startLeaving(agentId: string): void {
    if (this.leaving.has(agentId)) return;
    this.leaving.set(agentId, setTimeout(() => {
      // Esc closes the agent's own question without a hook. A subagent's question isn't ended here.
      const closed = this.input.has(agentId) && this.picker.delete(agentId) && endOwnQuestions(agentId);
      // Nor does a hook report a permission prompt closed that way.
      const request = this.asker.get(agentId) ?? (this.closedUnseen(agentId) ? onlyHookRequest(agentId) : undefined);
      if (request) endHookRequest(agentId, request);
      this.forgetPrompt(agentId);
      if (closed) this.changed(agentId);
    }, IDLE_SETTLE_MS));
  }

  /** A request left to the CLI whose prompt was closed before, or never recognized: the empty input line is all there is to tell. */
  private closedUnseen(agentId: string): boolean {
    return this.prompts.has(agentId) && !this.seen.has(agentId) && this.input.get(agentId) === 'free';
  }

  private stay(agentId: string): void {
    clearTimeout(this.leaving.get(agentId));
    this.leaving.delete(agentId);
  }

  private forgetPrompt(agentId: string): void {
    this.offScreen(agentId);
    if (this.prompts.delete(agentId)) this.changed(agentId);
  }

  private offScreen(agentId: string): void {
    this.stay(agentId);
    this.seen.delete(agentId);
    this.up.delete(agentId);
    this.handed.delete(agentId);
    this.asker.delete(agentId);
  }

  /** What an agent's hooks say of its turn: a finished turn or a new prompt means the last wait is over. */
  follow(event: AppEvent): void {
    if (event.type === 'agent.waiting') {
      if (event.via === 'hook' && event.reason === 'question') {
        // Its picker is not drawn yet; what was seen was another one.
        this.picker.delete(event.agentId);
        this.changed(event.agentId);
      }
      return;
    }
    if (event.type !== 'turn.ended' && !(event.type === 'turn.started' && event.prompt)) return;
    if (event.via !== 'hook') return;
    const { agentId } = event;
    // A subagent works on after the agent's turn, and its prompt may be open: only the screen or its own hooks end that.
    if (event.type === 'turn.ended' && hookWaitsOnSubagent(agentId)) {
      this.past.delete(agentId);
      return;
    }
    if (event.type === 'turn.ended') {
      const kind = this.seen.has(agentId) ? this.get(agentId)?.terminalPrompt?.kind : undefined;
      this.past.set(agentId, { until: Date.now() + IDLE_SETTLE_MS, kind });
    } else {
      this.past.delete(agentId);
      // A message queued earlier can go in while a prompt is open.
      if (this.seen.has(agentId) && !this.leaving.has(agentId)) return;
    }
    this.picker.delete(agentId);
    this.forgetPrompt(agentId);
  }

  // The prompt box is back, so a prompt that was waiting is over.
  private fromScreen(agentId: string, state: TerminalActivity, timestamp: number): AgentDetailedStatus {
    this.offScreen(agentId);
    this.prompts.delete(agentId);
    this.changed(agentId);
    return { state, message: state === 'working' ? 'Working' : 'Idle', timestamp };
  }

  /** A request is left to the CLI's own prompt: at its deadline, or as the CLI `closed` the hook, which is over what it showed. */
  hookTimedOut(agentId: string, closed = false): AgentDetailedStatus {
    if (this.up.has(agentId) || (closed && this.seen.has(agentId))) {
      if (!closed) this.handed.add(agentId);
    } else {
      // The CLI draws its own prompt next; until it does, a screen without one says nothing.
      this.offScreen(agentId);
    }
    this.past.delete(agentId);
    const status = this.set(agentId, { state: 'waiting_input', kind: 'permission', label: LABELS.permission });
    // Unless the prompt is drawn now, it was closed before: an idle screen may never change again.
    if (this.isLeaving(agentId)) this.startLeaving(agentId);
    return status;
  }

  /** Whether a prompt is recorded that the screen will end, so another tool starting doesn't. */
  watches(agentId: string, provider: string): boolean {
    return this.prompts.has(agentId) && readsScreen(provider);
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
  // Exit clears it here, and so does another tool or approval where the screen
  // isn't read. Elsewhere the prompt leaving the screen for good ends it
  // (isLeaving), the turn ending or a new prompt (follow), and for a CLI
  // without hooks its prompt box coming back (fromScreen).
  clear(agentId: string): void {
    this.offScreen(agentId);
    this.shown.delete(agentId);
    this.boxed.delete(agentId);
    this.past.delete(agentId);
    this.picker.delete(agentId);
    this.input.delete(agentId);
    this.prompts.delete(agentId);
    this.working.delete(agentId);
    this.unsettle(agentId);
    this.changed(agentId);
  }
}

export const terminalPromptState = new TerminalPromptState();
onAppEvent((event) => terminalPromptState.follow(event));
