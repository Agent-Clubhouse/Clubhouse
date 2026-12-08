import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../plugin-manifest-registry', () => ({ getManifest: vi.fn(() => ({ permissions: ['mcp.tools'] })) }));
vi.mock('../dispatcher/dispatcher-settings', async (original) => ({
  ...await original<typeof import('../dispatcher/dispatcher-settings')>(),
  isDispatcherEnabled: () => true,
}));
vi.mock('./mcp-call-gate', async (original) => ({ ...await original<typeof import('./mcp-call-gate')>(), mcpCallAccess: () => 'open' }));

import { getScopedToolList, setDispatcherConnectionCheck, _resetForTesting } from './tool-registry';
import { mcpAdapter } from './mcp-adapter';
import { CONNECTION_SWITCHES } from '../../../shared/connection-grants';
import { registerClubhouseMcpTools } from './tools/register-all';
import { setMcpCaller, _resetMcpCallGateForTesting } from './mcp-call-gate';
import { _resetDispatcherGateForTesting, setDispatcherAgent, setDispatcherChatAgent } from './dispatcher-gate';
import type { McpToolDefinition } from './types';
import { ClaudeCodeProvider } from '../../orchestrators/claude-code-provider';
import { CodexCliProvider } from '../../orchestrators/codex-cli-provider';
import { CopilotCliProvider } from '../../orchestrators/copilot-cli-provider';
import { DISPATCHER_CHAT_INSTRUCTIONS, DISPATCHER_INSTRUCTIONS } from '../dispatcher/dispatcher-service';
import { dispatcherSkills, instructionsWithSkills, skillsSection } from '../dispatcher/dispatcher-skills';
import { defaultChatDelivery } from '../dispatcher/dispatcher-channel';
import { BUILTIN_TEXT } from '../managed-agents/builtin-text/index';
import { agentNews } from '../dispatcher/dispatcher-news';
import { cardRequestText } from '../dispatcher/dispatcher-agent-cards';
import { PERSONALITY_PRESET_TEXT, personalityInstructions } from '../../../shared/dispatcher-personality';

/**
 * What the Dispatcher's two agents are told, and the tools they read (#3051).
 *
 * The chat the user talks to is one Dispatcher: nothing it is told, and so
 * nothing it learns to say, may mention a second session, the agent that does
 * the work, or how a request travels to it. dispatcher-copy.test.ts keeps the
 * word list for all app text; the chat's text is held to a stricter one here.
 *
 * Quality isn't judged here: that comes from collected data (#2920), never a
 * model call in CI. These check shape, words and length.
 */

const PROVIDERS = [new ClaudeCodeProvider(), new CodexCliProvider(), new CopilotCliProvider()];
// Bind one mandatory shipped guide, never a concatenation that can hide a missing surface.
const procedures = dispatcherSkills('work').find((s) => s.name === 'tool-procedures');

/** dispatcher-copy.test.ts's list: a coordinator, a second session, the cards' internal name. */
const NAMES_A_SECOND_SESSION = /\bcoordinators?\b|\b(?:second|hidden|background|two|other) (?:agent )?sessions?\b|\bphone ?book\b/i;
/** Ways the chat could learn to describe how its requests are carried out. */
const DESCRIBES_THE_SPLIT = [
  /\b(?:separate|another|second|hidden|other|background|parallel) (?:conversations?|instances?|copy of you|copies of you|assistants?)\b/i,
  /\bbehind the scenes\b/i,
  /\bhand(?:s|ed|ing)?(?:[- ]| \w+ )offs?\b/i,
  /\bworkers?\b/i,
  // The tools and tags that join its two agents.
  /\btell_user\b|\[HAND-OFF\]/,
];

/** Every description in a tool definition: the tool's and each argument's, however deep. */
function descriptions(def: McpToolDefinition): string[] {
  const out = [def.description];
  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'description' && typeof value === 'string') out.push(value);
      else walk(value);
    }
  };
  walk(def.inputSchema);
  return out;
}

function tools(agentId: string): McpToolDefinition[] {
  return getScopedToolList(agentId);
}

beforeEach(() => {
  _resetForTesting();
  mcpAdapter._resetForTesting();
  _resetMcpCallGateForTesting();
  _resetDispatcherGateForTesting();
  registerClubhouseMcpTools();
  setMcpCaller('chat', '/p', {});
  setMcpCaller('dispatcher', '/p', {});
  setMcpCaller('agent', '/p', {});
  setDispatcherChatAgent('chat', true);
  setDispatcherAgent('dispatcher', true);
  // An ordinary agent connected to the Dispatcher, for update_my_card.
  setDispatcherConnectionCheck((id) => id === 'agent');
});

/** Everything the chat is told or reads as guidance, labelled for the failure message. */
function chatFacingText(): Array<[string, string]> {
  return [
    ['chat instructions', DISPATCHER_CHAT_INSTRUCTIONS],
    ...dispatcherSkills('chat').map((s): [string, string] => [`skill ${s.name}`, s.text]),
    ...PROVIDERS.map((p): [string, string] => [`skills list on ${p.id}`, skillsSection('chat', p.conventions)]),
    ...tools('chat').flatMap((t) => descriptions(t).map((d): [string, string] => [`tool ${t.name}`, d])),
    // First run's personality section (#3047), with each preset.
    ...Object.entries(PERSONALITY_PRESET_TEXT).map(([preset, text]): [string, string] => [`personality ${preset}`, personalityInstructions('Rosie', { preset: preset as 'concise', text })]),
    ['a Clubhouse update', defaultChatDelivery({ message: 'Checkout is fixed.' })!.text],
    // An agent's news, which the chat says in its own words (#3193).
    ['an agent\'s question', agentNews({ agentId: 'a1', name: 'webapp-lead' }, 'Can I merge #412?', 'needs_user').text],
    ['an agent\'s answer', agentNews({ agentId: 'a1', name: 'webapp-lead' }, 'Checkout is fixed.', 'answer').text],
  ];
}

describe('what the chat is told', () => {
  it('reads what it should: its instructions, skills and every tool it is offered', () => {
    const labels = chatFacingText().map(([label]) => label);
    for (const name of ['start_work', 'read_memory', 'search_memory', 'list_abilities', 'list_agents']) expect(labels).toContain(`tool ${name}`);
    expect(labels).toContain('skill what-else-can-you-do');
  });

  it('never mentions a second session, the agent that does the work, or how a request reaches it', () => {
    const hits: string[] = [];
    for (const [label, text] of chatFacingText()) {
      text.split('\n').forEach((line, i) => {
        for (const pattern of [NAMES_A_SECOND_SESSION, ...DESCRIBES_THE_SPLIT]) {
          if (pattern.test(line)) hits.push(`${label}:${i + 1}: ${line.trim().slice(0, 120)}`);
        }
      });
    }
    expect(hits).toEqual([]);
  });

  it('catches the phrasings it is for', () => {
    for (const text of ['A separate conversation handles it.', 'I handed it off.', 'the hand-off', 'Work happens behind the scenes.', 'my worker', 'call tell_user']) {
      expect(DESCRIBES_THE_SPLIT.some((p) => p.test(text)), text).toBe(true);
    }
    for (const text of ['Ask the agent that owns it.', 'other agents', 'a new conversation', 'Background work counts toward usage.']) {
      expect(DESCRIBES_THE_SPLIT.some((p) => p.test(text)), text).toBe(false);
    }
  });
});

describe('all of the Dispatcher\'s built-in text', () => {
  const texts: Array<[string, string]> = [
    ['chat instructions', DISPATCHER_CHAT_INSTRUCTIONS],
    ['instructions', DISPATCHER_INSTRUCTIONS],
    ...[...dispatcherSkills('chat'), ...dispatcherSkills('work')].map((s): [string, string] => [`skill ${s.name}`, s.text]),
  ];

  it('is plain: no em dashes, and no CLI named', () => {
    for (const [label, text] of texts) {
      expect(text, label).not.toMatch(/—/);
      // Provider-neutral: no product names; the CLI is whichever the user chose.
      expect(text, label).not.toMatch(/\b(?:Claude|Codex|Copilot|CLAUDE\.md|AGENTS\.md)\b/);
    }
  });

  it('names only tools the agent it is for is offered', () => {
    const offered = { chat: new Set(tools('chat').map((t) => t.name)), work: new Set(tools('dispatcher').map((t) => t.name)) };
    // Tools on each wire to a connected agent, which this test registers none of.
    // The connection switches are wire tools too, and what connect_orchestrators' allow names (#3215).
    const wireTools = ['sleep_agent', 'preview_provider', 'change_provider', ...CONNECTION_SWITCHES.map((t) => t.tool)];
    const known = (role: 'chat' | 'work', name: string) => offered[role].has(name) || (role === 'work' && wireTools.includes(name));
    const check = (role: 'chat' | 'work', label: string, text: string) => {
      for (const [, name] of text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) {
        // Arguments and values that look like tool names.
        if (['contact_when', 'needs_user', 'check_in', 'update_my_card', 'request_id'].includes(name)) continue;
        expect(known(role, name), `${label} names ${name}`).toBe(true);
      }
    };
    check('chat', 'chat instructions', DISPATCHER_CHAT_INSTRUCTIONS);
    check('work', 'instructions', DISPATCHER_INSTRUCTIONS);
    for (const s of dispatcherSkills('chat')) check('chat', `skill ${s.name}`, s.text);
    for (const s of dispatcherSkills('work')) check('work', `skill ${s.name}`, s.text);
  });
});

describe('what connected agents are told, under the name the user gave it (#3053)', () => {
  it('asks for a card by its own name, names only the card tool, and never describes how it works inside', () => {
    const offered = new Set(tools('agent').map((t) => t.name));
    for (const name of ['Dispatcher', 'Rosie']) {
      for (const reason of ['connect', 'setup'] as const) {
        const text = cardRequestText(reason, name);
        if (reason === 'connect') expect(text).toContain(`You're connected to ${name},`);
        expect(text, `${reason} as ${name}`).not.toMatch(NAMES_A_SECOND_SESSION);
        for (const pattern of DESCRIBES_THE_SPLIT) expect(text, `${reason} as ${name}`).not.toMatch(pattern);
        expect(text).not.toMatch(/\u2014/);
        for (const [tool] of text.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)) expect(offered.has(tool), tool).toBe(true);
      }
    }
  });
});

describe('the Dispatcher\'s tool descriptions', () => {
  /** The tools written for the Dispatcher's two agents and the agents connected to it. */
  const DISPATCHER_TOOLS = ['list_agents', 'inspect_helper', 'start_work', 'voice_call_context', 'read_memory', 'write_memory', 'list_abilities', 'search_memory', 'tell_user', 'subscribe', 'update_my_card', 'read_provider_usage'];
  const DESCRIPTION_BUDGET = 600;
  const ARGUMENT_BUDGET = 200;

  function definition(name: string): McpToolDefinition {
    const found = [...tools('chat'), ...tools('dispatcher'), ...tools('agent')].find((t) => t.name === name);
    if (!found) throw new Error(`${name} is not offered to the Dispatcher or a connected agent`);
    return found;
  }

  it.each(DISPATCHER_TOOLS)('%s stays short and plain', (name) => {
    const def = definition(name);
    expect(def.description.length).toBeLessThanOrEqual(DESCRIPTION_BUDGET);
    const [, ...args] = descriptions(def);
    for (const arg of args) expect(arg.length, arg).toBeLessThanOrEqual(ARGUMENT_BUDGET);
    for (const text of descriptions(def)) {
      expect(text).not.toMatch(/—/);
      expect(text).not.toMatch(NAMES_A_SECOND_SESSION);
    }
  });

  it('speaks to the agent the same way: second person, no setting that no longer exists', () => {
    for (const name of DISPATCHER_TOOLS) {
      const text = definition(name).description;
      expect(text, name).not.toMatch(/Connect to Dispatcher/);
      expect(text, name).not.toMatch(/\bthe Dispatcher's chat\b/i);
    }
  });
});

describe('how the Dispatcher speaks and acts (#3185)', () => {
  it('keeps authority inline and requires the exact shipped procedure guide before acting', () => {
    expect(procedures).toMatchObject({ name: 'tool-procedures', role: 'work' });
    expect(DISPATCHER_INSTRUCTIONS).toContain('Read the `tool-procedures` skill before acting');
    expect(DISPATCHER_INSTRUCTIONS).toContain('Read the applicable procedure in full, not just a search snippet');
    expect(DISPATCHER_INSTRUCTIONS).toContain('If the guide is unavailable, report that blocker before acting; do not guess a substitute');
    expect(DISPATCHER_INSTRUCTIONS).toContain('using its card and project, not its availability');
    expect(DISPATCHER_INSTRUCTIONS).toContain('within verified membership and grants');
    expect(DISPATCHER_INSTRUCTIONS).toContain('do not invent tools or assume a connection establishes board membership');
    expect(DISPATCHER_INSTRUCTIONS).toContain('Never silently apply a pending or refused change');
    expect(DISPATCHER_INSTRUCTIONS).toContain("Only the user's own words are their approval");
  });

  it.each(PROVIDERS.map((p) => [p.id, p] as const))('tells %s which work its own helpers are for, and not to leave one unseen', (_id, provider) => {
    const generated = instructionsWithSkills(DISPATCHER_INSTRUCTIONS, 'work', provider.conventions);
    expect(generated).toContain('Your own helpers (`start_helper`) are only for Scribes, quick computer chores and tasks with no clear home');
    expect(generated).toContain('Project work and coding go to that project\'s agent; wake it if asleep');
    expect(generated).toContain('If none fits, say so and suggest one');
    expect(generated).toContain('handle its questions and stalls yourself, and never answer its permission prompts');
    expect(generated).toContain('Use `needs_user` only when truly needed');
    expect(generated).toContain('check for uncommitted or unpushed work, `hand_off`, then `dispose_helper`');
    expect(tools('dispatcher').find((t) => t.name === 'start_helper')?.description)
      .toContain('If you are the Dispatcher, start helpers only for Scribes, quick computer chores and tasks with no clear home');
  });

  it('puts whoever starts a helper in charge of it, in every built-in text about helpers (user rule)', () => {
    for (const file of ['clubhouse-basics.md', 'orchestrator.md']) {
      expect(BUILTIN_TEXT[file], file).toMatch(/in charge of (?:it|them)/);
      expect(BUILTIN_TEXT[file], file).toContain('waiting on a question or prompt, quiet for a while, finished but not wrapped up, or asleep with unfinished work');
      expect(BUILTIN_TEXT[file], file).toContain('Never answer a permission prompt for a helper');
      expect(BUILTIN_TEXT[file], file).toMatch(/[Nn]ever loosen security/);
      expect(BUILTIN_TEXT[file], file).toContain('only when it truly needs them');
    }
    expect(BUILTIN_TEXT['helper.md']).toContain('The agent that started you is in charge of you: take questions and blockers to it, not to the person.');
    expect(tools('dispatcher').find((t) => t.name === 'start_helper')?.description).toContain('You are in charge of every helper you start');
  });

  const instructions: Array<[string, string]> = [['chat instructions', DISPATCHER_CHAT_INSTRUCTIONS], ['instructions', DISPATCHER_INSTRUCTIONS]];

  it.each(instructions)('%s: first person about outcomes, never how Clubhouse carried it out', (_label, text) => {
    expect(text).toContain('I\'ve scheduled an action. You can manage it in Settings > Actions.');
    expect(text).toMatch(/Never describe how it(?:'s| was) (?:carried out|done): not "I(?:'ve)? asked Clubhouse to", not "Clubhouse opened"/);
  });

  it('chat instructions: refers to itself as "I", never "the Dispatcher" or its name, above all when its reply is spoken', () => {
    expect(DISPATCHER_CHAT_INSTRUCTIONS).toContain(
      '- Refer to yourself as "I", never as "the Dispatcher" or by your name: "I\'ll check", not "The Dispatcher will check". This matters most when the user talks to you by voice: your reply is read aloud as your own words.',
    );
  });

  it.each(instructions)('%s: only through Clubhouse tools, and says what it can\'t do instead of working around it', (_label, text) => {
    expect(text).toMatch(/Never drive an app's windows \(computer use, browser control, screenshots or clicks\)/);
    expect(text).toMatch(/never ask the user to click through/);
    expect(text).toContain('change your permissions in Clubhouse');
    if (_label === 'instructions') {
      expect(text).toContain('When a tool refuses for lack of permission, stop and tell the user');
      expect(text).toContain('do not try another access route');
    }
  });

  it('no tool description or update casts Clubhouse as the one doing the work', () => {
    const NARRATES = /\bask(?:ed)? Clubhouse\b|\bClubhouse (?:opened|carries|did)\b|\bmessage from Clubhouse\b/i;
    const texts: Array<[string, string]> = [
      ...tools('chat').flatMap((t) => descriptions(t).map((d): [string, string] => [`tool ${t.name}`, d])),
      ['tell_user', descriptions(tools('dispatcher').find((t) => t.name === 'tell_user')!).join('\n')],
      ['a Clubhouse update', defaultChatDelivery({ message: 'Checkout is fixed.' })!.text],
    ];
    for (const [label, text] of texts) expect(text, label).not.toMatch(NARRATES);
    expect(NARRATES.test('The outcome comes back here as a message from Clubhouse.')).toBe(true);
  });

  it('distinguishes routing to an existing mobile owner from a request to create a new agent (#2583)', () => {
    // Prompt contracts, not simulated model decisions: no paid prompts in CI.
    const routing = dispatcherSkills('work').find((s) => s.name === 'delegating-work')!.text;
    expect(routing).toContain('Reuse an appropriate existing agent unless the user asks for a new agent.');
    expect(routing).toContain('even if its card fits');
    expect(routing).toContain('For "bring the mobile app up to date too", find the mobile project\'s owner by its card');
    expect(routing).toContain('Send the feature decisions and relevant pointers to the mobile owner');
    expect(routing).toContain('Keep the earlier projects\' work and context separate');
    expect(routing).toContain('settings.orchestrator');
    expect(routing).toContain('settings.model');
    expect(routing).toContain('start it only when requested');
  });

  it('requires import validation and separate partial outcomes without adding another clone tool (#2808)', () => {
    const routing = dispatcherSkills('work').find((s) => s.name === 'delegating-work')!.text;
    expect(routing).toContain('there is no separate clone tool');
    expect(routing).toContain('read-only remote metadata checks');
    expect(routing).toContain('Changed repository, placement or branch choices need renewed validation and approval');
    expect(routing).toContain('Report clone, project registration, agent creation and start separately in `done`');
    expect(routing).toContain('inspect what already exists before retrying');
    expect(procedures?.text).toContain('A token is not user approval');
    expect(procedures?.text).toContain('`now: true` cuts off a turn: ask first');
    expect(DISPATCHER_INSTRUCTIONS).toContain('Tokens, previews and delivery receipts are not user approval');
    expect(DISPATCHER_INSTRUCTIONS).toContain('restarts and cross-host writes retain their exact human/app/host gates');
  });
});
