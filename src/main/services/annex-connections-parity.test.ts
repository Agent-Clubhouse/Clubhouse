import * as os from 'os';
import { describe, expect, it, vi } from 'vitest';
import { CONNECTIONS_PARITY_LIMITS } from '../../shared/remote-connections-parity';
import { readSetDisabledToolsReply } from '../../shared/__test-utils__/set-disabled-tools-reply';
import { ConnectionsAuthorizationRevokedError, isConnectionsAuthRevokedError } from './connection-auth-fence';
import { MemberEnableUnavailableError } from './connection-grants';
import type { ConnectionCommitPrecondition } from './connection-grants-store';
import { GroupProjectHostError } from './group-project-host';
import type { ParityReply } from './annex-parity-routes';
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

describe('annex-connections-parity access and changes', () => {
  type Host = ReturnType<typeof createAnnexConnectionsParityHost>;
  type Service = keyof AnnexConnectionsParityDeps;
  type Ask = (host: Host, authorized: () => boolean) => Promise<ParityReply>;
  const yes = () => true;
  const refused = (error: string, status = 400) => ({ status, body: { error } });
  const REVOKED = refused('authorization_revoked', 403);
  const CHANGED = { status: 409, body: { error: 'connections_committed_connection_changed', committed: true } };
  const PEER = 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99';
  const DIRTY = `EIO at ${os.homedir()}/store.json token=sk-secret1234567890123456`;
  const clean = expect.stringMatching(/^EIO at <home>\/store\.json (?!.*sk-secret)/);
  const guardOf = (args: unknown[]): ConnectionCommitPrecondition => {
    const last = args.at(-1) as ConnectionCommitPrecondition | { precondition: ConnectionCommitPrecondition };
    return 'precondition' in last ? last.precondition : last;
  };
  const failing = (error: unknown) => vi.fn(async () => { throw error; });

  const READS: Array<[string, Service, string | null, Ask]> = [
    ['readBindings', 'getAllBindings', null, (h, a) => h.readBindings(a)],
    ['readToolConnections', 'listToolConnections', null, (h, a) => h.readToolConnections(a)],
    ['readDispatcherLinks', 'listDispatcherLinks', 'dispatcher_links_unreadable', (h, a) => h.readDispatcherLinks(a)],
    ['readConnectionSources', 'listConnectionSources', 'connection_sources_unreadable', (h, a) => h.readConnectionSources('a1', a)],
    ['readCardTargets', 'listConnectionPickerTargets', 'card_targets_unreadable', (h, a) => h.readCardTargets('a1', a)],
    ['readTargetCanvases', 'resolveTargetCanvasIndex', 'target_canvases_unreadable', (h, a) => h.readTargetCanvases('browser', 'v1', a)],
    ['readCanvasNavigation', 'readTargetCanvasForNavigation', 'canvas_navigation_unavailable', (h, a) => h.readCanvasNavigation('browser', 'v1', 'p1', a)],
    ['readAgentTarget', 'resolveAgentNavigationTarget', 'agent_target_unreadable', (h, a) => h.readAgentTarget('a1', a)],
    ['readConnectionGuidance', 'getConnectionGuidance', 'connection_guidance_unavailable', (h, a) => h.readConnectionGuidance('a1', 'a2', a)],
    ['readConnectionToolCatalog', 'getConnectionGuidanceCatalog', 'connection_tool_catalog_unavailable', (h, a) => h.readConnectionToolCatalog('a1', 'a2', a)],
    ['previewConnectionGuidanceForRemote', 'previewConnectionGuidance', 'connection_guidance_preview_unavailable', (h, a) => h.previewConnectionGuidanceForRemote({ agentId: 'a1', targetId: 'a2', instructions: {} }, a)],
  ];

  it.each(READS)('%s answers nobody whose access ended, and names its failure without paths or secrets', async (_name, service, error, ask) => {
    for (const fails of [false, true]) {
      let still = true;
      const deps = makeDeps();
      const real = deps[service] as (...args: unknown[]) => unknown;
      Object.assign(deps, { [service]: (...args: unknown[]) => { still = false; if (fails) throw new Error(DIRTY); return real(...args); } });
      expect(await ask(createAnnexConnectionsParityHost(deps), () => still)).toEqual(REVOKED);
    }
    const untouched = makeDeps();
    expect(await ask(createAnnexConnectionsParityHost(untouched), () => false)).toEqual(REVOKED);
    for (const dep of Object.values(untouched)) expect(dep).not.toHaveBeenCalled();
    const fail = (cause: unknown) => ask(createAnnexConnectionsParityHost(makeDeps({ [service]: () => { throw cause; } })), yes);
    if (error === null) return void await expect(fail(new Error('EIO'))).rejects.toThrow('EIO');
    expect(await fail(new Error(DIRTY))).toEqual({ status: 409, body: { error, message: clean } });
    expect(await fail('text')).toEqual({ status: 409, body: { error, message: expect.stringMatching(/^\w.* (could not be (read|resolved)|failed)\.$/) } });
  });

  it('allows more for guidance than for a list, but not everything', async () => {
    const big = 'x'.repeat(CONNECTIONS_PARITY_LIMITS.maxResponseBytes);
    const huge = 'x'.repeat(CONNECTIONS_PARITY_LIMITS.maxGuidanceResponseBytes);
    const TOO_LARGE = refused('response_too_large', 413);
    const ask = async (text: string) => {
      const answer = async () => ({ text }) as never;
      const host = createAnnexConnectionsParityHost(makeDeps({ getConnectionGuidance: answer, saveConnectionGuidance: answer, previewConnectionGuidance: () => ({ text }), listConnectionSources: answer }));
      return {
        sources: (await host.readConnectionSources('a1', yes)).status,
        guidance: [await host.readConnectionGuidance('a1', 'a2', yes), await host.previewConnectionGuidanceForRemote({ agentId: 'a1', targetId: 'a2', instructions: {} }, yes),
          await host.saveConnectionGuidanceForRemote({ agentId: 'a1', targetId: 'a2', request: { instructions: {}, revision: 'r' } }, yes)],
      };
    };
    const { sources, guidance } = await ask(big);
    expect([sources, ...guidance.map(({ status }) => status)]).toEqual([413, 200, 200, 200]);
    expect((await ask(huge)).guidance).toEqual([TOO_LARGE, TOO_LARGE, TOO_LARGE]);
  });

  it('hides what a store and an index say about this computer, and passes the rest on', async () => {
    const hits = [{ canvasId: 'c1', name: 'Home', viewId: 'v1', nodeName: 'n' }];
    const index = { stores: [{ scope: 'app' as const, hits, error: DIRTY }, { scope: 'app' as const, hits }], groupProjects: [], error: DIRTY };
    const read = async (value: object) => (await createAnnexConnectionsParityHost(makeDeps({ resolveTargetCanvasIndex: async () => value as never })).readTargetCanvases('browser', 'v1', yes)).body;
    expect(await read(index)).toEqual({ stores: [{ scope: 'app', hits, error: clean }, { scope: 'app', hits }], groupProjects: [], error: clean });
    expect(await read({ stores: [] })).toEqual({ stores: [] });
  });

  type Write = [name: string, service: Service, error: string, body: Record<string, unknown>, ask: (host: Host, body: unknown, authorized: () => boolean) => Promise<ParityReply>];
  const WRITES: Write[] = [
    ['saveConnectionGuidance', 'saveConnectionGuidance', 'connection_guidance_save_refused', { agentId: 'a1', targetId: 'a2', request: { instructions: {}, revision: 'r' } }, (h, b, a) => h.saveConnectionGuidanceForRemote(b, a)],
    ['addCardConnection', 'addCardConnection', 'card_connection_refused', { agentId: 'a1', targetId: 'gp-1', targetKind: 'group-project', twoWay: false, allow: [], allowBack: [] }, (h, b, a) => h.addCardConnectionForRemote(b, a)],
    ['makeTwoWay', 'makeTwoWay', 'make_two_way_refused', { fromAgentId: 'a1', toAgentId: 'a2' }, (h, b, a) => h.makeTwoWayForRemote(b, a)],
    ['setDisabledTools', 'applyConnectionTools', 'set_disabled_tools_refused', { agentId: 'a1', targetId: 'gp-1', disabledTools: ['x'] }, (h, b, a) => h.setDisabledToolsForRemote(b, a)],
    ['setLocalWake', 'setLocalWake', 'set_local_wake_refused', { fromAgentId: 'a1', toAgentId: 'a2', on: true }, (h, b, a) => h.setLocalWakeForRemote(b, a)],
    ['removeConnectionSource', 'removeConnectionSource', 'remove_connection_source_refused', { agentId: 'a1', targetId: 'a2', kind: 'card_link' }, (h, b, a) => h.removeConnectionSourceForRemote(b, a)],
    ['setToolsAcrossMachines', 'setToolsAcrossMachines', 'set_remote_tools_refused', { agentId: 'a1', address: `a2@${PEER}`, outgoing: true, disabledTools: [] }, (h, b, a) => h.setToolsAcrossMachinesForRemote(b, a)],
    ['removeRemoteSource', 'removeSourceAcrossMachines', 'remove_remote_source_refused', { agentId: 'a1', address: `a2@${PEER}`, kind: 'tool_link' }, (h, b, a) => h.removeRemoteSourceForRemote(b, a)],
    ['bindWire', 'bindToGroupProject', 'bind_wire_refused', { agentId: 'a1', target: { targetId: 'gp-1', targetKind: 'group-project', label: 'G' } }, (h, b, a) => h.bindWireForRemote(b, a)],
  ];

  it.each(WRITES)('%s changes nothing once access has ended, whatever the service makes of that', async (_name, service, _error, body, ask) => {
    for (const ask4 of ['prepare', 'check'] as const) {
      let still = true;
      const changed = vi.fn();
      const deps = makeDeps({ [service]: vi.fn(async (...args: unknown[]) => { still = false; await guardOf(args)[ask4](); changed(); }) });
      expect(await ask(createAnnexConnectionsParityHost(deps), body, () => still)).toEqual(REVOKED);
      expect(changed).not.toHaveBeenCalled();
    }
    // Access is back by the time the service has given up. It did give up, though.
    let ended = false;
    const back = makeDeps({ [service]: vi.fn(async (...args: unknown[]) => {
      ended = true;
      try { guardOf(args).check(); } catch (error) {
        expect(isConnectionsAuthRevokedError(error)).toBe(true);
        ended = false;
        throw error;
      }
    }) });
    expect(await ask(createAnnexConnectionsParityHost(back), body, () => !ended)).toEqual(REVOKED);
    // The same, but something was saved before.
    ended = false;
    const partly = makeDeps({ [service]: vi.fn(async (...args: unknown[]) => {
      guardOf(args).committed?.([]);
      ended = true;
      try { guardOf(args).check(); } finally { ended = false; }
    }) });
    expect(await ask(createAnnexConnectionsParityHost(partly), body, () => !ended)).toEqual(CHANGED);
    const deps = makeDeps();
    expect(await ask(createAnnexConnectionsParityHost(deps), body, () => false)).toEqual(REVOKED);
    expect(deps[service]).not.toHaveBeenCalled();
  });

  it.each(WRITES)('%s says it was changed when access ends after the first save, also when the rest fails', async (_name, service, _error, body, ask) => {
    for (const says of ['atomicCommitted', 'committed'] as const) {
      for (const then of ['returns', 'fails', 'is stopped'] as const) {
        let still = true;
        const deps = makeDeps({ [service]: vi.fn(async (...args: unknown[]) => {
          if (says === 'committed') guardOf(args).committed?.([]); else guardOf(args).atomicCommitted?.('');
          still = false;
          if (then === 'fails') throw new Error(DIRTY);
          if (then === 'is stopped') guardOf(args).check();
          return { ok: false, error: 'half' };
        }) });
        expect(await ask(createAnnexConnectionsParityHost(deps), body, () => still)).toEqual(CHANGED);
      }
    }
  });

  it.each(WRITES)('%s names its failure without paths or secrets', async (name, service, error, body, ask) => {
    const fail = (cause: unknown) => ask(createAnnexConnectionsParityHost(makeDeps({ [service]: failing(cause) })), body, yes);
    expect(await fail(new Error(DIRTY))).toEqual({ status: 409, body: { error, message: clean } });
    expect(await fail('text')).toEqual({ status: 409, body: { error, message: expect.stringMatching(/^(Could not .*|Connection guidance could not be saved)\.?$/) } });
    let still = true;
    const ending = makeDeps({ [service]: vi.fn(async () => { still = false; throw new Error(DIRTY); }) });
    expect(await ask(createAnnexConnectionsParityHost(ending), body, () => still)).toEqual(REVOKED);
    if (name === 'setDisabledTools') expect(ending.copyMemberToolState).not.toHaveBeenCalled();
  });

  it.each(WRITES)('%s says it was changed when access ends with it', async (name, service, _error, body, ask) => {
    let still = true;
    const deps = makeDeps();
    const real = deps[service] as (...args: unknown[]) => Promise<unknown>;
    Object.assign(deps, { [service]: async (...args: unknown[]) => { const done = await real(...args); still = false; return done; } });
    expect(await ask(createAnnexConnectionsParityHost(deps), body, () => still)).toEqual(CHANGED);
    if (name === 'setDisabledTools') expect(deps.copyMemberToolState).not.toHaveBeenCalled();
  });

  it('refuses what it cannot read before asking anything', async () => {
    const deps = makeDeps();
    const host = createAnnexConnectionsParityHost(deps);
    const wire = { agentId: 'a1', targetId: 'a2' };
    const across = { agentId: 'a1', address: `a2@${PEER}` };
    const target = { targetId: 'v', targetKind: 'browser', label: 'B' };
    const cases: Array<[(body: unknown) => Promise<ParityReply>, Record<string, unknown>, Array<[object, string]>]> = [
      [(b) => host.previewConnectionGuidanceForRemote(b, yes), { ...wire, instructions: {} }, [[{ agentId: '' }, 'invalid_agent_id'], [{ targetId: '' }, 'invalid_target_id'], [{ instructions: null }, 'invalid_instructions']]],
      [(b) => host.saveConnectionGuidanceForRemote(b, yes), { ...wire, request: { instructions: {}, revision: 'r' } }, [[{ agentId: 5 }, 'invalid_agent_id'], [{ targetId: 5 }, 'invalid_target_id'], [{ request: {} }, 'invalid_guidance_request']]],
      [(b) => host.setWireInstructionsForRemote(b, yes), { ...wire, instructions: {} }, [[{ agentId: 5 }, 'invalid_agent_id'], [{ targetId: 5 }, 'invalid_target_id'], [{ instructions: { a: 1 } }, 'invalid_instructions']]],
      [(b) => host.makeTwoWayForRemote(b, yes), { fromAgentId: 'a1', toAgentId: 'a2' }, [[{ fromAgentId: '' }, 'invalid_agent_id'], [{ toAgentId: '' }, 'invalid_agent_id']]],
      [(b) => host.setDisabledToolsForRemote(b, yes), { ...wire, disabledTools: [] }, [[{ agentId: 5 }, 'invalid_agent_id'], [{ targetId: 5 }, 'invalid_target_id'], [{ disabledTools: 'x' }, 'invalid_disabled_tools'], [{ disabledTools: Array(101).fill('t') }, 'invalid_disabled_tools'],
        ...[null, [], { x: 1 }, { restore: 1 }, { start: 'x' }, { turnOn: [''] }].map((options): [object, string] => [{ options }, 'invalid_options'])]],
      [(b) => host.setLocalWakeForRemote(b, yes), { fromAgentId: 'a1', toAgentId: 'a2', on: true }, [[{ fromAgentId: '' }, 'invalid_agent_id'], [{ toAgentId: '' }, 'invalid_agent_id'], [{ on: 1 }, 'invalid_wake_flag']]],
      [(b) => host.removeConnectionSourceForRemote(b, yes), { ...wire, kind: 'canvas' }, [[{ agentId: 5 }, 'invalid_agent_id'], [{ targetId: 5 }, 'invalid_target_id'], [{ kind: 'x' }, 'invalid_source_kind']]],
      [(b) => host.setToolsAcrossMachinesForRemote(b, yes), { ...across, outgoing: true, disabledTools: [] }, [[{ agentId: 5 }, 'invalid_agent_id'], [{ address: '' }, 'invalid_address'], [{ outgoing: 'x' }, 'invalid_direction'], [{ disabledTools: Array(51).fill('t') }, 'invalid_disabled_tools']]],
      [(b) => host.removeRemoteSourceForRemote(b, yes), { ...across, kind: 'tool_link' }, [[{ agentId: 5 }, 'invalid_agent_id'], [{ address: '' }, 'invalid_address'], [{ kind: 'x' }, 'invalid_remote_source_kind']]],
      [(b) => host.bindWireForRemote(b, yes), { agentId: 'a1', target }, [[{ agentId: 5 }, 'invalid_agent_id'], [{ target: null }, 'invalid_bind_target'], [{ cause: 'x' }, 'invalid_bind_cause']]],
      [(b) => host.unbindWireForRemote(b, yes), wire, [[{ agentId: 5 }, 'invalid_agent_id'], [{ targetId: 5 }, 'invalid_target_id'], [{ cause: 'x' }, 'invalid_unbind_cause']]],
    ];
    for (const [ask, body, wrong] of cases) {
      const wholes: unknown[] = [null, [], 'x', { ...body, x: 1 }];
      for (const whole of wholes) expect(await ask(whole)).toEqual(refused('invalid_body'));
      for (const [part, error] of wrong) expect(await ask({ ...body, ...part })).toEqual(refused(error));
    }
    expect(await host.addCardConnectionForRemote({}, yes)).toEqual(refused('invalid_card_connection'));
    expect(await host.readConnectionGuidance('a1', '', yes)).toEqual(refused('invalid_target_id'));
    expect(await host.readConnectionToolCatalog('', 'a2', yes)).toEqual(refused('invalid_agent_id'));
    for (const dep of Object.values(deps)) expect(dep).not.toHaveBeenCalled();
  });

  it('hands on what it was given, and changes no plugin connection', async () => {
    const deps = makeDeps();
    const host = createAnnexConnectionsParityHost(deps);
    const guard = expect.objectContaining({ check: expect.any(Function) });
    await host.setLocalWakeForRemote({ fromAgentId: 'a1', toAgentId: 'a2', on: false }, yes);
    expect(deps.setLocalWake).toHaveBeenCalledWith('a1', 'a2', false, guard);
    await host.makeTwoWayForRemote({ fromAgentId: 'a1', toAgentId: 'a2' }, yes);
    expect(deps.makeTwoWay).toHaveBeenCalledWith('a1', 'a2', guard);
    expect(vi.mocked(deps.auditChanged).mock.calls).toEqual([['agent', 'agent.mcp_binding.disabled_tools', 'a1'], ['agent', 'agent.mcp_binding.link', 'a1']]);
    await host.setToolsAcrossMachinesForRemote({ agentId: 'a1', address: `a2@${PEER}`, outgoing: false, disabledTools: ['t'] }, yes);
    expect(deps.setToolsAcrossMachines).toHaveBeenCalledWith('a1', `a2@${PEER}`, false, ['t'], guard);
    await host.setDisabledToolsForRemote({ agentId: 'a1', targetId: 'a2', disabledTools: ['t'], options: { start: true } }, yes);
    expect(vi.mocked(deps.applyConnectionTools).mock.calls[0]).toEqual(['a1', 'a2', ['t'], { restore: false, start: true, precondition: guard, refuseUnappliedEnable: true, queuedAs: expect.any(Function) }]);
    await host.readCanvasNavigation('browser', 'v1', 'p1', yes);
    expect(deps.readTargetCanvasForNavigation).toHaveBeenCalledWith('browser', 'v1', 'p1');

    const plugin = { agentId: 'plug-agent', targetId: 'plug-1' };
    expect(await host.setDisabledToolsForRemote({ ...plugin, disabledTools: [] }, yes)).toEqual(refused('plugin_binding_forbidden', 403));
    expect(deps.applyConnectionTools).toHaveBeenCalledTimes(1);
    // Another connection of the same agent is no plugin's.
    expect((await host.setDisabledToolsForRemote({ ...plugin, targetId: 'a2', disabledTools: [] }, yes)).status).toBe(200);
  });

  it('says that instructions were changed when access ends with the change', async () => {
    let still = true;
    const deps = makeDeps({ restoreInstructions: vi.fn(() => { still = false; }) });
    const host = createAnnexConnectionsParityHost(deps);
    const body = { agentId: 'a1', targetId: 'a2', instructions: { '*': 'x' } };
    expect(await host.setWireInstructionsForRemote(body, () => still)).toEqual(CHANGED);
    expect(await host.setWireInstructionsForRemote(body, () => still)).toEqual(REVOKED);
    expect(deps.restoreInstructions).toHaveBeenCalledTimes(1);
  });

  it('looks for the exact card a caller means', async () => {
    const card = { agentId: 'a1', targetId: 'x', targetKind: 'agent', machineId: PEER, twoWay: false, allow: [], allowBack: [] };
    const target = { id: 'x', name: 'X', kind: 'agent' as const, machineId: PEER, controllerOf: 'd' };
    const add = async (found: object, asked: object = card) => (
      await createAnnexConnectionsParityHost(makeDeps({ listConnectionPickerTargets: async () => ({ targets: [{ ...target, ...found }], machines: [] }) })).addCardConnectionForRemote(asked, yes)
    ).status;
    expect(await add({})).toBe(409);
    for (const other of [{ id: 'y' }, { kind: 'dispatcher' }, { machineId: undefined }, { machineId: PEER.replace('aa', 'ab') }, { controllerOf: undefined }]) expect(await add(other)).toBe(200);
    expect(await add({ machineId: undefined }, { ...card, machineId: undefined })).toBe(200);
  });

  it('binds a wire in the order that keeps it, and tells the others only when that did not', async () => {
    const body = { agentId: 'a1', target: { targetId: 'v', targetKind: 'browser', label: 'B' } };
    for (const isNew of [true, false]) {
      const deps = makeDeps({ bindWire: vi.fn(() => isNew) });
      expect(await createAnnexConnectionsParityHost(deps).bindWireForRemote(body, yes)).toEqual({ status: 200, body: { result: null } });
      expect(vi.mocked(deps.clearBindingRemovedByUser).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(deps.bindWire).mock.invocationCallOrder[0]);
      expect(deps.broadcastBindingsChanged).toHaveBeenCalledTimes(isNew ? 0 : 1);
      expect(deps.bindToGroupProject).not.toHaveBeenCalled();
    }
    const group = { agentId: 'a1', target: { targetId: 'gp-1', targetKind: 'group-project', label: 'G' }, cause: 'restore' };
    let still = true;
    const bind = async (run: (hooks: Parameters<AnnexConnectionsParityDeps['bindToGroupProject']>[3]) => void) => {
      still = true;
      const deps = makeDeps({ bindToGroupProject: vi.fn(async (_id, _agent, _cause, hooks) => { run(hooks); return { refused: 'x' } as never; }) });
      return { deps, reply: await createAnnexConnectionsParityHost(deps).bindWireForRemote(group, () => still) };
    };
    const joined = await bind((hooks) => { hooks.joined(); still = false; });
    expect(joined.reply).toEqual(CHANGED);
    expect(joined.deps.broadcastBindingsChanged).toHaveBeenCalledTimes(1);
    expect(joined.deps.bindToGroupProject).toHaveBeenCalledWith('gp-1', 'a1', 'restore', expect.any(Object));
    const late = await bind((hooks) => { still = false; hooks.bindNow(); });
    expect(late.reply).toEqual(REVOKED);
    expect(late.deps.bindWire).not.toHaveBeenCalled();
    expect((await bind(() => { still = false; })).reply).toEqual(REVOKED);
    expect((await bind(() => {})).reply).toEqual({ status: 200, body: { result: { refused: 'x' } } });
  });

  it('does not claim a removal that was refused', async () => {
    let still = true;
    const host = createAnnexConnectionsParityHost(makeDeps({ removeConnectionSource: async () => { still = false; return { ok: false, error: 'no' }; } }));
    expect(await host.removeConnectionSourceForRemote({ agentId: 'a1', targetId: 'a2', kind: 'card_link' }, () => still)).toEqual(REVOKED);
  });

  it('keeps or removes a wire as the app itself would', async () => {
    const group = vi.fn(() => [{ agentId: 'a1', targetId: 'gp-1', targetKind: 'group-project' as const, label: 'G' }]);
    const unbind = async (overrides: Partial<AnnexConnectionsParityDeps>, cause?: string, authorized = yes) => {
      const deps = makeDeps({ getBindingsForAgent: group, isMembershipManaged: vi.fn(async () => true), ...overrides });
      return { deps, reply: await createAnnexConnectionsParityHost(deps).unbindWireForRemote({ agentId: 'a1', targetId: 'gp-1', ...(cause && { cause }) }, authorized) };
    };
    const held = await unbind({ keepHeldBinding: vi.fn(() => true) });
    expect(held.reply.body).toEqual({ kept: false });
    expect(held.deps.keepHeldBinding).not.toHaveBeenCalled();
    const federated = await unbind({ isFederationDirection: () => true });
    expect(federated.reply.body).toEqual({ kept: true });
    expect(federated.deps.unbindWire).not.toHaveBeenCalled();
    const cleanup = await unbind({ isRemovalUnsaved: async () => true }, 'canvas-cleanup');
    expect(cleanup.reply.body).toEqual({ kept: false, removalNotSaved: true });
    expect(cleanup.deps.excludeMember).not.toHaveBeenCalled();
    expect((await unbind({ isMembershipManaged: async () => false })).deps.excludeMember).not.toHaveBeenCalled();
    const elsewhere = await unbind({ getBindingsForAgent: () => [{ agentId: 'a1', targetId: 'gp-2', targetKind: 'group-project', label: 'G' }] });
    expect(elsewhere.deps.isMembershipManaged).not.toHaveBeenCalled();
    expect((await unbind({ excludeMember: failing('text') })).reply).toEqual({ status: 409, body: { error: 'unbind_group_exclude_failed', message: 'Could not exclude agent from group project.', unbound: true } });
    await expect(unbind({ isRemovalUnsaved: failing(new Error('EIO')) })).rejects.toThrow('EIO');
    for (const last of ['isMembershipManaged', 'excludeMember', 'isRemovalUnsaved'] as const) {
      for (const fails of [false, true]) {
        let still = true;
        const { deps, reply } = await unbind({ [last]: vi.fn(async () => { still = false; if (fails) throw new Error('EIO'); return true; }) }, undefined, () => still);
        expect(reply).toEqual(CHANGED);
        expect(deps.unbindWire).toHaveBeenCalledTimes(1);
      }
    }
  });

  describe('a tool change', () => {
    const body = { agentId: 'a1', targetId: 'gp-1', disabledTools: ['x'] };
    const change = (deps: Partial<AnnexConnectionsParityDeps>, authorized = yes) => createAnnexConnectionsParityHost(makeDeps(deps)).setDisabledToolsForRemote(body, authorized);
    const queued = (then: () => void = () => {}) => vi.fn(async (_agent: string, _target: string, tools: string[], options?: { queuedAs?: (id: string) => void }) => { options?.queuedAs?.('op-1'); then(); return tools; });
    const state = { disabledTools: ['x'], keptOff: ['x'] };

    it('says what is off now, and what still waits for the group project’s computer', async () => {
      expect(await change({ copyMemberToolState: async () => ({ ...state, unconfirmed: true }) })).toEqual({ status: 200, body: { ok: true, disabledTools: ['x'], unconfirmed: true } });
      expect(await change({ applyConnectionTools: queued() })).toEqual({ status: 200, body: { ok: true, waitingForHost: true, operationId: 'op-1' } });
      expect(await change({ applyConnectionTools: queued(), copyMemberToolState: async () => ({ ...state, waitingForHost: true, operationId: 'op-0' }) })).toEqual({ status: 200, body: { ok: true, disabledTools: ['x'], waitingForHost: true, operationId: 'op-1' } });
      expect(await change({ copyMemberToolState: failing(new Error(DIRTY)) })).toEqual({ status: 200, body: { ok: true, unconfirmed: true } });
    });

    it('tells a refusal from an outcome nobody knows', async () => {
      const fails = (error: unknown, copyMemberToolState: AnnexConnectionsParityDeps['copyMemberToolState'] = async () => state) => change({ applyConnectionTools: failing(error), copyMemberToolState });
      expect(await fails(new MemberEnableUnavailableError())).toEqual({ status: 409, body: { error: 'set_disabled_tools_enable_unavailable', message: expect.stringContaining('Nothing was changed') } });
      const refusal = new GroupProjectHostError('read_only', DIRTY);
      expect(await fails(refusal)).toEqual({ status: 409, body: { error: 'set_disabled_tools_refused', message: expect.stringMatching(/^This group project is read-only.*stay off/), ...state } });
      expect(await fails(new Error(DIRTY))).toMatchObject({ body: { error: 'set_disabled_tools_unconfirmed', message: expect.not.stringContaining('EIO') } });
      expect(await fails(new GroupProjectHostError('outcome_unknown', 'Not known.'), async () => undefined)).toEqual({ status: 409, body: { error: 'set_disabled_tools_unconfirmed', message: 'Not known.' } });
      expect(await fails(Object.assign(new Error('z'), { operationId: 'op-9' }), async () => undefined)).toMatchObject({ body: { error: 'set_disabled_tools_unconfirmed', operationId: 'op-9' } });
      expect(await change({ applyConnectionTools: queued(() => { throw new Error('z'); }) })).toMatchObject({ body: { error: 'set_disabled_tools_unconfirmed', operationId: 'op-1' } });
      const unread = await fails(refusal, failing(new Error('EIO')));
      expect(unread.body).toEqual({ error: 'set_disabled_tools_refused', message: 'This group project is read-only on that computer.' });
    });

    it('hears that access ended while its outcome was read', async () => {
      for (const [applied, reply] of [[async () => [], CHANGED], [failing(new Error('z')), REVOKED]] as const) {
        for (const reads of [async () => state, failing(new Error('EIO'))]) {
          let still = true;
          expect(await change({ applyConnectionTools: applied, copyMemberToolState: async () => { still = false; return reads(); } }, () => still)).toEqual(reply);
        }
      }
    });
  });
});

describe('reading the answer to a tool change', () => {
  const read = (status: number, body: object) => readSetDisabledToolsReply(status, JSON.stringify(body));
  const failure = (status: number, body: object): unknown => {
    try { return read(status, body); } catch (error) { return error; }
  };

  it('passes on a pending switch change as pending, and a refusal’s own words', () => {
    const pending = { ok: true, disabledTools: ['post_bulletin'], waitingForHost: true };
    expect(read(200, pending)).toEqual(pending);
    expect(() => read(409, { error: 'set_disabled_tools_unconfirmed', message: 'The host may have applied this change.', disabledTools: ['post_bulletin'] })).toThrow('The host may have applied this change.');
  });

  it('doesn’t read a code it doesn’t know as a refusal, or pass on its words', () => {
    expect(failure(409, { error: 'something_newer', message: 'Refused by /Users/someone', operationId: 'op-2', disabledTools: ['clear_topic'], keptOff: [] })).toMatchObject({
      outcome: 'unknown', message: 'It isn’t known whether the switches changed. Check them on the other computer before making a new change.',
      details: { code: 'something_newer', operationId: 'op-2', disabledTools: ['clear_topic'], keptOff: [] },
    });
  });

  // The same 409 means three different things; a status alone says none of them.
  it.each([
    ['unknown', 409, { error: 'set_disabled_tools_unconfirmed', operationId: 'op-1' }, 'set_disabled_tools_unconfirmed'],
    ['refused', 409, { error: 'set_disabled_tools_refused', keptOff: ['clear_topic'] }, 'set_disabled_tools_refused'],
    ['unchanged', 409, { error: 'set_disabled_tools_enable_unavailable' }, 'set_disabled_tools_enable_unavailable'],
    ['unchanged', 403, { error: 'authorization_revoked' }, 'authorization_revoked'],
    ['unchanged', 401, { error: 'unauthorized' }, 'unauthorized'],
    ['unchanged', 403, {}, undefined],
    ['unknown', 409, { error: 'connections_committed_connection_changed', committed: true }, 'connections_committed_connection_changed'],
    ['unknown', 500, { error: 'internal' }, 'internal'],
    ['unknown', 409, {}, undefined],
    ['unknown', 200, { ok: false }, undefined],
    ['unknown', 200, { ok: true, disabledTools: 'all' }, undefined],
  ])('reads a switch change as %s from a %i answering %o', (outcome, status, body, code) => {
    expect(failure(status, body)).toMatchObject({ name: 'SetDisabledToolsError', outcome, details: code ? { code } : {} });
  });
});
