import * as os from 'os';
import { describe, expect, it, vi } from 'vitest';
import { ConnectionsAuthorizationRevokedError } from './connection-auth-fence';
import {
  createAnnexConnectionsParityHost,
  type AnnexConnectionsParityDeps,
} from './annex-connections-parity';

function makeDeps(overrides: Partial<AnnexConnectionsParityDeps> = {}): AnnexConnectionsParityDeps {
  return {
    getAllBindings: vi.fn(() => [
      { agentId: 'a1', targetId: 'a2', targetKind: 'agent' as const, label: 'Agent 2' },
    ]),
    getBindingsForAgent: vi.fn((id: string) => (
      id === 'plug-agent'
        ? [{ agentId: 'plug-agent', targetId: 'plug-1', targetKind: 'plugin' as const, label: 'Plugin' }]
        : [{ agentId: 'a1', targetId: 'a2', targetKind: 'agent' as const, label: 'Agent 2' }]
    )),
    restoreInstructions: vi.fn(),
    listToolConnections: vi.fn(() => [{ agentId: 'a1', targetId: 'a2' }]),
    listDispatcherLinks: vi.fn(async () => [
      { agentId: 'a1', targetId: 'a2', agentName: 'A1', targetName: 'A2', status: 'active' as const },
    ]),
    listConnectionSources: vi.fn(async () => ({
      pairs: [{ agentId: 'a1', targetId: 'a2@peer', bound: true, sources: [{ kind: 'card_link' as const, sourceId: 'connections-card' }] }],
      unreadable: [],
    })),
    listConnectionPickerTargets: vi.fn(async () => ({
      targets: [{ id: 'gp-1', name: 'Group One', kind: 'group-project' as const }],
      machines: [{ id: 'aa:bb', name: 'Peer', network: true }],
    })),
    resolveTargetCanvasIndex: vi.fn(async () => ({
      stores: [{ scope: 'app' as const, hits: [{ canvasId: 'c1', name: 'Home', viewId: 'v1', nodeName: 'Group One' }] }],
      groupProjects: [],
    })),
    readTargetCanvasForNavigation: vi.fn(async () => ({
      canvases: [{ id: 'c1', name: 'Home', views: [] }],
      wires: [],
      zoneWires: [],
      groupProjects: [],
    })),
    resolveAgentNavigationTarget: vi.fn(async () => ({
      project: { id: 'p1', name: 'Proj', displayName: 'Project One', path: `${os.homedir()}/secret-proj` },
      config: {
        id: 'a1',
        name: 'A1',
        color: 'indigo',
        icon: 'rocket',
        emoji: '🚀',
        orchestrator: 'claude-code',
        model: 'opus',
        parentAgentId: 'parent-1',
        worktreePath: `${os.homedir()}/worktrees/a1`,
        parentProjectPath: `${os.homedir()}/parent-proj`,
        targetProjectPath: `${os.homedir()}/target-proj`,
        sessionHistory: [{ sessionId: 's1', startedAt: '2026-01-01T00:00:00.000Z' }],
        lastSessionId: 's1',
        quarantinedSessionIds: ['q1'],
        managed: { source: 'template' },
        mcpConfigs: { gh: { '--token': 'ghp_1234567890abcdefghij123456', '--mode': 'safe' } },
        creation: {
          state: 'failed' as const,
          startedAt: '2026-01-01T00:00:00.000Z',
          requestId: 'req-secret',
          reason: `Failed in ${os.homedir()}/worktrees/a1 token=sk-secret1234567890123456`,
        },
        createdAt: '2026-01-01T00:00:00.000Z',
      } as unknown as import('../../shared/types').DurableAgentConfig,
    })),
    getConnectionGuidance: vi.fn(async () => ({
      agentId: 'a1',
      targetId: 'a2',
      instructions: { '*': 'Rule' },
      hasOverride: false,
      sources: [],
      unreadable: [],
      conflictingSources: false,
      needsSourceConfirmation: false,
      readOnly: false,
      revision: 'rev-1',
    })),
    getConnectionGuidanceCatalog: vi.fn(() => ({
      state: 'available' as const,
      tools: [{ suffix: 'send_message', description: 'Send a message', available: true }],
    })),
    previewConnectionGuidance: vi.fn(() => ({ send_message: 'Send a message (Rule)' })),
    saveConnectionGuidance: vi.fn(async () => ({
      agentId: 'a1',
      targetId: 'a2',
      instructions: { '*': 'Updated' },
      hasOverride: true,
      sources: [],
      unreadable: [],
      conflictingSources: false,
      needsSourceConfirmation: false,
      readOnly: false,
      revision: 'rev-2',
    })),
    addCardConnection: vi.fn(async () => undefined),
    makeTwoWay: vi.fn(async () => undefined),
    applyConnectionTools: vi.fn(async (_a, _t, tools) => tools),
    copyMemberToolState: vi.fn(async () => undefined),
    setLocalWake: vi.fn(async () => undefined),
    removeConnectionSource: vi.fn(async () => ({ ok: true as const, remaining: [], stillConnected: false })),
    setToolsAcrossMachines: vi.fn(async () => undefined),
    removeSourceAcrossMachines: vi.fn(async () => undefined),
    bindWire: vi.fn(() => true),
    unbindWire: vi.fn(),
    clearBindingRemovedByUser: vi.fn(),
    markBindingRemovedByUser: vi.fn(),
    keepHeldBinding: vi.fn(() => false),
    isFederationDirection: vi.fn(() => false),
    bindToGroupProject: vi.fn(async (_gp, _agent, _cause, hooks) => { hooks.bindNow(); return undefined; }),
    isMembershipManaged: vi.fn(async () => false),
    excludeMember: vi.fn(async () => undefined),
    isRemovalUnsaved: vi.fn(async () => false),
    broadcastBindingsChanged: vi.fn(),
    auditChanged: vi.fn(),
    ...overrides,
  };
}

describe('annex-connections-parity host read handlers (#4664)', () => {
  it('delegates all 8 read handlers and redacts agent target secrets', async () => {
    const deps = makeDeps();
    const host = createAnnexConnectionsParityHost(deps);

    expect(await host.readBindings(() => true)).toEqual({
      status: 200,
      body: { bindings: [{ agentId: 'a1', targetId: 'a2', targetKind: 'agent', label: 'Agent 2' }] },
    });
    expect(await host.readToolConnections(() => true)).toEqual({
      status: 200,
      body: { pairs: [{ agentId: 'a1', targetId: 'a2' }] },
    });
    expect(await host.readDispatcherLinks(() => true)).toEqual({
      status: 200,
      body: { links: [{ agentId: 'a1', targetId: 'a2', agentName: 'A1', targetName: 'A2', status: 'active' }] },
    });
    expect((await host.readConnectionSources('a1', () => true)).status).toBe(200);
    expect((await host.readCardTargets('a1', () => true)).status).toBe(200);
    expect((await host.readTargetCanvases('group-project', 'gp-1', () => true)).status).toBe(200);

    const navNoProject = await host.readCanvasNavigation('browser', 'v1', undefined, () => true);
    expect(navNoProject.status).toBe(200);
    expect(deps.readTargetCanvasForNavigation).toHaveBeenCalledWith('browser', 'v1');

    const navWithProject = await host.readCanvasNavigation('browser', 'v1', 'p1', () => true);
    expect(navWithProject.status).toBe(200);
    expect(deps.readTargetCanvasForNavigation).toHaveBeenLastCalledWith('browser', 'v1', 'p1');

    const agentRes = await host.readAgentTarget('a1', () => true);
    expect(agentRes.status).toBe(200);
    const bodyText = JSON.stringify(agentRes.body);
    expect(bodyText).not.toContain('ghp_1234567890abcdefghij123456');
    expect(bodyText).not.toContain('sk-secret1234567890123456');
    expect(bodyText).not.toContain(os.homedir());
    expect(agentRes.body).toEqual({
      project: { id: 'p1', name: 'Proj', displayName: 'Project One' },
      config: {
        id: 'a1',
        name: 'A1',
        color: 'indigo',
        icon: 'rocket',
        emoji: '🚀',
        orchestrator: 'claude-code',
        model: 'opus',
        parentAgentId: 'parent-1',
        creation: {
          state: 'failed',
          reason: expect.stringContaining('<home>/worktrees/a1'),
        },
      },
    });
    const parsedAgent = agentRes.body as { project: Record<string, unknown>; config: Record<string, unknown> };
    for (const forbidden of ['path']) expect(parsedAgent.project).not.toHaveProperty(forbidden);
    for (const forbidden of [
      'worktreePath', 'parentProjectPath', 'targetProjectPath',
      'sessionHistory', 'lastSessionId', 'quarantinedSessionIds',
      'managed', 'mcpConfigs', 'createdAt',
    ]) {
      expect(parsedAgent.config).not.toHaveProperty(forbidden);
    }
  });

  it('rejects invalid ids, kinds, and path traversal project ids', async () => {
    const deps = makeDeps();
    const host = createAnnexConnectionsParityHost(deps);

    expect(await host.readConnectionSources('', () => true)).toEqual({ status: 400, body: { error: 'invalid_agent_id' } });
    expect(await host.readCardTargets('bad\nid', () => true)).toEqual({ status: 400, body: { error: 'invalid_agent_id' } });
    expect(await host.readTargetCanvases('plugin', 't1', () => true)).toEqual({ status: 400, body: { error: 'invalid_target_kind' } });
    expect(await host.readTargetCanvases('terminal', '', () => true)).toEqual({ status: 400, body: { error: 'invalid_target_id' } });
    expect(await host.readCanvasNavigation('browser', 'v1', '../escape', () => true)).toEqual({ status: 400, body: { error: 'invalid_project_id' } });
    expect(await host.readAgentTarget('x'.repeat(201), () => true)).toEqual({ status: 400, body: { error: 'invalid_agent_id' } });
  });

  it('returns 403 immediately and mid-request when authorization is revoked', async () => {
    let ok = true;
    const deps = makeDeps({
      listDispatcherLinks: vi.fn(async () => { ok = false; return []; }),
      listConnectionSources: vi.fn(async () => { ok = false; return { pairs: [], unreadable: [] }; }),
      listConnectionPickerTargets: vi.fn(async () => { ok = false; return { targets: [], machines: [] }; }),
      resolveTargetCanvasIndex: vi.fn(async () => { ok = false; return { stores: [] }; }),
      readTargetCanvasForNavigation: vi.fn(async () => { ok = false; return { canvases: [], wires: [], zoneWires: [] }; }),
      resolveAgentNavigationTarget: vi.fn(async () => { ok = false; return { error: 'missing' }; }),
    });
    const host = createAnnexConnectionsParityHost(deps);

    expect(await host.readBindings(() => false)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(deps.getAllBindings).not.toHaveBeenCalled();

    ok = true;
    expect(await host.readDispatcherLinks(() => ok)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    ok = true;
    expect(await host.readConnectionSources('a1', () => ok)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    ok = true;
    expect(await host.readCardTargets('a1', () => ok)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    ok = true;
    expect(await host.readTargetCanvases('browser', 'v1', () => ok)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    ok = true;
    expect(await host.readCanvasNavigation('browser', 'v1', undefined, () => ok)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    ok = true;
    expect(await host.readAgentTarget('a1', () => ok)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
  });

  it('maps strict store and canvas navigation failures to 409 without leaking secrets', async () => {
    const deps = makeDeps({
      listDispatcherLinks: vi.fn(async () => { throw new Error('Corrupt store token=sk-secret1234567890123456'); }),
      readTargetCanvasForNavigation: vi.fn(async () => { throw new Error('The saved Canvas is missing or unreadable.'); }),
    });
    const host = createAnnexConnectionsParityHost(deps);

    const linksRes = await host.readDispatcherLinks(() => true);
    expect(linksRes.status).toBe(409);
    expect(JSON.stringify(linksRes.body)).not.toContain('sk-secret1234567890123456');

    const navRes = await host.readCanvasNavigation('group-project', 'gp-1', undefined, () => true);
    expect(navRes).toEqual({
      status: 409,
      body: { error: 'canvas_navigation_unavailable', message: 'The saved Canvas is missing or unreadable.' },
    });
  });

  it('handles guidance read/catalog/preview/save and restore-instructions with plugin refusal and revocation', async () => {
    const deps = makeDeps();
    const host = createAnnexConnectionsParityHost(deps);

    expect((await host.readConnectionGuidance('a1', 'a2', () => true)).status).toBe(200);
    expect((await host.readConnectionToolCatalog('a1', 'a2', () => true)).status).toBe(200);
    expect(await host.previewConnectionGuidanceForRemote({ agentId: 'a1', targetId: 'a2', instructions: { '*': 'Rule' } }, () => true)).toEqual({
      status: 200,
      body: { descriptions: { send_message: 'Send a message (Rule)' } },
    });
    expect((await host.saveConnectionGuidanceForRemote({
      agentId: 'a1', targetId: 'a2', request: { instructions: { '*': 'Updated' }, revision: 'rev-1' },
    }, () => true)).status).toBe(200);
    expect(await host.setWireInstructionsForRemote({
      agentId: 'a1', targetId: 'a2', instructions: { '*': 'Restored' },
    }, () => true)).toEqual({ status: 200, body: { ok: true } });
    expect(deps.auditChanged).toHaveBeenCalledWith('agent', 'agent.mcp_binding.instructions', 'a1');
    expect(deps.restoreInstructions).toHaveBeenCalledWith('a1', 'a2', { '*': 'Restored' });

    // Plugin binding refused without calling writers
    expect(await host.saveConnectionGuidanceForRemote({
      agentId: 'plug-agent', targetId: 'plug-1', request: { instructions: { '*': 'x' }, revision: 'r1' },
    }, () => true)).toEqual({ status: 403, body: { error: 'plugin_binding_forbidden' } });
    expect(await host.setWireInstructionsForRemote({
      agentId: 'plug-agent', targetId: 'plug-1', instructions: { '*': 'x' },
    }, () => true)).toEqual({ status: 403, body: { error: 'plugin_binding_forbidden' } });

    // Revoked before side effect does not write
    expect(await host.saveConnectionGuidanceForRemote({
      agentId: 'a1', targetId: 'a2', request: { instructions: { '*': 'x' }, revision: 'r1' },
    }, () => false)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(deps.saveConnectionGuidance).toHaveBeenCalledTimes(1);

    // Revoked after commit returns 409 committed
    let ok = true;
    const postCommitHost = createAnnexConnectionsParityHost(makeDeps({
      saveConnectionGuidance: vi.fn(async () => {
        ok = false;
        return {
          agentId: 'a1', targetId: 'a2', instructions: {}, hasOverride: true, sources: [], unreadable: [],
          conflictingSources: false, needsSourceConfirmation: false, readOnly: false, revision: 'rev-3',
        };
      }),
    }));
    expect(await postCommitHost.saveConnectionGuidanceForRemote({
      agentId: 'a1', targetId: 'a2', request: { instructions: {}, revision: 'rev-1' },
    }, () => ok)).toEqual({
      status: 409,
      body: { error: 'connections_committed_connection_changed', committed: true },
    });
  });

  it('handles card connect, make-two-way, disabled-tools, local-wake and remove-source with pre/post revocation and guards', async () => {
    const peerFp = 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99';
    const deps = makeDeps({
      listConnectionPickerTargets: vi.fn(async () => ({
        targets: [
          { id: 'gp-1', name: 'Group One', kind: 'group-project' as const },
          { id: 'ctrl-1', name: 'Controller', kind: 'agent' as const, machineId: peerFp, controllerOf: 'disp-1' },
        ],
        machines: [{ id: peerFp, name: 'Peer', network: true }],
      })),
    });
    const host = createAnnexConnectionsParityHost(deps);

    expect(await host.addCardConnectionForRemote({
      agentId: 'a1', targetId: 'gp-1', targetKind: 'group-project', twoWay: false, allow: [], allowBack: [],
    }, () => true)).toEqual({ status: 200, body: { ok: true } });
    expect(deps.addCardConnection).toHaveBeenCalledTimes(1);

    // Remote diagnostic controller refused before addCardConnection runs
    expect(await host.addCardConnectionForRemote({
      agentId: 'a1', targetId: 'ctrl-1', targetKind: 'agent', machineId: peerFp, twoWay: false, allow: [], allowBack: [],
    }, () => true)).toEqual({
      status: 409,
      body: { error: 'remote_controller_diagnostic_only', message: 'Remote controllers are shown for diagnostics only.' },
    });
    expect(deps.addCardConnection).toHaveBeenCalledTimes(1);

    expect(await host.makeTwoWayForRemote({ fromAgentId: 'a1', toAgentId: 'a2' }, () => true)).toEqual({ status: 200, body: { ok: true } });
    expect(await host.setDisabledToolsForRemote({
      agentId: 'a1', targetId: 'a2', disabledTools: ['read_output'], options: { restore: true },
    }, () => true)).toEqual({ status: 200, body: { ok: true } });
    expect(deps.applyConnectionTools).toHaveBeenCalledWith(
      'a1',
      'a2',
      ['read_output'],
      expect.objectContaining({ restore: true, start: false, precondition: expect.any(Object) }),
    );
    expect(await host.setLocalWakeForRemote({ fromAgentId: 'a1', toAgentId: 'a2', on: false }, () => true)).toEqual({ status: 200, body: { ok: true } });
    expect(await host.removeConnectionSourceForRemote({ agentId: 'a1', targetId: 'a2', kind: 'dispatcher_link' }, () => true)).toEqual({
      status: 200,
      body: { ok: true, remaining: [], stillConnected: false },
    });

    // Mid-request revocation between listConnectionPickerTargets and addCardConnection prevents side effect
    let ok = true;
    const revokingDeps = makeDeps({
      listConnectionPickerTargets: vi.fn(async () => { ok = false; return { targets: [], machines: [] }; }),
    });
    const revokingHost = createAnnexConnectionsParityHost(revokingDeps);
    expect(await revokingHost.addCardConnectionForRemote({
      agentId: 'a1', targetId: 'gp-1', targetKind: 'group-project', twoWay: false, allow: [], allowBack: [],
    }, () => ok)).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(revokingDeps.addCardConnection).not.toHaveBeenCalled();

    // Post-commit revocation returns 409 committed
    ok = true;
    const postCommitHost = createAnnexConnectionsParityHost(makeDeps({
      makeTwoWay: vi.fn(async () => { ok = false; }),
    }));
    expect(await postCommitHost.makeTwoWayForRemote({ fromAgentId: 'a1', toAgentId: 'a2' }, () => ok)).toEqual({
      status: 409,
      body: { error: 'connections_committed_connection_changed', committed: true },
    });
  });

  it('handles cross-machine tools/sources and wire bind/unbind with guards and mid-request revocation', async () => {
    const peerFp = 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99';
    const deps = makeDeps({
      getBindingsForAgent: vi.fn((id: string) => (
        id === 'gp-agent'
          ? [{ agentId: 'gp-agent', targetId: 'gp-1', targetKind: 'group-project' as const, label: 'Group One' }]
          : id === 'plug-agent'
            ? [{ agentId: 'plug-agent', targetId: 'plug-1', targetKind: 'plugin' as const, label: 'Plugin' }]
            : []
      )),
      isMembershipManaged: vi.fn(async () => true),
    });
    const host = createAnnexConnectionsParityHost(deps);

    expect(await host.setToolsAcrossMachinesForRemote({
      agentId: 'a1', address: `a2@${peerFp}`, outgoing: true, disabledTools: ['read_output'],
    }, () => true)).toEqual({ status: 200, body: { ok: true } });
    expect(await host.removeRemoteSourceForRemote({
      agentId: 'a1', address: `a2@${peerFp}`, kind: 'tool_link',
    }, () => true)).toEqual({ status: 200, body: { ok: true } });

    // Invalid remote source kind refused
    expect(await host.removeRemoteSourceForRemote({
      agentId: 'a1', address: `a2@${peerFp}`, kind: 'canvas',
    }, () => true)).toEqual({ status: 400, body: { error: 'invalid_remote_source_kind' } });

    // Bind browser wire + group-project wire
    expect(await host.bindWireForRemote({
      agentId: 'a1', target: { targetId: 'v1', targetKind: 'browser', label: 'Browser' },
    }, () => true)).toEqual({ status: 200, body: { result: null } });
    expect(await host.bindWireForRemote({
      agentId: 'a1', target: { targetId: 'gp-1', targetKind: 'group-project', label: 'Group' }, cause: 'restore',
    }, () => true)).toEqual({ status: 200, body: { result: null } });

    // Plugin bind/unbind refused
    expect(await host.bindWireForRemote({
      agentId: 'a1', target: { targetId: 'p1', targetKind: 'plugin', label: 'P' },
    }, () => true)).toEqual({ status: 403, body: { error: 'plugin_binding_forbidden' } });
    expect(await host.unbindWireForRemote({ agentId: 'plug-agent', targetId: 'plug-1' }, () => true))
      .toEqual({ status: 403, body: { error: 'plugin_binding_forbidden' } });

    // Unbind kept on canvas-cleanup when held, and kept on federation directions
    const keptHost = createAnnexConnectionsParityHost(makeDeps({
      keepHeldBinding: vi.fn(() => true),
      isFederationDirection: vi.fn(() => true),
    }));
    expect(await keptHost.unbindWireForRemote({ agentId: 'a1', targetId: 'a2', cause: 'canvas-cleanup' }, () => true))
      .toEqual({ status: 200, body: { kept: true } });
    expect(await keptHost.unbindWireForRemote({ agentId: 'a1', targetId: 'a2' }, () => true))
      .toEqual({ status: 200, body: { kept: true } });

    // Pre-unbind revocation prevents unbindWire and excludeMember
    expect(await host.unbindWireForRemote({ agentId: 'gp-agent', targetId: 'gp-1' }, () => false))
      .toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(deps.unbindWire).not.toHaveBeenCalled();
    expect(deps.excludeMember).not.toHaveBeenCalled();

    // Mid-request revocation during isMembershipManaged (after unbindWire already committed) skips excludeMember and returns 409 committed
    let ok = true;
    const revokingDeps = makeDeps({
      getBindingsForAgent: vi.fn(() => [{ agentId: 'gp-agent', targetId: 'gp-1', targetKind: 'group-project' as const, label: 'G' }]),
      isMembershipManaged: vi.fn(async () => { ok = false; return true; }),
    });
    const revokingHost = createAnnexConnectionsParityHost(revokingDeps);
    expect(await revokingHost.unbindWireForRemote({ agentId: 'gp-agent', targetId: 'gp-1' }, () => ok))
      .toEqual({ status: 409, body: { error: 'connections_committed_connection_changed', committed: true } });
    expect(revokingDeps.unbindWire).toHaveBeenCalledWith('gp-agent', 'gp-1');
    expect(revokingDeps.markBindingRemovedByUser).toHaveBeenCalledWith('gp-agent', 'gp-1');
    expect(revokingDeps.excludeMember).not.toHaveBeenCalled();

    // Unbind matches local when group exclusion fails: unbinds & marks removed, then returns 409 with redacted message
    const failExcludeDeps = makeDeps({
      getBindingsForAgent: vi.fn(() => [{ agentId: 'gp-agent', targetId: 'gp-1', targetKind: 'group-project' as const, label: 'G' }]),
      isMembershipManaged: vi.fn(async () => true),
      excludeMember: vi.fn(async () => {
        throw new Error(`Exclusion failed at ${os.homedir()}/group.json token=sk-secret1234567890123456`);
      }),
    });
    const failExcludeHost = createAnnexConnectionsParityHost(failExcludeDeps);
    const excludeFailRes = await failExcludeHost.unbindWireForRemote({ agentId: 'gp-agent', targetId: 'gp-1' }, () => true);
    expect(failExcludeDeps.unbindWire).toHaveBeenCalledWith('gp-agent', 'gp-1');
    expect(failExcludeDeps.markBindingRemovedByUser).toHaveBeenCalledWith('gp-agent', 'gp-1');
    expect(excludeFailRes.status).toBe(409);
    expect(excludeFailRes.body).toMatchObject({ error: 'unbind_group_exclude_failed', unbound: true });
    expect(JSON.stringify(excludeFailRes.body)).not.toContain(os.homedir());
    expect(JSON.stringify(excludeFailRes.body)).not.toContain('sk-secret1234567890123456');
    expect(JSON.stringify(excludeFailRes.body)).toContain('<home>/group.json');

    // Unbind managed group project calls unbindWire + markBindingRemovedByUser + excludeMember with precondition
    expect(await host.unbindWireForRemote({ agentId: 'gp-agent', targetId: 'gp-1' }, () => true))
      .toEqual({ status: 200, body: { kept: false } });
    expect(deps.excludeMember).toHaveBeenCalledWith('gp-1', 'gp-agent', expect.objectContaining({ precondition: expect.any(Object) }));
    expect(deps.unbindWire).toHaveBeenCalledWith('gp-agent', 'gp-1');
    expect(deps.markBindingRemovedByUser).toHaveBeenCalledWith('gp-agent', 'gp-1');
  });

  it('enforces home-aware redaction, list byte caps, read error 409 mapping, key control-char rejection, and partial-commit 409 (#4664)', async () => {
    const home = os.homedir();

    // Fix 5 + Fix 6: readConnectionSources, readTargetCanvases, readAgentTarget map failures to 409 with home+secret redaction
    const failingHost = createAnnexConnectionsParityHost(makeDeps({
      listConnectionSources: vi.fn(async () => { throw new Error(`Failed reading ${home}/sources.json token=sk-secret1234567890123456`); }),
      resolveTargetCanvasIndex: vi.fn(async () => { throw new Error(`Failed reading ${home}/canvas.json token=sk-secret1234567890123456`); }),
      resolveAgentNavigationTarget: vi.fn(async () => { throw new Error(`Failed reading ${home}/agents.json token=sk-secret1234567890123456`); }),
      removeConnectionSource: vi.fn(async () => ({ ok: false as const, error: `Failed at ${home}/store.json token=sk-secret1234567890123456` })),
    }));
    for (const res of [
      await failingHost.readConnectionSources('a1', () => true),
      await failingHost.readTargetCanvases('browser', 'v1', () => true),
      await failingHost.readAgentTarget('a1', () => true),
    ]) {
      expect(res.status).toBe(409);
      const raw = JSON.stringify(res.body);
      expect(raw).not.toContain(home);
      expect(raw).not.toContain('sk-secret1234567890123456');
      expect(raw).toContain('<home>/');
    }
    const removeFailRes = await failingHost.removeConnectionSourceForRemote({ agentId: 'a1', targetId: 'a2', kind: 'user_link' }, () => true);
    expect(removeFailRes.status).toBe(200);
    const removeFailRaw = JSON.stringify(removeFailRes.body);
    expect(removeFailRaw).not.toContain(home);
    expect(removeFailRaw).not.toContain('sk-secret1234567890123456');
    expect(removeFailRaw).toContain('<home>/store.json');

    // Fix 6: host-side 2 MiB byte cap returns 413 response_too_large on list reads
    const hugeLabel = 'x'.repeat(2_200_000);
    const hugeHost = createAnnexConnectionsParityHost(makeDeps({
      getAllBindings: vi.fn(() => [{ agentId: 'a1', targetId: 'a2', targetKind: 'agent' as const, label: hugeLabel }]),
    }));
    expect(await hugeHost.readBindings(() => true)).toEqual({ status: 413, body: { error: 'response_too_large' } });

    // Fix 7: instruction keys with ASCII control characters rejected with 400
    const host = createAnnexConnectionsParityHost(makeDeps());
    for (const badKey of ['send\nmessage', 'send\x00message', 'send\tmessage']) {
      expect(await host.previewConnectionGuidanceForRemote({
        agentId: 'a1', targetId: 'a2', instructions: { [badKey]: 'Rule' },
      }, () => true)).toEqual({ status: 400, body: { error: 'invalid_instructions' } });
      expect(await host.saveConnectionGuidanceForRemote({
        agentId: 'a1', targetId: 'a2', request: { instructions: { [badKey]: 'Rule' }, revision: 'rev-1' },
      }, () => true)).toEqual({ status: 400, body: { error: 'invalid_guidance_request' } });
      expect(await host.setWireInstructionsForRemote({
        agentId: 'a1', targetId: 'a2', instructions: { [badKey]: 'Rule' },
      }, () => true)).toEqual({ status: 400, body: { error: 'invalid_instructions' } });
    }

    // Fix 8: revoked request whose removal partly committed returns 409 committed, not 403
    let ok = true;
    const partialSourceHost = createAnnexConnectionsParityHost(makeDeps({
      removeConnectionSource: vi.fn(async (_a, _t, _k, precondition) => {
        precondition?.atomicCommitted?.('');
        ok = false;
        return { ok: false as const, error: 'second step failed' };
      }),
    }));
    expect(await partialSourceHost.removeConnectionSourceForRemote(
      { agentId: 'a1', targetId: 'a2', kind: 'card_link' },
      () => ok,
    )).toEqual({ status: 409, body: { error: 'connections_committed_connection_changed', committed: true } });

    // Fix 8: partial commit followed by ConnectionsAuthorizationRevokedError returns 409 committed
    ok = true;
    const partialThrowHost = createAnnexConnectionsParityHost(makeDeps({
      removeSourceAcrossMachines: vi.fn(async (_a, _addr, _k, precondition) => {
        precondition?.atomicCommitted?.('');
        ok = false;
        throw new ConnectionsAuthorizationRevokedError();
      }),
    }));
    const peerFp = 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99';
    expect(await partialThrowHost.removeRemoteSourceForRemote(
      { agentId: 'a1', address: `a2@${peerFp}`, kind: 'card_link' },
      () => ok,
    )).toEqual({ status: 409, body: { error: 'connections_committed_connection_changed', committed: true } });

    // Revocation before any commit returns 403 authorization_revoked
    ok = true;
    const preCommitRevokeHost = createAnnexConnectionsParityHost(makeDeps({
      removeConnectionSource: vi.fn(async (_a, _t, _k, precondition) => {
        ok = false;
        precondition?.check();
        return { ok: true as const, remaining: [], stillConnected: false };
      }),
    }));
    expect(await preCommitRevokeHost.removeConnectionSourceForRemote(
      { agentId: 'a1', targetId: 'a2', kind: 'card_link' },
      () => ok,
    )).toEqual({ status: 403, body: { error: 'authorization_revoked' } });
  });

  it('audits a tool change only once it is made (#5089)', async () => {
    const body = { agentId: 'a1', targetId: 'gp-1', disabledTools: ['post_bulletin'] };

    const failedDeps = makeDeps({ applyConnectionTools: vi.fn(async () => { throw new Error('EACCES'); }) });
    expect((await createAnnexConnectionsParityHost(failedDeps).setDisabledToolsForRemote(body, () => true)).status).toBe(409);
    expect(failedDeps.auditChanged).not.toHaveBeenCalled();

    const namedDeps = makeDeps();
    const named = createAnnexConnectionsParityHost(namedDeps);
    expect((await named.setDisabledToolsForRemote({ ...body, options: { turnOn: ['read_topic'] } }, () => true)).status).toBe(200);
    expect(namedDeps.applyConnectionTools).toHaveBeenLastCalledWith(body.agentId, body.targetId, body.disabledTools, expect.objectContaining({ turnOn: ['read_topic'] }));
    expect((await named.setDisabledToolsForRemote({ ...body, options: { turnOn: 'read_topic' } }, () => true)).status).toBe(400);

    const savedDeps = makeDeps();
    expect((await createAnnexConnectionsParityHost(savedDeps).setDisabledToolsForRemote(body, () => true)).status).toBe(200);
    expect(savedDeps.auditChanged).toHaveBeenCalledExactlyOnceWith('agent', 'agent.mcp_binding.disabled_tools', 'a1');

    const committedDeps = makeDeps({
      applyConnectionTools: vi.fn(async (_agentId, _targetId, _tools, options) => {
        options?.precondition?.atomicCommitted?.('');
        throw new Error('failed after the save');
      }),
    });
    expect((await createAnnexConnectionsParityHost(committedDeps).setDisabledToolsForRemote(body, () => true)).status).toBe(409);
    expect(committedDeps.auditChanged).toHaveBeenCalledExactlyOnceWith('agent', 'agent.mcp_binding.disabled_tools', 'a1');
  });
});
