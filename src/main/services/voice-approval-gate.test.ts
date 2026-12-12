/**
 * What voice may answer: any agent permission prompt the CLI raised, whatever
 * it does, when it offers allow_once and can be read back in full. The rest
 * falls back to tap for a read-back limit or an unsupported contract, never
 * for what the request would do. The full answer path runs in
 * voice/voice-full-stack.test.ts; binding and settlement in
 * voice-approval-gate.binding.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { unsafeNames, safeNames, dispatcher, savedFlags } = vi.hoisted(() => ({
  savedFlags: { voiceDispatcher: true, voiceSpokenApprovals: true } as Record<string, boolean>,
  dispatcher: { name: 'Navi' },
  safeNames: ['Pip2', 'I2', 'my2', '123', "O'Brien", 'Piper', 'Myra', 'Usher', 'PipPrimeX', 'Robot', 'Vincent'],
  unsafeNames: [
    '\u0406', '\uFF29', '\u043ce', 'N\u0430vi', 'Na\u200bvi', 'I\u2019', 'I\u2010',
    '', '   ', "'", "'''", " ' ' ",
    "'Navi'", "Navi'", "'nAvI", "Na'vi", "Navi'My", "Navi's", 'Navi Bot', 'Bot NAVI',
    "Na'vi Bot", "Na'vi's", 'N.a.v.i', 'xNavix', 'Navigator', 'Navi2',
    "M'e", "M'y", "W'e", "O'ur", "Mys'elf", "M'ine", "U's", "H'el'per", "Dis'patcher", "Pip O'ur",
    'Hi. My helper Pip', 'My-helper Pip', 'Navi. My helper Pip', 'Ok. I', 'I.', 'I-', 'Myself Pip',
    'Navi', 'nAvI', 'Pip. Should I allow it', 'Pip.Juno', 'Pip-Wren',
    'Pip I', 'Pip me', 'Pip MY', 'Pip mine', 'Pip myself', 'Pip we', 'Pip us', 'Pip our',
    'Pip helper', 'Pip dispatcher', "Pip'My",
  ],
}));

const { appLog } = vi.hoisted(() => ({ appLog: vi.fn() }));
vi.mock('./log-service', () => ({ appLog }));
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
    ...Object.fromEntries(safeNames.map((name, index) => [`safe-${index}`, { name }])),
  } as Record<string, { name: string; parentAgentId?: string; projectPath?: string }>)[id],
}));
vi.mock('./dispatcher/dispatcher-service', () => ({
  getDispatcherChatAgentId: () => 'chat', getDispatcherAgentId: () => 'controller', dispatcherDisplayName: () => dispatcher.name,
}));
vi.mock('./experimental-settings', () => ({ getSettings: () => ({ ...savedFlags }), isGraduatedFeatureOn: (key: string) => key === 'voiceDispatcher' }));

import type { PermissionOption } from '../../shared/chat';
import type { PendingPermissionRequest } from './agent-runtime/chat-runtime';
import {
  _resetVoiceApprovalCallsForTesting, approveByVoice, listVoiceApprovals, listVoiceTapNotices, openVoiceApprovalCall,
  voiceApprovalCode, voiceApprovalFingerprint, voiceApprovalKind, voiceApprovalQuestion, voiceCanApprove, voiceIneligibility,
} from './voice-approval-gate';

const ALLOW_ONCE: PermissionOption = { optionId: 'allow', kind: 'allow_once', label: 'Allow' };
const DENY: PermissionOption = { optionId: 'deny', kind: 'reject_once', label: 'Deny' };

function req(provider: string, toolName: string | undefined, rawInput?: unknown, extra: Partial<PendingPermissionRequest> = {}): PendingPermissionRequest {
  return { provider, cwd: '/repo', requestId: 'r1', title: toolName ?? 'x', toolName, ...(rawInput !== undefined && { rawInput }), options: [ALLOW_ONCE, DENY], createdAt: 1, ...extra };
}

const kindOf = (r: PendingPermissionRequest) => {
  const k = voiceApprovalKind(r);
  return 'kind' in k ? k.kind : 'tap';
};

describe('voiceApprovalKind: eligibility does not depend on what the request does', () => {
  it.each([
    ['a test run', req('claude-code', 'Bash', { command: 'npm test' }), 'command', 'npm test'],
    ['a build', req('claude-code', 'Bash', { command: 'npm run build' }), 'command', 'npm run build'],
    ['git status', req('claude-code', 'Bash', { command: 'git status' }), 'command', 'git status'],
    ['git push', req('claude-code', 'Bash', { command: 'git push origin main' }), 'command', 'git push origin main'],
    ['npm publish', req('claude-code', 'Bash', { command: 'npm publish' }), 'command', 'npm publish'],
    ['a deletion', req('claude-code', 'Bash', { command: 'rm -rf build' }), 'command', 'rm -rf build'],
    ['a project script', req('claude-code', 'Bash', { command: './scripts/release.sh' }), 'command', './scripts/release.sh'],
    ['a network call', req('claude-code', 'Bash', { command: 'curl https://example.com' }), 'command', 'curl https://example.com'],
    ['a whole-directory argument', req('claude-code', 'Bash', { command: 'git add .' }), 'command', 'git add .'],
    ['a parent-directory argument', req('claude-code', 'Bash', { command: 'ls ../other' }), 'command', 'ls ../other'],
    // Everything that changes what is agreed to is said: outside the sandbox, in the background, and why the CLI asked.
    ['Bash outside the sandbox', req('claude-code', 'Bash', { command: 'npm test', dangerouslyDisableSandbox: true }), 'command', 'npm test outside the sandbox'],
    ['a sandbox override reason', req('claude-code', 'Bash', { command: 'npm test' }, { reason: { summary: 'needs the network', type: 'sandboxOverride' } }), 'command', 'npm test outside the sandbox, reason: needs the network'],
    ['a check kept in full access', req('claude-code', 'Bash', { command: 'npm test' }, { reason: { summary: 'kept in full access', keptInFullAccess: true } }), 'command', 'npm test, reason: kept in full access'],
    ['a reason with its detail', req('claude-code', 'Bash', { command: 'npm test' }, { reason: { summary: 'writes outside', detail: 'to /tmp/out' } }), 'command', 'npm test, reason: writes outside, to /tmp/out'],
    ['Bash in the background, with its own note and timeout', req('claude-code', 'Bash', { command: 'npm test', run_in_background: true, description: 'Run the tests', timeout: 1000 }), 'command', 'npm test in the background'],
    ['a Codex command with its reason', req('codex-cli', 'commandExecution', { command: 'npm test', kind: 'command', reason: 'needs to write the cache', threadId: 't', turnId: 'u', itemId: 'i', startedAtMs: 1 }), 'command', 'npm test, reason: needs to write the cache'],
    ['a Codex command', req('codex-cli', 'commandExecution', { command: 'git diff', kind: 'command', cwd: '/repo', environmentId: null }), 'command', 'git diff'],
    ['a Claude edit', req('claude-code', 'Edit', { file_path: '/repo/src/index.ts', old_string: 'a', new_string: 'b' }), 'edit', 'src/index.ts'],
    ['a Claude write by a relative path', req('claude-code', 'Write', { file_path: 'src/app.ts' }), 'edit', 'src/app.ts'],
    ['a dotfile edit', req('claude-code', 'Write', { file_path: '/repo/.env' }), 'edit', '.env'],
    ['an edit in .git', req('claude-code', 'Edit', { file_path: '/repo/.git/config' }), 'edit', '.git/config'],
    ['a MultiEdit on one file', req('claude-code', 'MultiEdit', { file_path: '/repo/a.ts', edits: [{ old_string: 'a', new_string: 'b' }] }), 'edit', 'a.ts'],
    // Any other tool: its name, its title, and every input it was given, said as key and value.
    ['a Clubhouse MCP tool', req('claude-code', 'mcp__clubhouse__dispose_helper', { helper: 'h' }), 'tool', 'mcp clubhouse dispose helper, with helper h'],
    ['a tool with no input', req('claude-code', 'mcp__clubhouse__list_agents', {}), 'tool', 'mcp clubhouse list agents'],
    ['a web fetch with its title', req('claude-code', 'WebFetch', { url: 'https://example.com' }, { title: 'Fetch https://example.com' }), 'tool', 'WebFetch: Fetch https://example.com, with url https://example.com'],
    ['a plan approval', req('claude-code', 'ExitPlanMode', { plan: 'x' }), 'tool', 'ExitPlanMode, with plan x'],
    ['Codex permissions, with its own allow-once option', req('codex-cli', 'permissions', { network: { enabled: true }, fileSystem: { write: ['/'] }, cwd: '/repo', environmentId: null }, {
      title: 'Allow network access', options: [{ optionId: 'grantForTurn', kind: 'allow_once', label: 'Allow for this turn' }, DENY],
    }), 'tool', 'permissions: Allow network access, with network enabled true, file System write /, cwd /repo, for this turn'],
    ['a Codex tool whose allow-once option is not a grant for the turn', req('codex-cli', 'mcpToolCall', { server: 'clubhouse' }, { title: 'clubhouse: list agents' }), 'tool', 'mcpToolCall: clubhouse: list agents, with server clubhouse'],
    ['a Codex MCP tool', req('codex-cli', 'mcpToolCall', { server: 'clubhouse', tool: 'dispose-helper' }, { title: 'clubhouse: dispose helper' }), 'tool', 'mcpToolCall: clubhouse: dispose helper, with server clubhouse, tool dispose-helper'],
    ['a Copilot shell', req('copilot-cli', 'shell', { command: 'npm test' }, { title: 'Run npm test' }), 'tool', 'shell: Run npm test, with command npm test'],
    ['an ACP execute', req('gemini', 'execute', { command: 'npm test' }, { title: 'npm test' }), 'tool', 'execute: npm test, with command npm test'],
  ])('%s is voice-answerable', (_name, r, kind, spoken) => {
    expect(voiceApprovalKind(r)).toEqual({ kind, spoken });
    expect(voiceIneligibility(true, r)).toBeNull();
  });

  it.each([
    // Read-back limits: what can't be said in full falls back to tap.
    ['a command with a Cyrillic homoglyph', req('claude-code', 'Bash', { command: 'npm t\u0435st' })],
    ['a command with a zero-width space', req('claude-code', 'Bash', { command: 'npm\u200Btest' })],
    ['a command with a bidi override', req('claude-code', 'Bash', { command: 'npm test \u202Egnp.x' })],
    ['a command with a no-break space', req('claude-code', 'Bash', { command: 'npm\u00A0test' })],
    ['a command with a tilde', req('claude-code', 'Bash', { command: 'ls ~' })],
    ['a command with substitution', req('claude-code', 'Bash', { command: 'echo $(whoami)' })],
    ['a command over 80 characters', req('claude-code', 'Bash', { command: `echo ${'x'.repeat(90)}` })],
    ['a command that is only symbols', req('claude-code', 'Bash', { command: '`|<>{}[]`' })],
    ['a command with a pipe', req('claude-code', 'Bash', { command: 'npm test | tee out.txt' })],
    ['a chained command', req('claude-code', 'Bash', { command: 'npm test && git push' })],
    ['a command with a redirect', req('claude-code', 'Bash', { command: 'ls > files.txt' })],
    ['a command with an underscore (dropped when spoken)', req('claude-code', 'Bash', { command: 'npm run test_unit' })],
    ['a command over two lines', req('claude-code', 'Bash', { command: 'npm test\nnpm run lint' })],
    // A synthetic key shape with no underscore, so the secret screening (not the character rule) refuses it.
    ['a command with a secret (redacted)', req('claude-code', 'Bash', { command: `aws configure ${'AKIA' + 'X'.repeat(16)}` })],
    ['a path that cannot be read out as it is', req('claude-code', 'Edit', { file_path: '/repo/src/[id].tsx' })],
    ['a MultiEdit naming a second file', req('claude-code', 'MultiEdit', { file_path: '/repo/a.ts', edits: [{ file_path: '/repo/b.ts', old_string: 'a', new_string: 'b' }] })],
    ['an edit naming both path keys', req('claude-code', 'NotebookEdit', { file_path: '/repo/a.ts', notebook_path: '/repo/b.ipynb' })],
    ['an edit naming no file', req('claude-code', 'Edit', {})],
    ['a tool whose title carries characters speech drops', req('claude-code', 'WebFetch', {}, { title: 'Fetch `x` <y>' })],
    ['a tool whose title is too long', req('claude-code', 'WebFetch', {}, { title: `Fetch ${'x'.repeat(90)}` })],
    ['a tool whose name is not speakable', req('claude-code', 'T\u0435st', {})],
    // Nothing the request carries goes unsaid: an input, reason or detail that can't be said is tap.
    ['Bash with an input the read-back does not cover', req('claude-code', 'Bash', { command: 'npm test', additionalPermissions: { network: true } })],
    ['a Codex command with an input the read-back does not cover', req('codex-cli', 'commandExecution', { command: 'npm test', kind: 'command', additionalPermissions: { network: { enabled: true } } })],
    ['a Codex command with a reason that cannot be said', req('codex-cli', 'commandExecution', { command: 'npm test', kind: 'command', reason: 'needs `sudo`' })],
    ['a reason that cannot be said', req('claude-code', 'Bash', { command: 'npm test' }, { reason: { summary: 'writes ~/.ssh' } })],
    ['a reason detail that cannot be said', req('claude-code', 'Edit', { file_path: '/repo/a.ts' }, { reason: { summary: 'outside', detail: 'x'.repeat(90) } })],
    ['a tool input that cannot be said (underscore)', req('claude-code', 'mcp__clubhouse__dispose_helper', { helper: 'durable_123' })],
    ['a tool input too long to say', req('claude-code', 'WebFetch', { url: 'https://example.com', prompt: 'summarise '.repeat(10) })],
    ['a tool input with objects in a list', req('claude-code', 'mcp__x__y', { items: [{ a: 1 }] })],
    // A secret-named input is never said, at any depth, even where the secret patterns (which need : or =) would miss it.
    ['a password input', req('claude-code', 'mcp__x__login', { password: 'fake-test-value' })],
    ['a token input', req('claude-code', 'mcp__x__login', { token: 'abc' })],
    ['an api key input', req('claude-code', 'mcp__x__login', { apiKey: 'k1' })],
    ['an authorization input', req('claude-code', 'mcp__x__login', { Authorization: 'x' })],
    ['a client secret input', req('claude-code', 'mcp__x__login', { client_secret: 'x' })],
    ['a token nested under auth', req('claude-code', 'mcp__x__login', { auth: { token: 'x' } })],
    ['a nested secret under a plain key', req('claude-code', 'mcp__x__login', { options: { cookie: 'x' } })],
    ['a well-known token format under a plain key', req('claude-code', 'mcp__x__y', { note: `sk-${'a'.repeat(20)}` })],
    // A comma inside a value would blur where one pair ends.
    ['a tool input value with a comma', req('claude-code', 'mcp__x__y', { name: 'a, b' })],
    ['a list item with a comma', req('claude-code', 'mcp__x__y', { names: ['a', 'b, c'] })],
    ['a tool input key with a comma', req('claude-code', 'mcp__x__y', { 'a, b': 'x' })],
    // A background flag that isn't a plain boolean can't be said as on or off.
    ['Bash with a background flag that is a string', req('claude-code', 'Bash', { command: 'npm test', run_in_background: 'true' })],
    // Unsupported contracts: the request doesn't say what is being asked in a form the read-back can carry.
    ['Codex stdin to a terminal', req('codex-cli', 'commandExecution', { command: 'y', kind: 'writeStdin' })],
    ['a Codex command in another environment', req('codex-cli', 'commandExecution', { command: 'npm test', kind: 'command', environmentId: 'remote-1' })],
    ['a Codex network prompt', req('codex-cli', 'commandExecution', { command: 'curl x', networkApprovalContext: { host: 'example.com', protocol: 'https' } })],
    ['a Codex file change (no file list)', req('codex-cli', 'fileChange', { grantRoot: '/' })],
    // Voice never makes up an option the prompt doesn't offer.
    ['no allow-once option', req('claude-code', 'Bash', { command: 'npm test' }, { options: [{ optionId: 'a', kind: 'allow_always', label: 'Always' }, DENY] })],
  ])('%s falls back to tap', (_name, r) => {
    expect(kindOf(r)).toBe('tap');
    expect(voiceIneligibility(true, r)).not.toBeNull();
  });

  it('the secret screening alone sends a key-shaped command to tap', () => {
    // The same length and characters without the key shape are said; with it, the command is redacted, so tap.
    expect(voiceApprovalKind(req('claude-code', 'Bash', { command: `aws configure ${'BKIA' + 'X'.repeat(16)}` }))).toEqual({ kind: 'command', spoken: `aws configure BKIA${'X'.repeat(16)}` });
    expect(voiceApprovalKind(req('claude-code', 'Bash', { command: `aws configure ${'AKIA' + 'X'.repeat(16)}` }))).toEqual({ tapOnly: 'read-back: the command is too long or not speakable' });
  });

  // Absolute paths are said as POSIX paths; Windows resolves them onto a drive.
  it.skipIf(process.platform === 'win32')("an edit is said by its project path, or in full when it is outside the agent's roots", () => {
    expect(voiceApprovalKind(req('claude-code', 'Edit', { file_path: '/etc/hosts' }))).toEqual({ kind: 'edit', spoken: '/etc/hosts' });
    expect(voiceApprovalKind(req('claude-code', 'Edit', { file_path: '/proj/src/a.ts' }, { cwd: '/elsewhere' }))).toEqual({ kind: 'edit', spoken: '/proj/src/a.ts' });
    expect(voiceApprovalKind(req('claude-code', 'Edit', { file_path: '/proj/src/a.ts' }, { cwd: '/elsewhere' }), ['/proj'])).toEqual({ kind: 'edit', spoken: 'src/a.ts' });
  });

  it.skipIf(process.platform === 'win32')('a Codex command says the folder it runs in when that is not the working directory', () => {
    const r = req('codex-cli', 'commandExecution', { command: 'npm test', kind: 'command', cwd: '/proj/pkg' }, { cwd: '/elsewhere' });
    expect(voiceApprovalKind(r)).toEqual({ kind: 'command', spoken: 'npm test in folder /proj/pkg' });
    expect(voiceApprovalKind(r, ['/proj'])).toEqual({ kind: 'command', spoken: 'npm test in folder pkg' });
    expect(voiceApprovalKind(req('codex-cli', 'commandExecution', { command: 'npm test', kind: 'command', cwd: '.' }))).toEqual({ kind: 'command', spoken: 'npm test' });
  });

  it('a runtime that is not a chat runtime (PTY hook prompts) is tap-only', () => {
    expect(voiceIneligibility(false, req('claude-code', 'Bash', { command: 'npm test' }))).toBe('not a chat runtime');
  });
});

/** The question without its spoken code (checked on its own below). */
const question = (id: string, r: PendingPermissionRequest): string =>
  voiceApprovalQuestion(id, r).replace(/, check code [a-z]+ [a-z]+\. Should I allow it\?$/, '. Should I allow it?');

describe('the question', () => {
  beforeEach(() => { dispatcher.name = 'Navi'; });

  it('ends with a two-word code from the request\'s fingerprint (a hint that can collide; the full fingerprint binds)', () => {
    const r = req('claude-code', 'Edit', { file_path: '/repo/src/index.ts', old_string: 'a', new_string: 'b' });
    const code = voiceApprovalCode(voiceApprovalFingerprint('chat', r));
    expect(code).toMatch(/^[a-z]+ [a-z]+$/);
    expect(voiceApprovalQuestion('chat', r)).toBe(`I want to edit src/index.ts, check code ${code}. Should I allow it?`);
    // 4,096 codes: across many different requests, the code follows the content.
    const codes = new Set(Array.from({ length: 64 }, (_, i) => voiceApprovalCode(voiceApprovalFingerprint('chat', { ...r, rawInput: { file_path: '/repo/src/index.ts', new_string: `b${i}` } }))));
    expect(codes.size).toBeGreaterThan(48);
    expect(voiceApprovalCode('zzz')).toBe('unknown');
  });

  it('reads back the operation and its target, whatever it does', () => {
    expect(question('chat', req('claude-code', 'Bash', { command: 'git push origin main' }))).toBe('I want to run git push origin main. Should I allow it?');
    expect(question('chat', req('claude-code', 'mcp__clubhouse__dispose_helper', { helper: 'h' }))).toBe('I want to use mcp clubhouse dispose helper, with helper h. Should I allow it?');
    expect(question('chat', req('claude-code', 'Bash', { command: 'npm test', dangerouslyDisableSandbox: true }))).toBe('I want to run npm test outside the sandbox. Should I allow it?');
    expect(question('chat', req('claude-code', 'WebFetch', {}, { title: 'Fetch https://example.com' }))).toBe('I want to use WebFetch: Fetch https://example.com. Should I allow it?');
  });

  it('names the agent, the action and the project, and asks', () => {
    expect(question('helper-1', req('claude-code', 'Bash', { command: 'pwd' })))
      .toBe('My helper Pip wants to run pwd in Clubhouse. Should I allow it?');
    // The voice is the Dispatcher: its own requests are said in the first person.
    expect(question('chat', req('claude-code', 'Edit', { file_path: '/repo/src/index.ts' })))
      .toBe('I want to edit src/index.ts. Should I allow it?');
    expect(question('controller', req('claude-code', 'Bash', { command: 'pwd' })))
      .toBe('I want to run pwd. Should I allow it?');
    // A helper's edit in its project, said by its project-relative path.
    expect(question('helper-1', req('claude-code', 'Write', { file_path: '/src/Clubhouse/docs/notes.md' }, { cwd: '/elsewhere' })))
      .toBe('My helper Pip wants to write docs/notes.md in Clubhouse. Should I allow it?');
  });

  it('first-person wording comes from the Dispatcher ids only, never from a name', () => {
    const ask = (id: string): string => question(id, req('claude-code', 'Bash', { command: 'pwd' }));
    expect(ask('named-i')).toBe('An agent wants to run pwd. Should I allow it?');
    expect(ask('named-me')).toBe('An agent wants to run pwd. Should I allow it?');
    expect(ask('named-my-helper')).toBe('An agent wants to run pwd. Should I allow it?');
    expect(ask('named-im')).toBe('An agent wants to run pwd. Should I allow it?');
    // A helper of the Dispatcher whose own name can't be said is still the Dispatcher's helper, unnamed.
    expect(ask('injected-dispatcher-helper')).toBe('One of my helpers wants to run pwd. Should I allow it?');
  });

  it('a name that is too long or carries other characters is not said', () => {
    const ask = (id: string): string => question(id, req('claude-code', 'Bash', { command: 'pwd' }));
    expect(ask('long-name')).toBe('An agent wants to run pwd. Should I allow it?');
    expect(ask('injected')).toBe('An agent wants to run pwd. Should I allow it?');
    expect(ask('odd-chars')).toBe('An agent wants to run pwd. Should I allow it?');
    expect(ask('plain')).toBe('Juno wants to run pwd. Should I allow it?');
    expect(ask('juno-helper')).toBe("Juno's helper Wren wants to run pwd. Should I allow it?");
    expect(ask('injected-parent-helper')).toBe('Wren wants to run pwd. Should I allow it?');
  });

  it.each(unsafeNames.map((name, index) => [name, index] as const))('does not say the name %s', (_name, index) => {
    const ask = (id: string): string => question(id, req('claude-code', 'Bash', { command: 'pwd' }));
    expect(ask(`unsafe-${index}`)).toBe('An agent wants to run pwd. Should I allow it?');
    expect(ask(`unsafe-helper-${index}`)).toBe('A helper of Juno wants to run pwd. Should I allow it?');
    expect(ask(`unsafe-parent-helper-${index}`)).toBe('Wren wants to run pwd. Should I allow it?');
  });

  it.each(["'nAvI'", "Na'vi", 'Na-vi', 'Na Vi', 'Navi Prime', 'Prime Navi'])('compares the configured Dispatcher name %s by identity and tokens', (name) => {
    dispatcher.name = name;
    for (const agentName of ['Navi', "Na'vi Bot", "Na'vi's", 'xNavix', 'Navigator']) {
      expect(question(`unsafe-${unsafeNames.indexOf(agentName)}`, req('claude-code', 'Bash', { command: 'pwd' })))
        .toBe('An agent wants to run pwd. Should I allow it?');
    }
  });

  it.each([['Navi Prime', 'PipPrimeX'], ['Navi Bot', 'Robot']])('omits a name containing a token of Dispatcher %s', (dispatcherName, agentName) => {
    dispatcher.name = dispatcherName;
    expect(question(`safe-${safeNames.indexOf(agentName)}`, req('claude-code', 'Bash', { command: 'pwd' })))
      .toBe('An agent wants to run pwd. Should I allow it?');
  });

  it('keeps names sharing only short Dispatcher tokens', () => {
    dispatcher.name = 'Na-vi';
    expect(question(`safe-${safeNames.indexOf('Vincent')}`, req('claude-code', 'Bash', { command: 'pwd' })))
      .toBe('Vincent wants to run pwd. Should I allow it?');
  });

  it.each(safeNames.map((name, index) => [name, index] as const))('keeps the plain name %s', (name, index) => {
    expect(question(`safe-${index}`, req('claude-code', 'Bash', { command: 'pwd' })))
      .toBe(`${name} wants to run pwd. Should I allow it?`);
  });
});

describe('with no live call', () => {
  it('lists nothing and can approve nothing', () => {
    expect(listVoiceApprovals()).toEqual([]);
    expect(voiceCanApprove('chat', 'r1')).toBe(false);
  });
});

describe('Spoken approvals is its own opt-in, checked at the gate itself', () => {
  afterEach(() => {
    savedFlags.voiceSpokenApprovals = true;
    savedFlags.voiceDispatcher = true;
    _resetVoiceApprovalCallsForTesting();
  });
  const binding = { agentId: 'chat', requestId: 'r1', fingerprint: 'f'.repeat(64) };
  const evidence = { askedAt: 1, questionSpokenEndAt: 2 };

  it.each([
    ['missing (the default)', undefined],
    ['saved false', false],
  ])('with it %s, an open call lists nothing and approveByVoice refuses when called directly', async (_name, value) => {
    if (value === undefined) delete savedFlags.voiceSpokenApprovals; else savedFlags.voiceSpokenApprovals = value;
    const call = openVoiceApprovalCall('session-1');
    expect(listVoiceApprovals()).toEqual([]);
    expect(listVoiceTapNotices()).toEqual([]);
    expect(voiceCanApprove('chat', 'r1')).toBe(false);
    await expect(approveByVoice(call, binding, evidence)).resolves.toBe('off');
    call.close();
  });

  it('Voice on is not enough: only a saved true turns it on', async () => {
    savedFlags.voiceDispatcher = true;
    savedFlags.voiceSpokenApprovals = false;
    const call = openVoiceApprovalCall('session-2');
    await expect(approveByVoice(call, binding, evidence)).resolves.toBe('off');
    call.close();
  });

  it('with it on but Voice off, it still refuses', async () => {
    savedFlags.voiceDispatcher = false;
    const call = openVoiceApprovalCall('session-3');
    await expect(approveByVoice(call, binding, evidence)).resolves.toBe('off');
    call.close();
  });

  it('with it on and Voice on, an open call gets past the opt-in (nothing pending here, so stale)', async () => {
    const call = openVoiceApprovalCall('session-4');
    await expect(approveByVoice(call, binding, evidence)).resolves.toBe('stale');
    call.close();
  });
});

describe('the receipt (#5680): the decision and what came of it, never the words, the command or the file', () => {
  afterEach(() => { _resetVoiceApprovalCallsForTesting(); appLog.mockClear(); });

  it('logs the binding and decision, then a separate settlement; "answered" is never claimed for a refusal', async () => {
    const call = openVoiceApprovalCall('session-r');
    appLog.mockClear();
    const fingerprint = 'abc'.padEnd(64, '0');
    await expect(approveByVoice(call, { agentId: 'chat', requestId: 'r1', fingerprint }, { askedAt: 1, questionSpokenEndAt: 2 })).resolves.toBe('stale');
    const lines = appLog.mock.calls.map(([ns, , msg, opts]) => ({ ns, msg, meta: (opts as { meta: Record<string, unknown> }).meta }));
    expect(lines.map((l) => l.msg)).toEqual(['Voice approval attempted', 'Voice approval settled']);
    expect(lines.every((l) => l.ns === 'voice:approve')).toBe(true);
    expect(Object.keys(lines[0].meta).sort()).toEqual(['agentId', 'askedAt', 'code', 'decidedAt', 'decision', 'fingerprint', 'questionSpokenEndAt', 'requestId', 'source']);
    expect(lines[0].meta).toMatchObject({ requestId: 'r1', agentId: 'chat', fingerprint: fingerprint.slice(0, 12), code: voiceApprovalCode(fingerprint), decision: 'allow_once', source: 'voice' });
    expect(lines[1].meta).toMatchObject({ requestId: 'r1', outcome: 'stale' });
    call.close();
  });

  it('with the toggle off, the settlement says off', async () => {
    savedFlags.voiceSpokenApprovals = false;
    const call = openVoiceApprovalCall('session-off');
    appLog.mockClear();
    await approveByVoice(call, { agentId: 'chat', requestId: 'r1', fingerprint: 'f'.repeat(64) }, { askedAt: 1, questionSpokenEndAt: 2 });
    expect(appLog.mock.calls.at(-1)?.[3]).toMatchObject({ meta: { outcome: 'off' } });
    savedFlags.voiceSpokenApprovals = true;
    call.close();
  });
});
