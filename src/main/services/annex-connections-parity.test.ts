import { describe, expect, it, vi } from 'vitest';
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
      project: { id: 'p1', name: 'Proj', path: '/proj' },
      config: {
        id: 'a1',
        name: 'A1',
        color: 'indigo',
        orchestrator: 'claude-code',
        mcpConfigs: { gh: { '--token': 'ghp_1234567890abcdefghij123456', '--mode': 'safe' } },
        createdAt: '2026-01-01T00:00:00.000Z',
      },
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
    expect(JSON.stringify(agentRes.body)).not.toContain('ghp_1234567890abcdefghij123456');
    expect(JSON.stringify(agentRes.body)).toContain('safe');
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
    expect(deps.applyConnectionTools).toHaveBeenCalledWith('a1', 'a2', ['read_output'], { restore: true, start: false });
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

    // Mid-request revocation after isMembershipManaged prevents excludeMember and unbindWire
    let ok = true;
    const revokingDeps = makeDeps({
      getBindingsForAgent: vi.fn(() => [{ agentId: 'gp-agent', targetId: 'gp-1', targetKind: 'group-project' as const, label: 'G' }]),
      isMembershipManaged: vi.fn(async () => { ok = false; return true; }),
    });
    const revokingHost = createAnnexConnectionsParityHost(revokingDeps);
    expect(await revokingHost.unbindWireForRemote({ agentId: 'gp-agent', targetId: 'gp-1' }, () => ok))
      .toEqual({ status: 403, body: { error: 'authorization_revoked' } });
    expect(revokingDeps.excludeMember).not.toHaveBeenCalled();
    expect(revokingDeps.unbindWire).not.toHaveBeenCalled();

    // Unbind managed group project calls excludeMember + unbindWire + markBindingRemovedByUser
    expect(await host.unbindWireForRemote({ agentId: 'gp-agent', targetId: 'gp-1' }, () => true))
      .toEqual({ status: 200, body: { kept: false } });
    expect(deps.excludeMember).toHaveBeenCalledWith('gp-1', 'gp-agent');
    expect(deps.unbindWire).toHaveBeenCalledWith('gp-agent', 'gp-1');
    expect(deps.markBindingRemovedByUser).toHaveBeenCalledWith('gp-agent', 'gp-1');
  });
});
