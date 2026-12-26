import { describe, expect, it, vi } from 'vitest';
import type { AgentGrantsView } from '../../shared/agent-grant-changes';
import { agentParityCalls } from './annex-agent-parity-client';
import type { HostSend } from './annex-host-call';

const send = vi.fn<HostSend>();
const client = agentParityCalls(send);
const agent = '/api/v1/projects/p/agents/a';
const grant = { action: 'agent.read', target: { kind: 'connected' }, mode: 'ask' } as const;

describe('Annex agent parity calls', () => {
  it('encodes session segments, provider and pagination separately', async () => {
    const page = { messages: ['hello'] };
    send.mockResolvedValue(page);
    expect(await client.requestSessionTranscript('mac', 'a/b', 's?#', 'p & q', 3, 20, 'c++')).toEqual(page);
    expect(send).toHaveBeenCalledWith('mac', 'GET',
      '/api/v1/agents/a%2Fb/sessions/s%3F%23/transcript?projectId=p+%26+q&offset=3&limit=20&orchestrator=c%2B%2B',
      undefined);
  });

  it.each([['', ''], ['codex', '&orchestrator=codex']])('requests the summary without pagination for provider "%s"', async (provider, suffix) => {
    send.mockResolvedValue({ summary: 'Done' });
    expect(await client.requestSessionSummary('mac', 'a', 's', 'p', provider)).toEqual({ summary: 'Done' });
    expect(send).toHaveBeenCalledWith('mac', 'GET', '/api/v1/agents/a/sessions/s/summary?projectId=p' + suffix, undefined);
  });

  it('awaits the rename and propagates a host rejection', async () => {
    const offline = new Error('host offline');
    send.mockRejectedValue(offline);
    const name = 'x'.repeat(200);
    await expect(client.requestUpdateSessionName('mac', 'p', 'a', 's', name)).rejects.toBe(offline);
    expect(send).toHaveBeenCalledWith('mac', 'POST', '/api/v1/agents/a/sessions/s/name', { projectId: 'p', friendlyName: name });
  });

  it('sends null to clear a session name and discards the receipt', async () => {
    send.mockResolvedValue({ ok: true });
    await expect(client.requestUpdateSessionName('mac', 'p', 'a', 's #1', null)).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledWith('mac', 'POST', '/api/v1/agents/a/sessions/s%20%231/name',
      { projectId: 'p', friendlyName: null });
  });

  it('creates a durable agent and checks the encoded worktree route', async () => {
    const params = { name: 'Buddy', color: 'red', freeAgentMode: false, mcpIds: ['docs'] };
    send.mockResolvedValueOnce({ id: 'a' }).mockResolvedValueOnce({ clean: true });
    expect(await client.requestCreateDurable('mac', 'p/q', params)).toEqual({ id: 'a' });
    expect(await client.requestWorktreeStatus('mac', 'p/q', 'a b')).toEqual({ clean: true });
    expect(send.mock.calls).toEqual([
      ['mac', 'POST', '/api/v1/projects/p%2Fq/agents/durable', params],
      ['mac', 'GET', '/api/v1/projects/p%2Fq/agents/a%20b/worktree-status', undefined],
    ]);
  });

  it('distinguishes reading a missing backup from restoring it', async () => {
    const restored: Awaited<ReturnType<typeof client.requestRestoreFromBackup>> = { restoredCount: 0, agents: [] };
    send.mockResolvedValueOnce(null).mockResolvedValueOnce(restored);
    expect(await client.requestAgentBackupInfo('mac', 'p')).toBeNull();
    expect(await client.requestRestoreFromBackup('mac', 'p')).toEqual(restored);
    expect(send.mock.calls).toEqual([
      ['mac', 'GET', '/api/v1/projects/p/agent-backup', undefined],
      ['mac', 'POST', '/api/v1/projects/p/agent-backup/restore', {}],
    ]);
  });

  it('preserves explicit helper filters', async () => {
    send.mockResolvedValue([]);
    expect(await client.requestAgentHelpers('mac', 'p', 'a', { recursive: false, includeDisposed: true })).toEqual([]);
    expect(send).toHaveBeenCalledWith('mac', 'GET', agent + '/helpers?recursive=false&includeDisposed=true', undefined);
  });

  it.each(['keep', 'dispose'] as const)('only reads a preview for %s', async choice => {
    const preview = { ok: true, message: 'One helper', helperIds: ['h'] };
    send.mockResolvedValue(preview);
    expect(await client.requestAgentDeleteHelpersPreview('mac', 'p', 'a', choice)).toEqual(preview);
    expect(send.mock.calls).toStrictEqual([['mac', 'GET', agent + '/delete-helpers-preview?choice=' + choice, undefined]]);
  });

  it.each([
    ['keep', false, { choice: 'keep', force: false }],
    ['dispose', true, { choice: 'dispose', force: true }],
    ['cancel', undefined, { choice: 'cancel' }],
  ] as const)('sends %s with force=%s', async (choice, force, body) => {
    const result = { ok: true, message: 'Done' };
    send.mockResolvedValue(result);
    expect(await client.requestTurnOffOrchestration('mac', 'p', 'a', choice, force)).toEqual(result);
    expect(send.mock.calls).toStrictEqual([['mac', 'POST', agent + '/turn-off-orchestration', body]]);
  });

  it('routes app tools and agent grant operations with distinct bodies', async () => {
    const view: AgentGrantsView = { rows: [], carried: [grant], helper: false, dispatcher: false, orchestrates: true };
    send.mockResolvedValueOnce({ 'agent.read': ['list'] }).mockResolvedValue(view);
    expect(await client.requestAgentGrantTools('mac')).toEqual({ 'agent.read': ['list'] });
    expect(await client.requestAgentGrants('mac', 'p', 'a')).toEqual(view);
    const change = { ...grant, by: 'user', at: 'yesterday' };
    expect(await client.requestSetAgentGrant('mac', 'p', 'a', change)).toEqual(view);
    expect(await client.requestUndoAgentGrantChange('mac', 'p', 'a', 'h-1')).toEqual(view);
    expect(await client.requestResetAgentGrants('mac', 'p', 'a')).toEqual(view);
    expect(send.mock.calls).toEqual([
      ['mac', 'GET', '/api/v1/app/grant-tools', undefined],
      ['mac', 'GET', agent + '/grants', undefined],
      ['mac', 'POST', agent + '/grants', grant],
      ['mac', 'POST', agent + '/grants/undo', { historyEntryId: 'h-1' }],
      ['mac', 'POST', agent + '/grants/reset', {}],
    ]);
  });

  it.each([
    ['backup', 'projectId', () => client.requestAgentBackupInfo('mac', '..')],
    ['restore', 'projectId', () => client.requestRestoreFromBackup('mac', '')],
    ['rename', 'agentId', () => client.requestUpdateSessionName('mac', 'p', '.', 's', null)],
    ['rename', 'sessionId', () => client.requestUpdateSessionName('mac', 'p', 'a', '/', null)],
    ['rename', 'friendlyName', () => client.requestUpdateSessionName('mac', 'p', 'a', 's', 'x'.repeat(201))],
    ['helpers', 'agentId', () => client.requestAgentHelpers('mac', 'p', 'a/b')],
    ['preview', 'projectId', () => client.requestAgentDeleteHelpersPreview('mac', '..', 'a', 'keep')],
    ['preview', 'helper delete choice', () => client.requestAgentDeleteHelpersPreview('mac', 'p', 'a', 'cancel' as never)],
    ['turn off', 'agentId', () => client.requestTurnOffOrchestration('mac', 'p', '', 'cancel')],
    ['turn off', 'choice', () => client.requestTurnOffOrchestration('mac', 'p', 'a', 'delete' as never)],
    ['grants', 'projectId', () => client.requestAgentGrants('mac', '.', 'a')],
    ['set grant', 'agentId', () => client.requestSetAgentGrant('mac', 'p', '../a', grant)],
    ['reset', 'projectId', () => client.requestResetAgentGrants('mac', 'p/q', 'a')],
    ['undo', 'agentId', () => client.requestUndoAgentGrantChange('mac', 'p', '', 'h-1')],
    ['undo', 'permission change id', () => client.requestUndoAgentGrantChange('mac', 'p', 'a', 'h.1')],
  ] as const)('%s rejects invalid %s before contacting the host', async (_operation, field, request) => {
    await expect(request()).rejects.toThrow('Invalid ' + field);
    expect(send).not.toHaveBeenCalled();
  });
});
