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

/** No input delivery or approval resolution: this module only tracks visibility. */
export class TerminalPromptState {
  private readonly prompts = new Map<string, AgentDetailedStatus>();

  observe(agentId: string, provider: string, screen: string): AgentDetailedStatus | undefined {
    const prompt = recognizeTerminalPrompt(provider, screen);
    if (!prompt || this.get(agentId)?.terminalPrompt?.kind === prompt.kind) return undefined;
    return this.set(agentId, prompt);
  }

  hookTimedOut(agentId: string): AgentDetailedStatus {
    return this.set(agentId, { state: 'waiting_input', kind: 'permission', label: LABELS.permission });
  }

  private set(agentId: string, prompt: TerminalPrompt): AgentDetailedStatus {
    const status: AgentDetailedStatus = {
      state: 'waiting_input', message: prompt.label, terminalPrompt: prompt, timestamp: Date.now(),
    };
    this.prompts.set(agentId, status);
    return status;
  }

  get(agentId: string): AgentDetailedStatus | undefined { return this.prompts.get(agentId); }

  // Absence of a screen match, elapsed time and input bytes are not proof that
  // a prompt was answered. Only resumed tool execution/new approval or exit clears it.
  clear(agentId: string): void { this.prompts.delete(agentId); }
}

export const terminalPromptState = new TerminalPromptState();
