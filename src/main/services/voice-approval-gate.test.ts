/**
 * What voice may ask about: an allowlist by CLI and kind. Everything else is
 * tap-only. The full answer path runs in voice/voice-full-stack.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: () => undefined, listChatRuntimes: () => [] }));
vi.mock('./app-event-sources', () => ({
  knownAgent: (id: string) => (id === 'helper-1' ? { name: 'Pip', parentAgentId: 'chat', projectPath: '/src/Clubhouse' } : undefined),
}));
vi.mock('./dispatcher/dispatcher-service', () => ({
  getDispatcherChatAgentId: () => 'chat', getDispatcherAgentId: () => 'controller', dispatcherDisplayName: () => 'Navi',
}));
vi.mock('./experimental-settings', () => ({ getSettings: () => ({ voiceDispatcher: true }) }));

import type { PermissionOption } from '../../shared/chat';
import type { PendingPermissionRequest } from './agent-runtime/chat-runtime';
import {
  listVoiceApprovals, voiceApprovalKind, voiceApprovalQuestion, voiceCanApprove, voiceIneligibility, voiceUtteranceForLog,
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
    ['Codex file change with no grant root', req('codex-cli', 'fileChange'), 'edit'],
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

  it('a runtime that is not a chat runtime (PTY hook prompts) is tap-only', () => {
    expect(voiceIneligibility(false, req('claude-code', 'Bash', { command: 'npm test' }))).toBe('not a chat runtime');
  });
});

describe('the question', () => {
  it('names the agent, the action and the project, and asks', () => {
    expect(voiceApprovalQuestion('helper-1', req('claude-code', 'Bash', { command: 'npm test' })))
      .toBe('Navi\'s helper Pip wants to run npm test in Clubhouse. Should I allow it?');
    expect(voiceApprovalQuestion('chat', req('claude-code', 'Edit', { file_path: '/repo/src/index.ts' })))
      .toBe('Navi wants to edit src/index.ts. Should I allow it?');
    // A helper's edit in its project, said by its project-relative path.
    expect(voiceApprovalQuestion('helper-1', req('claude-code', 'Write', { file_path: '/src/Clubhouse/docs/notes.md' }, { cwd: '/elsewhere' })))
      .toBe('Navi\'s helper Pip wants to write docs/notes.md in Clubhouse. Should I allow it?');
    expect(voiceApprovalQuestion('chat', req('codex-cli', 'fileChange'))).toBe('Navi wants to apply file changes. Should I allow it?');
  });
});

describe('with no live call', () => {
  it('lists nothing and can approve nothing', () => {
    expect(listVoiceApprovals()).toEqual([]);
    expect(voiceCanApprove('chat', 'r1')).toBe(false);
  });
});

describe('the logged utterance', () => {
  it('is bounded and redacted', () => {
    expect(voiceUtteranceForLog('yes '.repeat(100)).length).toBeLessThanOrEqual(120);
    expect(voiceUtteranceForLog('yes Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz0123456789')).not.toContain('sk-abcdefghijklmnopqrstuvwxyz0123456789');
  });
});
