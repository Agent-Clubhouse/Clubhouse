/**
 * What voice may ask about: an allowlist by CLI and kind. Everything else is
 * tap-only. The full answer path runs in voice/voice-full-stack.test.ts.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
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
  voiceApprovalKind, voiceApprovalQuestion, voiceCanApprove, voiceIneligibility, voiceUtteranceForLog,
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

describe('voiceApprovalKind: only plain command runs and file edits that widen nothing', () => {
  it.each([
    ['Claude Bash', req('claude-code', 'Bash', { command: 'npm test' }), 'command'],
    ['Claude Edit', req('claude-code', 'Edit', { file_path: '/repo/src/index.ts', old_string: 'a', new_string: 'b' }), 'edit'],
    ['Claude Write', req('claude-code', 'Write', { file_path: '/repo/notes.md', content: 'x' }), 'edit'],
    ['Codex command', req('codex-cli', 'commandExecution', { command: 'npm test', kind: 'command', cwd: '/repo', environmentId: null }), 'command'],
    ['Claude Edit by a relative path', req('claude-code', 'Edit', { file_path: 'src/app.ts' }), 'edit'],
  ])('%s is voice-approvable', (_name, r, kind) => {
    expect(kindOf(r)).toBe(kind);
    expect(voiceIneligibility(true, r)).toBeNull();
  });

  it.each([
    ['Codex permissions (grantForTurn widens filesystem and network)', req('codex-cli', 'permissions', { network: { enabled: true }, fileSystem: { write: ['/'] } }, {
      options: [{ optionId: 'grantForTurn', kind: 'allow_once', label: 'Allow for this turn' }, DENY],
    })],
    ['Codex command with network approval', req('codex-cli', 'commandExecution', { command: 'curl x', networkApprovalContext: { host: 'example.com', protocol: 'https' } })],
    ['Codex command proposing network amendments', req('codex-cli', 'commandExecution', { command: 'curl x', proposedNetworkPolicyAmendments: [{ host: 'example.com', action: 'allow' }] })],
    ['Codex stdin to a terminal', req('codex-cli', 'commandExecution', { command: 'y', kind: 'writeStdin' })],
    ['Codex file change with a grant root', req('codex-cli', 'fileChange', { grantRoot: '/' })],
    ['Codex file change with no grant root (it names no files)', req('codex-cli', 'fileChange')],
    ['a command with a Cyrillic homoglyph', req('claude-code', 'Bash', { command: 'npm t\u0435st' })],
    ['a command with a zero-width space', req('claude-code', 'Bash', { command: 'npm\u200Btest' })],
    ['a command with a bidi override', req('claude-code', 'Bash', { command: 'npm test \u202Egnp.x' })],
    ['a command with a no-break space', req('claude-code', 'Bash', { command: 'npm\u00A0test' })],
    ['a command with a tilde', req('claude-code', 'Bash', { command: 'ls ~' })],
    ['a command on the root directory', req('claude-code', 'Bash', { command: 'chmod -R 777 /' })],
    ['a command on the whole working directory', req('claude-code', 'Bash', { command: 'git add .' })],
    ['a command on the parent directory', req('codex-cli', 'commandExecution', { command: 'rm -r ..', kind: 'command' })],
    ['a command climbing out through build/..', req('claude-code', 'Bash', { command: 'rm -r build/..' })],
    ['a command climbing out through src/../..', req('claude-code', 'Bash', { command: 'ls src/../..' })],
    ['a command climbing out through a quoted ../x', req('claude-code', 'Bash', { command: 'cat "../secrets.txt"' })],
    ['a command on a double-quoted root', req('claude-code', 'Bash', { command: 'rm -r "/"' })],
    ['a command on a single-quoted dot', req('claude-code', 'Bash', { command: "git add '.'" })],
    ['a command on ../..', req('claude-code', 'Bash', { command: 'rm -r ../..' })],
    ['a command on //', req('claude-code', 'Bash', { command: 'chmod -R 777 //' })],
    ['a command on /.', req('claude-code', 'Bash', { command: 'rm -r /.' })],
    ['a command on a quoted ../..', req('claude-code', 'Bash', { command: 'rm -r "../.."' })],
    ['a command on a half-quoted dot', req('claude-code', 'Bash', { command: 'git add ".' })],
    ['a Codex command whose cwd is outside the project', req('codex-cli', 'commandExecution', { command: 'npm test', kind: 'command', cwd: '/other' })],
    ['Codex MCP tool', req('codex-cli', 'mcpToolCall', { server: 'clubhouse', tool: 'dispose_helper' })],
    ['Claude Clubhouse tool', req('claude-code', 'mcp__clubhouse__dispose_helper', { helper: 'h' })],
    ['Claude Clubhouse tool under another server name', req('claude-code', 'mcp__ch__request_grant', {})],
    ['Claude web fetch', req('claude-code', 'WebFetch', { url: 'https://example.com' })],
    ['Claude plan approval', req('claude-code', 'ExitPlanMode', { plan: 'x' })],
    ['Claude Bash outside the sandbox', req('claude-code', 'Bash', { command: 'npm test', dangerouslyDisableSandbox: true })],
    ['Claude sandbox override reason', req('claude-code', 'Bash', { command: 'npm test' }, { reason: { summary: 's', type: 'sandboxOverride' } })],
    ['Claude check kept in full access', req('claude-code', 'Bash', { command: 'rm -rf build' }, { reason: { summary: 's', keptInFullAccess: true } })],
    ['a command over 80 characters', req('claude-code', 'Bash', { command: `echo ${'x'.repeat(90)}` })],
    ['a command that is only symbols', req('claude-code', 'Bash', { command: '`|<>{}[]`' })],
    ['no allow-once option', req('claude-code', 'Bash', { command: 'npm test' }, { options: [{ optionId: 'a', kind: 'allow_always', label: 'Always' }, DENY] })],
    ['Copilot shell', req('copilot-cli', 'shell', { command: 'npm test' })],
    ['Copilot Clubhouse tool', req('copilot-cli', 'clubhouse-dispose_helper', {})],
    ['ACP execute', req('gemini', 'execute', { command: 'npm test' })],
    ['ACP Clubhouse tool', req('gemini', 'clubhouse__dispose_helper', {})],
    ['an unknown CLI', req('some-new-cli', 'Bash', { command: 'npm test' })],
    ['a command with a pipe', req('claude-code', 'Bash', { command: 'npm test | tee out.txt' })],
    ['a command with a redirect', req('claude-code', 'Bash', { command: 'ls > files.txt' })],
    ['a command with braces', req('claude-code', 'Bash', { command: 'echo {a,b}' })],
    ['a command with brackets', req('claude-code', 'Bash', { command: 'test [ -f x ]' })],
    ['a command with an underscore (stripped when spoken)', req('claude-code', 'Bash', { command: 'npm run test_unit' })],
    ['a command over two lines', req('claude-code', 'Bash', { command: 'npm test\nnpm run lint' })],
    ['a command with a secret (redacted)', req('claude-code', 'Bash', { command: 'gh auth ghp_abcdefghijklmnopqrstuvwxyz0123456789' })],
    ['a Codex command in another environment', req('codex-cli', 'commandExecution', { command: 'npm test', kind: 'command', environmentId: 'remote-1' })],
    ['an edit outside the project', req('claude-code', 'Edit', { file_path: '/etc/hosts' })],
    ['an edit that climbs out of the project', req('claude-code', 'Write', { file_path: '/repo/../other/x.ts' })],
    ['a dotfile', req('claude-code', 'Write', { file_path: '/repo/.env' })],
    ['a file in .git', req('claude-code', 'Edit', { file_path: '/repo/.git/config' })],
    ['a file under a dot directory', req('claude-code', 'Edit', { file_path: '/repo/.github/workflows/ci.yml' })],
    ['a path that cannot be read out as it is', req('claude-code', 'Edit', { file_path: '/repo/src/[id].tsx' })],
  ])('%s is tap-only', (_name, r) => {
    expect(kindOf(r)).toBe('tap');
    expect(voiceIneligibility(true, r)).not.toBeNull();
  });

  it("an edit in the agent's project counts even when the runtime runs elsewhere", () => {
    expect(kindOf(req('claude-code', 'Edit', { file_path: '/proj/src/a.ts' }, { cwd: '/elsewhere' }))).toBe('tap');
    const k = voiceApprovalKind(req('claude-code', 'Edit', { file_path: '/proj/src/a.ts' }, { cwd: '/elsewhere' }), ['/proj']);
    expect(k).toEqual({ kind: 'edit', spoken: 'src/a.ts' });
  });

  it("a Codex command in the agent's project is eligible even when the runtime runs elsewhere", () => {
    const r = req('codex-cli', 'commandExecution', { command: 'npm test', kind: 'command', cwd: '/proj/pkg' }, { cwd: '/elsewhere' });
    expect(kindOf(r)).toBe('tap');
    expect(voiceApprovalKind(r, ['/proj'])).toEqual({ kind: 'command', spoken: 'npm test' });
  });

  // Creating symlinks needs extra rights on Windows.
  describe.skipIf(process.platform === 'win32')('on disk: symlinks', () => {
    let dir: string;
    beforeEach(() => {
      dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'voice-gate-')));
      fs.mkdirSync(path.join(dir, 'proj', 'src'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'outside'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'proj', 'src', 'a.ts'), '');
      fs.writeFileSync(path.join(dir, 'outside', 'secret.ts'), '');
      fs.symlinkSync(path.join(dir, 'outside', 'secret.ts'), path.join(dir, 'proj', 'src', 'link.ts'));
      fs.symlinkSync(path.join(dir, 'outside'), path.join(dir, 'proj', 'out'), 'dir');
    });
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
    const edit = (file: string) => voiceApprovalKind(req('claude-code', 'Edit', { file_path: path.join(dir, file) }, { cwd: path.join(dir, 'proj') }));

    it('a real file inside the project is eligible, and so is a new one', () => {
      expect(edit('proj/src/a.ts')).toEqual({ kind: 'edit', spoken: 'src/a.ts' });
      expect(edit('proj/src/new.ts')).toEqual({ kind: 'edit', spoken: 'src/new.ts' });
    });

    it('a symlinked file is tap-only', () => {
      expect('tapOnly' in edit('proj/src/link.ts')).toBe(true);
    });

    it('a path through a symlinked directory that leaves the project is tap-only', () => {
      expect('tapOnly' in edit('proj/out/secret.ts')).toBe(true);
      expect('tapOnly' in edit('proj/out/new.ts')).toBe(true);
    });
  });

  it('a runtime that is not a chat runtime (PTY hook prompts) is tap-only', () => {
    expect(voiceIneligibility(false, req('claude-code', 'Bash', { command: 'npm test' }))).toBe('not a chat runtime');
  });
});

describe('the question', () => {
  beforeEach(() => { dispatcher.name = 'Navi'; });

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

  it.each(["'nAvI'", "Na'vi", 'Na-vi', 'Na Vi', 'Navi Prime', 'Prime Navi'])('compares the configured Dispatcher name %s by identity and tokens', (name) => {
    dispatcher.name = name;
    for (const agentName of ['Navi', "Na'vi Bot", "Na'vi's", 'xNavix', 'Navigator']) {
      expect(voiceApprovalQuestion(`unsafe-${unsafeNames.indexOf(agentName)}`, req('claude-code', 'Bash', { command: 'npm test' })))
        .toBe('An agent wants to run npm test. Should I allow it?');
    }
  });

  it.each([['Navi Prime', 'PipPrimeX'], ['Navi Bot', 'Robot']])('omits a name containing a token of Dispatcher %s', (dispatcherName, agentName) => {
    dispatcher.name = dispatcherName;
    expect(voiceApprovalQuestion(`safe-${safeNames.indexOf(agentName)}`, req('claude-code', 'Bash', { command: 'npm test' })))
      .toBe('An agent wants to run npm test. Should I allow it?');
  });

  it('keeps names sharing only short Dispatcher tokens', () => {
    dispatcher.name = 'Na-vi';
    expect(voiceApprovalQuestion(`safe-${safeNames.indexOf('Vincent')}`, req('claude-code', 'Bash', { command: 'npm test' })))
      .toBe('Vincent wants to run npm test. Should I allow it?');
  });

  it.each(safeNames.map((name, index) => [name, index] as const))('keeps the plain name %s', (name, index) => {
    expect(voiceApprovalQuestion(`safe-${index}`, req('claude-code', 'Bash', { command: 'npm test' })))
      .toBe(`${name} wants to run npm test. Should I allow it?`);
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
  const evidence = { utterance: 'yes', askedAt: 1, questionSpokenEndAt: 2 };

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

describe('the logged utterance', () => {
  it('is bounded and redacted', () => {
    expect(voiceUtteranceForLog('yes '.repeat(100)).length).toBeLessThanOrEqual(120);
    expect(voiceUtteranceForLog('yes Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz0123456789')).not.toContain('sk-abcdefghijklmnopqrstuvwxyz0123456789');
  });
});
