import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalHash } from './asset-catalog/canonical-hash';
import { reviewedCalls, type ReviewedHosts } from './annex-reviewed-client';
import { HUMAN_GROUP_ROLES_CAPABILITY } from '../../shared/human-group-roles';

const host = 'ab:cd';
const group = { groupProjectId: 'group' };
const agent = { projectId: 'project', agentId: 'agent' };
const revision = 'a'.repeat(64);
const changed = 'b'.repeat(64);
const commit = { operation: '12345678-1234-4000-8000-123456789abc', admission: 'c'.repeat(64) };
const roles = {
  version: 1, capability: HUMAN_GROUP_ROLES_CAPABILITY, ...group, revision,
  own: { deliver: 'allow', wake: 'off', actions: 'off' }, holders: [],
};
const reply = (body: unknown, status = 200) => ({ status, body: Buffer.from(JSON.stringify(body)) });

function setup() {
  const controller = new AbortController();
  const doc = { nonce: 'window', signal: controller.signal, current: vi.fn() };
  const transport = { host, identity: () => [host, 'connection'], current: vi.fn(() => true) };
  const send = vi.fn<ReviewedHosts['send']>();
  const calls = reviewedCalls({ capture: () => transport, send });
  const read = () => calls.requestGroupProjectRoles(host, 'group', doc);
  const setRole = (rev = revision) => calls.requestGroupProjectSetRole(host, 'group', 'agent', 'lead', 'allow', rev, doc);
  const requests = () => send.mock.calls.map(([, { method, path }]) => [method, path]);
  return { calls, read, setRole, doc, controller, transport, send, requests };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('human role changes', () => {
  it('recovers a lost write reply by operation GET, refreshes the revision and consumes the original view', async () => {
    const { calls, read, setRole, doc, send, requests } = setup();
    const path = '/api/v1/group-projects/group/roles';
    const updated = { ...roles, revision: changed };
    send.mockResolvedValueOnce(reply(roles))
      .mockRejectedValueOnce(new Error('lost reply'))
      .mockImplementationOnce(async () => {
        const change = JSON.parse(send.mock.calls[1][1].body!);
        return reply({ version: 1, operation: change.operation, change, state: 'settled', applied: true,
          observed: { lead: 'allow', admin: 'off', revision: changed } });
      })
      .mockResolvedValueOnce(reply(updated));
    await read();
    await expect(calls.requestGroupProjectSetRole(host.toUpperCase(), 'group', 'agent', 'lead', 'allow', revision, doc)).resolves.toEqual(updated);
    const change = JSON.parse(send.mock.calls[1][1].body!);
    expect(change).toEqual({ version: 1, ...group, agentId: 'agent', role: 'lead', mode: 'allow', revision, operation: expect.any(String) });
    expect(requests()).toEqual([['GET', path], ['POST', path], ['GET', path + '/operations/' + change.operation], ['GET', path]]);
    await expect(setRole()).rejects.toThrow('group_roles_stale');
    expect(send).toHaveBeenCalledTimes(4);
    send.mockRejectedValue(new Error('offline'));
    await expect(setRole(changed)).rejects.toThrow('offline');
    await expect(setRole(changed)).rejects.toThrow('group_roles_stale');
    expect(send).toHaveBeenCalledTimes(6);
  });

  it('binds the view to its document, host, group, revision and live transport', async () => {
    const { calls, read, doc, send, transport } = setup();
    send.mockResolvedValue(reply(roles));
    await read();
    for (const [peer, id, rev, window] of [
      [host, 'group', revision, { ...doc, nonce: 'other' }], ['other', 'group', revision, doc],
      [host, 'other', revision, doc], [host, 'group', changed, doc],
    ] as const) {
      await expect(calls.requestGroupProjectSetRole(peer, id, 'agent', 'admin', 'ask', rev, window)).rejects.toThrow('group_roles_stale');
    }
    transport.current.mockReturnValue(false);
    await expect(calls.requestGroupProjectSetRole(host, 'group', 'agent', 'admin', 'ask', revision, doc)).rejects.toThrow('group_roles_authorization_revoked');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('bounds live views, allows a refresh at capacity and prunes at the expiration boundary', async () => {
    vi.useFakeTimers();
    const { calls, doc, send, read } = setup();
    send.mockResolvedValue(reply(roles));
    const readIn = (nonce: string) => calls.requestGroupProjectRoles(host, 'group', { ...doc, nonce });
    await read();
    for (let i = 1; i < 64; i++) await readIn(String(i));
    await expect(read()).resolves.toEqual(roles);
    await expect(readIn('new')).rejects.toThrow('group_roles_busy');
    vi.advanceTimersByTime(300_000);
    await expect(readIn('new')).resolves.toEqual(roles);
  });

  it('rejects a foreign view, invalid role change and aborted document', async () => {
    const { send, read, setRole, controller } = setup();
    send.mockResolvedValueOnce(reply({ ...roles, groupProjectId: 'other' })).mockResolvedValue(reply(roles));
    await expect(read()).rejects.toThrow('group_roles_host_unsupported');
    await expect(setRole()).rejects.toThrow('group_roles_stale');
    await read();
    await expect(setRole('bad')).rejects.toThrow('group_roles_invalid');
    controller.abort();
    await expect(setRole()).rejects.toThrow('group_roles_authorization_revoked');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('expires the view at five minutes', async () => {
    vi.useFakeTimers();
    const { read, setRole, send } = setup();
    send.mockResolvedValue(reply(roles));
    await read();
    vi.advanceTimersByTime(300_000);
    await expect(setRole()).rejects.toThrow('group_roles_stale');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('stops recovery when the original transport retires during the POST', async () => {
    const { read, setRole, send, transport } = setup();
    send.mockResolvedValueOnce(reply(roles)).mockImplementationOnce(async () => {
      transport.current.mockReturnValue(false);
      throw new Error('disconnected');
    });
    await read();
    await expect(setRole()).rejects.toThrow('group_roles_authorization_revoked');
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('selected-host reads', () => {
  const scope = { level: 'project', reach: 'network', projectId: 'a/b & c' } as const;
  const preview = { version: 1, target: group, scope, leaving: [], returning: [] };

  it('encodes a bounded read-only scope preview and rejects an answer for a different scope', async () => {
    const { calls, send, doc } = setup();
    send.mockResolvedValueOnce(reply(preview)).mockResolvedValueOnce(reply({ ...preview, scope: { ...scope, reach: 'local' } }));
    await expect(calls.requestGroupScopePreview(host, group, scope, doc)).resolves.toEqual(preview);
    expect(send).toHaveBeenCalledWith(host, {
      method: 'GET', path: '/api/v1/group-projects/group/scope-preview?level=project&reach=network&projectId=a%2Fb%20%26%20c',
      maxResponseBytes: 65536, timeoutMs: 60_000, signal: doc.signal,
    });
    await expect(calls.requestGroupScopePreview(host, group, scope, doc)).rejects.toThrow('group_scope_invalid_response');
  });

  it('checks encoded length before sending either a preview or an apply read', async () => {
    const { calls, send, doc } = setup();
    const long = { ...scope, projectId: '/'.repeat(170) };
    await expect(calls.requestGroupScopePreview(host, group, long, doc)).rejects.toThrow('group_scope_invalid');
    await expect(calls.requestGroupScopeApply(host, group, long, doc)).rejects.toThrow(/_invalid$/);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    [404, 'other_error', 'group_scope_host_unsupported'],
    [403, 'agent_icon_denied', 'group_scope_request_refused'],
    [403, 'group_scope_BAD', 'group_scope_request_refused'],
    [403, 'group_scope_denied', 'group_scope_denied'],
  ] as const)('reports only safe family errors for %i %s', async (status, error, expected) => {
    const { calls, send, doc } = setup();
    send.mockResolvedValue(reply({ error }, status));
    await expect(calls.requestGroupScopePreview(host, group, scope, doc)).rejects.toThrow(expected);
  });

  it('checks the transport both before requesting a preview and before returning it', async () => {
    const { calls, send, doc, transport } = setup();
    transport.current.mockReturnValueOnce(false);
    await expect(calls.requestGroupScopePreview(host, group, scope, doc)).rejects.toThrow('group_board_transport_retired');
    expect(send).not.toHaveBeenCalled();
    send.mockImplementation(async () => { transport.current.mockReturnValue(false); return reply(preview); });
    await expect(calls.requestGroupScopePreview(host, group, scope, doc)).rejects.toThrow('group_scope_transport_retired');
  });

  it('rejects unsafe passive agent targets before dispatch', async () => {
    const { calls, send, doc } = setup();
    const invalid = { ...agent, agentId: '' };
    await expect(calls.requestAgentLaunchCatalog(host, invalid, doc)).rejects.toThrow('agent_launch_catalog_invalid');
    await expect(calls.requestAgentProviderSkillsInventory(host, invalid, doc)).rejects.toThrow('agent_provider_skills_invalid');
    expect(send).not.toHaveBeenCalled();
  });

  it('validates each agent view and applies the helper-specific timeout and error family', async () => {
    const { calls, send } = setup();
    send.mockResolvedValue(reply({ version: 1, target: agent }));
    await expect(calls.requestAgentIcon(host, agent)).rejects.toThrow('agent_icon_invalid_response');
    await expect(calls.requestCheckpoint(host, agent)).rejects.toThrow('checkpoint_invalid_response');
    await expect(calls.requestAgentHelperTemplate(host, agent)).rejects.toThrow('agent_helper_template_invalid_response');
    expect(send).toHaveBeenLastCalledWith(host, {
      method: 'GET', path: '/api/v1/projects/project/agents/agent/helper-template', timeoutMs: 30_000, maxResponseBytes: 262144,
    });
    send.mockResolvedValue(reply({ error: 'agent_icon_invalid' }, 403));
    await expect(calls.requestAgentHelperTemplate(host, agent)).rejects.toThrow('agent_helper_template_request_refused');
  });

  it('discards a valid preview if its document aborts in flight', async () => {
    const { calls, send, doc, controller } = setup();
    send.mockImplementation(async () => { controller.abort(); return reply(preview); });
    await expect(calls.requestGroupScopePreview(host, group, scope, doc)).rejects.toThrow('group_scope_transport_retired');
  });

  const page = { version: 1, state: 'recorded', kind: 'skill', selection: revision, offset: 0, total: 0, next: null, rows: [], payloadsVerified: false };
  it('checks library pagination before dispatch and passes the selection through unchanged', async () => {
    const { calls, send, doc } = setup();
    await expect(calls.requestManagedLibrary(host, { kind: 'skill', offset: 25 }, doc)).rejects.toThrow('managed_library_invalid');
    expect(send).not.toHaveBeenCalled();
    send.mockResolvedValue(reply(page));
    await expect(calls.requestManagedLibrary(host, { kind: 'skill', offset: 0, selection: revision }, doc)).resolves.toEqual(page);
    expect(send).toHaveBeenCalledWith(host, expect.objectContaining({
      path: '/api/v1/app/managed-library?kind=skill&offset=0&selection=' + revision, maxResponseBytes: 262144,
    }));
  });

  it.each([{ kind: 'block' }, { kind: 'skill', selection: changed }, { kind: 'skill', offset: 25, selection: revision }] as const)(
    'rejects a structurally valid page for another query %j', async (query) => {
      const { calls, send, doc } = setup();
      send.mockResolvedValue(reply(page));
      await expect(calls.requestManagedLibrary(host, query, doc)).rejects.toThrow('managed_library_invalid_response');
    },
  );

  it('rejects a library page after transport retirement', async () => {
    const { calls, send, doc, transport } = setup();
    send.mockImplementation(async () => { transport.current.mockReturnValue(false); return reply(page); });
    await expect(calls.requestManagedLibrary(host, { kind: 'skill' }, doc)).rejects.toThrow('managed_library_transport_retired');
  });
});

describe('single-use reviews', () => {
  it('binds a board proof to the read target and window, keeps it local and allows only GET after a lost submit', async () => {
    const { calls, send, doc, requests } = setup();
    const view = { version: 1, target: group, revision, maxPerTopic: 5, maxTotal: 50, messageCount: 0, topicCount: 0 };
    const receipt = { operation: commit.operation, subject: group, state: 'settled', applied: true };
    send.mockResolvedValueOnce(reply(view))
      .mockResolvedValueOnce(reply({ ...commit, summary: { action: 'clear', remove: 0, topics: [] } }))
      .mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(reply(receipt));
    const { readProof } = await calls.requestGroupBoard(host, group, doc);
    const change = { target: group, action: 'clear' as const, revision, readProof };
    await expect(calls.reviewGroupBoard(host, change, { ...doc, nonce: 'new' })).rejects.toThrow('group_board_read_retired');
    await expect(calls.reviewGroupBoard(host, { ...change, target: { groupProjectId: 'other' } }, doc)).rejects.toThrow('group_board_read_retired');
    await calls.reviewGroupBoard(host, change, doc);
    expect(JSON.parse(send.mock.calls[1][1].body!)).toEqual({ action: 'clear', revision });
    await expect(calls.submitGroupBoard(host, group, commit, doc)).rejects.toThrow('lost');
    await expect(calls.submitGroupBoard(host, group, commit, doc)).rejects.toThrow('group_board_transport_retired');
    await expect(calls.requestGroupBoardOutcome(host, group, commit.operation, doc)).resolves.toEqual(receipt);
    const path = '/api/v1/group-projects/group/board-retention';
    expect(requests()).toEqual([['GET', path], ['POST', path + '/reviews'], ['POST', '/api/v1/group-board/operations'],
      ['GET', '/api/v1/group-board/operations/' + commit.operation]]);
  });

  const image = 'data:image/png;base64,AP8=';
  const change = { action: 'set' as const, image, target: agent, revision };
  const summary = { action: 'set', bytes: 2, digest: createHash('sha256').update(Buffer.from([0, 255])).digest('hex') };
  it.each([{ bytes: 3 }, { digest: revision }])('rejects an icon review describing different bytes %j', async (patch) => {
    const { calls, send } = setup();
    send.mockResolvedValue(reply({ ...commit, summary: { ...summary, ...patch } }));
    await expect(calls.reviewAgentIcon(host, change)).rejects.toThrow('agent_icon_invalid_response');
    await expect(calls.submitAgentIcon(host, agent, commit)).rejects.toThrow('agent_icon_transport_retired');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('allows icon removal without bytes and rejects a malformed admission even for a matching image', async () => {
    const { calls, send } = setup();
    const removal = { ...commit, summary: { action: 'remove', bytes: 0, digest: null } };
    send.mockResolvedValueOnce(reply(removal)).mockResolvedValueOnce(reply({ ...commit, admission: 'bad', summary }));
    await expect(calls.reviewAgentIcon(host, { target: agent, action: 'remove', revision })).resolves.toEqual(removal);
    await expect(calls.reviewAgentIcon(host, change)).rejects.toThrow('agent_icon_invalid_response');
  });

  it('accepts the digest of the decoded icon and submits only the admission', async () => {
    const { calls, send } = setup();
    const receipt = { operation: commit.operation, subject: agent, state: 'pending', applied: null };
    send.mockResolvedValueOnce(reply({ ...commit, summary })).mockResolvedValueOnce(reply(receipt, 202));
    await calls.reviewAgentIcon(host, change);
    expect(JSON.parse(send.mock.calls[0][1].body!)).toEqual({ action: 'set', image, revision });
    await expect(calls.submitAgentIcon(host, agent, commit)).resolves.toEqual(receipt);
    expect(JSON.parse(send.mock.calls[1][1].body!)).toEqual(commit);
  });

  it('filters legacy folder rows and keeps the target in the folder review request', async () => {
    const { calls, send } = setup();
    const target = { kind: 'plugin.directory' as const, pluginId: 'tools', scope: 'app', key: 'folder' };
    const row = { target, revision, scope: 'App', label: 'Files', value: '/host' };
    send.mockResolvedValueOnce(reply({ version: 1, truncated: false, settings: [row, { target: { kind: 'goobers.instanceRoot' } }] }))
      .mockResolvedValueOnce(reply({ ...commit, summary: { value: '' } }));
    expect((await calls.requestFolderSettings(host)).settings).toEqual([row]);
    const clear = { target, revision, expected: row.value, value: '' };
    await calls.reviewFolderSetting(host, clear);
    expect(JSON.parse(send.mock.calls[1][1].body!)).toEqual(clear);
  });
});

describe('staged content reviews', () => {
  // Supply valid descriptors throughout so only a discrepancy in the final preview can refuse it.
  function stage(draft: { name: string; description: string; content: object }, summary: object) {
    const context = setup();
    const bytes = Buffer.from(JSON.stringify(draft));
    const digest = createHash('sha256').update(bytes).digest('hex');
    const upload = {
      session: '11111111-2222-4333-8444-555555555555', mode: 'write', state: 'receiving', bytes: bytes.length,
      digest, expiresInMs: 30_000, offset: bytes.length,
    };
    const header = { version: 1, target: agent, revision, part: null, selected: false, consumers: [], templates: [], payload: null };
    const admission = { ...commit, summary: {
      action: 'create', name: draft.name, description: draft.description, shared: false, stageDigest: digest,
      payloadHash: canonicalHash(draft.content), ...summary,
    } };
    for (const value of [header, { ...upload, offset: 0 }, upload, { ...upload, state: 'sealed' }, admission]) {
      context.send.mockResolvedValueOnce(reply(value));
    }
    return { ...context, admission };
  }

  it.each([{}, { bytes: 6 }, { payloadHash: changed }])('checks decoded binary and UTF-8 skill content against the preview %j', async (patch) => {
    const draft = { name: 'Skill', description: 'Files', content: { skillName: 'demo', files: [
      { path: 'SKILL.md', content: '🙂' }, { path: 'assets/data.bin', content: '/w==', encoding: 'base64' as const },
    ] } };
    const { calls, doc, send, admission } = stage(draft, { skillName: 'demo', files: 2, bytes: 5, ...patch });
    const { readProof } = await calls.requestManagedSkills(host, agent, doc);
    const review = calls.reviewManagedSkills(host, { target: agent, revision, readProof, action: 'create', draft }, doc);
    if (Object.keys(patch).length) await expect(review).rejects.toThrow('managed_skills_invalid_response');
    else await expect(review).resolves.toEqual(admission);
    expect(send.mock.calls[4][1].path).toBe('/api/v1/projects/project/agents/agent/managed-skills/new/reviews');
  });

  it.each([{}, { transport: 'http' }, { payloadHash: changed }])('checks MCP transport and payload against the preview %j', async (patch) => {
    const content = { serverKey: 'demo', transport: 'stdio' as const, command: 'node' };
    const draft = { name: 'Tools', description: 'Local tools', content };
    const { calls, doc, send, admission } = stage(draft, { serverKey: 'demo', transport: 'stdio', ...patch });
    const { readProof } = await calls.requestManagedMcps(host, agent, doc);
    const review = calls.reviewManagedMcps(host, { target: agent, revision, readProof, action: 'create', draft }, doc);
    if (Object.keys(patch).length) await expect(review).rejects.toThrow('managed_mcps_invalid_response');
    else await expect(review).resolves.toEqual(admission);
    expect(send.mock.calls[4][1].path).toBe('/api/v1/projects/project/agents/agent/managed-mcps/new/reviews');
  });
});
