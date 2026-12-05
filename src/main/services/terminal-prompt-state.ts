import { ANTIGRAVITY_PROVIDER_ID, antigravityHooksSupported } from '../../shared/providers/antigravity';
import type { AgentDetailedStatus, TerminalPrompt, TerminalPromptKind } from '../../shared/types';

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

const isRule = (line: string) => /^─{10,}$/.test(line);

/**
 * Idle or Working, for agy where it has no hooks (#4634). Both need its prompt
 * box (a line starting ">" between two rules). Working is its "esc to cancel"
 * hint, which agy's changelog says it shows during a turn. Idle is the "? for
 * shortcuts" line under the box. Anything else is unknown.
 */
export function recognizeTerminalActivity(provider: string, screen: string): TerminalActivity | undefined {
  if (provider !== ANTIGRAVITY_PROVIDER_ID) return undefined;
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
const readsScreen = (provider: string) => provider !== ANTIGRAVITY_PROVIDER_ID || !antigravityHooksSupported();

/** No input delivery or approval resolution: this module only tracks visibility. */
export class TerminalPromptState {
  private readonly prompts = new Map<string, AgentDetailedStatus>();
  /** The Idle or Working last read from a screen, and when it was reported. */
  private readonly activity = new Map<string, { state: TerminalActivity; at: number }>();

  /** A new status to report: a prompt (with `terminalPrompt`), or Idle or Working. */
  observe(agentId: string, provider: string, screen: string): AgentDetailedStatus | undefined {
    if (!readsScreen(provider)) return undefined;
    const prompt = recognizeTerminalPrompt(provider, screen);
    if (!prompt) return this.observeActivity(agentId, recognizeTerminalActivity(provider, screen));
    if (this.get(agentId)?.terminalPrompt?.kind === prompt.kind) return undefined;
    return this.set(agentId, prompt);
  }

  // The prompt box is back, so a prompt that was waiting is over.
  private observeActivity(agentId: string, state: TerminalActivity | undefined): AgentDetailedStatus | undefined {
    if (!state) return undefined;
    const now = Date.now();
    const last = this.activity.get(agentId);
    if (last?.state === state && (state === 'idle' || now - last.at < WORKING_REFRESH_MS)) return undefined;
    this.prompts.delete(agentId);
    this.activity.set(agentId, { state, at: now });
    return { state, message: state === 'working' ? 'Working' : 'Idle', timestamp: now };
  }

  hookTimedOut(agentId: string): AgentDetailedStatus {
    return this.set(agentId, { state: 'waiting_input', kind: 'permission', label: LABELS.permission });
  }

  private set(agentId: string, prompt: TerminalPrompt): AgentDetailedStatus {
    const status: AgentDetailedStatus = {
      state: 'waiting_input', message: prompt.label, terminalPrompt: prompt, timestamp: Date.now(),
    };
    this.prompts.set(agentId, status);
    this.activity.delete(agentId);
    return status;
  }

  get(agentId: string): AgentDetailedStatus | undefined { return this.prompts.get(agentId); }

  // Absence of a screen match, elapsed time and input bytes are not proof that a
  // prompt was answered. Resumed tool execution, a new approval, exit, or for a
  // CLI without hooks its prompt box coming back clears it.
  clear(agentId: string): void {
    this.prompts.delete(agentId);
    this.activity.delete(agentId);
  }
}

export const terminalPromptState = new TerminalPromptState();
