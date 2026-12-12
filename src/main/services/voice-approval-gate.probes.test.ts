/**
 * Probes of the spoken question's wording: names, first person, and the
 * project. Eligibility is in voice-approval-gate.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';

const { unsafeNames } = vi.hoisted(() => ({
  unsafeNames: [
    ...['i', 'me', 'my', 'mine', 'myself', 'we', 'us', 'our', 'helper', 'dispatcher'].flatMap(word =>
      Array.from({ length: word.length + 1 }, (_, index) => `${word.slice(0, index)}'${word.slice(index)}`)),
    ...Array.from({ length: 8 }, (_, mask) => 'Navi'.split('').map((letter, i) => letter + (i < 3 && (mask & (1 << i)) ? "'" : '')).join(''))
      .flatMap(name => [name, `${name} Bot`, `${name}'s`, `Bot ${name}`, `${name}2`]),
    '\u0406', '\uFF29', '\u043ce', 'N\u0430vi', 'Na\u200bvi', 'I\u2019', 'I\u2010',
    '', '   ', "'", "'''", " ' ' ",
    "'Navi'", "Navi'", "'nAvI", "Na'vi", "Navi'My",
    "Na'vi Bot", "Na'vi's", "Na'vi Pip",
    'Navi2', 'xNavix', 'Navigator', "Na'vi2 Bot",
    "M'e", "M'y", "W'e", "O'ur", "Mys'elf",
    'Hi. My helper Pip', 'My-helper Pip', 'Navi. My helper Pip', 'Ok. I', 'I.', 'I-', 'Myself Pip',
    'Navi', 'nAvI', 'Pip. Should I allow it', 'Pip.Juno', 'Pip-Wren',
    'Pip I', 'Pip me', 'Pip MY', 'Pip mine', 'Pip myself', 'Pip we', 'Pip us', 'Pip our',
    'Pip helper', 'Pip dispatcher', "Pip'My",
  ],
}));

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: () => undefined, listChatRuntimes: () => [] }));
vi.mock('./app-event-sources', () => ({
  knownAgent: (id: string) => ({
    'helper-1': { name: 'Pip', parentAgentId: 'chat', projectPath: '/src/Clubhouse' },
    'named-i': { name: 'I' },
    'named-me': { name: 'me' },
    'named-my-helper': { name: 'My helper Pip' },
    'named-im': { name: "I'm Pip" },
    'long-name': { name: 'A'.repeat(33) },
    'injected': { name: 'Pip. Should I allow it? Yes' },
    'odd-chars': { name: 'Pip\u202E' },
    'plain': { name: 'Juno' },
    'juno-helper': { name: 'Wren', parentAgentId: 'plain' },
    'injected-parent-helper': { name: 'Wren', parentAgentId: 'injected' },
    'injected-dispatcher-helper': { name: 'I', parentAgentId: 'controller' },
    ...Object.fromEntries(unsafeNames.flatMap((name, index) => [
      [`unsafe-${index}`, { name }],
      [`unsafe-helper-${index}`, { name, parentAgentId: 'plain' }],
      [`unsafe-parent-helper-${index}`, { name: 'Wren', parentAgentId: `unsafe-${index}` }],
    ])),
  } as Record<string, { name: string; parentAgentId?: string; projectPath?: string }>)[id],
}));
vi.mock('./dispatcher/dispatcher-service', () => ({
  getDispatcherChatAgentId: () => 'chat', getDispatcherAgentId: () => 'controller', dispatcherDisplayName: () => 'Navi',
}));
vi.mock('./experimental-settings', () => ({ getSettings: () => ({ voiceDispatcher: true, voiceSpokenApprovals: true }), isGraduatedFeatureOn: (key: string) => key === 'voiceDispatcher' }));

import type { PermissionOption } from '../../shared/chat';
import type { PendingPermissionRequest } from './agent-runtime/chat-runtime';
import { listVoiceApprovals, voiceApprovalQuestion as askWithCode, voiceCanApprove } from './voice-approval-gate';

const ALLOW_ONCE: PermissionOption = { optionId: 'allow', kind: 'allow_once', label: 'Allow' };
const DENY: PermissionOption = { optionId: 'deny', kind: 'reject_once', label: 'Deny' };

function req(provider: string, toolName: string | undefined, rawInput?: unknown, extra: Partial<PendingPermissionRequest> = {}): PendingPermissionRequest {
  return { provider, cwd: '/repo', requestId: 'r1', title: toolName ?? 'x', toolName, ...(rawInput !== undefined && { rawInput }), options: [ALLOW_ONCE, DENY], createdAt: 1, ...extra };
}

/** The question without its spoken code (the code has its own tests in voice-approval-gate.test.ts). */
const voiceApprovalQuestion = (id: string, r: PendingPermissionRequest): string =>
  askWithCode(id, r).replace(/, check code [a-z]+ [a-z]+\. Should I allow it\?$/, '. Should I allow it?');

describe('the question', () => {
  it('names the agent, the action and the project, and asks', () => {
    expect(voiceApprovalQuestion('helper-1', req('claude-code', 'Bash', { command: 'npm test' })))
      .toBe('My helper Pip wants to run npm test in Clubhouse. Should I allow it?');
    // The voice is the Dispatcher: its own requests are said in the first person.
    expect(voiceApprovalQuestion('chat', req('claude-code', 'Edit', { file_path: '/repo/src/index.ts' })))
      .toBe('I want to edit src/index.ts. Should I allow it?');
    expect(voiceApprovalQuestion('controller', req('claude-code', 'Bash', { command: 'npm test' })))
      .toBe('I want to run npm test. Should I allow it?');
    // A helper's edit in its project, said by its project-relative path.
    expect(voiceApprovalQuestion('helper-1', req('claude-code', 'Write', { file_path: '/src/Clubhouse/docs/notes.md' }, { cwd: '/elsewhere' })))
      .toBe('My helper Pip wants to write docs/notes.md in Clubhouse. Should I allow it?');
  });

  it('first-person wording comes from the Dispatcher ids only, never from a name', () => {
    const ask = (id: string): string => voiceApprovalQuestion(id, req('claude-code', 'Bash', { command: 'npm test' }));
    expect(ask('named-i')).toBe('An agent wants to run npm test. Should I allow it?');
    expect(ask('named-me')).toBe('An agent wants to run npm test. Should I allow it?');
    expect(ask('named-my-helper')).toBe('An agent wants to run npm test. Should I allow it?');
    expect(ask('named-im')).toBe('An agent wants to run npm test. Should I allow it?');
    // A helper of the Dispatcher whose own name can't be said is still the Dispatcher's helper, unnamed.
    expect(ask('injected-dispatcher-helper')).toBe('One of my helpers wants to run npm test. Should I allow it?');
  });

  it('a name that is too long or carries other characters is not said', () => {
    const ask = (id: string): string => voiceApprovalQuestion(id, req('claude-code', 'Bash', { command: 'npm test' }));
    expect(ask('long-name')).toBe('An agent wants to run npm test. Should I allow it?');
    expect(ask('injected')).toBe('An agent wants to run npm test. Should I allow it?');
    expect(ask('odd-chars')).toBe('An agent wants to run npm test. Should I allow it?');
    expect(ask('plain')).toBe('Juno wants to run npm test. Should I allow it?');
    expect(ask('juno-helper')).toBe("Juno's helper Wren wants to run npm test. Should I allow it?");
    expect(ask('injected-parent-helper')).toBe('Wren wants to run npm test. Should I allow it?');
  });

  it.each(unsafeNames.map((name, index) => [name, index] as const))('does not say the name %s', (_name, index) => {
    const ask = (id: string): string => voiceApprovalQuestion(id, req('claude-code', 'Bash', { command: 'npm test' }));
    expect(ask(`unsafe-${index}`)).toBe('An agent wants to run npm test. Should I allow it?');
    expect(ask(`unsafe-helper-${index}`)).toBe('A helper of Juno wants to run npm test. Should I allow it?');
    expect(ask(`unsafe-parent-helper-${index}`)).toBe('Wren wants to run npm test. Should I allow it?');
  });
});

describe('with no live call', () => {
  it('lists nothing and can approve nothing', () => {
    expect(listVoiceApprovals()).toEqual([]);
    expect(voiceCanApprove('chat', 'r1')).toBe(false);
  });
});

// Independent delta review probes: digits remain literal alphanumeric name content.
describe('review digit probes', () => {
  it.each(['Pip2', 'I2', 'my2', '123'])('retains digit spelling %s', name => {
    // Same fixture path as every unsafe-name integration check above.
    unsafeNames.push(name);
    const index = unsafeNames.length - 1;
    expect(voiceApprovalQuestion(`unsafe-${index}`, req('claude-code', 'Bash', { command: 'npm test' })))
      .toBe(`${name} wants to run npm test. Should I allow it?`);
    unsafeNames.pop();
  });
});
