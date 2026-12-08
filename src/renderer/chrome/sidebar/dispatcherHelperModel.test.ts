import { describe, it, expect } from 'vitest';
import type { InspectorControllerHelper } from '../../../shared/dispatcher-inspector';
import type { DispatcherHelperSummary } from '../../../shared/helper-ownership';
import { namespacedAgentId } from '../../stores/remoteProjectStore';
import {
  dedupeDispatcherHelpers,
  dispatcherHelperIdentityKey,
  reconcileDispatcherSidebarHelpers,
} from './dispatcherHelperModel';

const NOW = Date.parse('2026-12-08T10:00:00Z');

function ownershipHelper(
  over: Partial<DispatcherHelperSummary> & { agentId: string },
): DispatcherHelperSummary {
  return {
    name: 'Shared Helper',
    task: 'Check task',
    status: { state: 'idle', since: NOW, taps: 0, pendingTaps: 0 },
    ...over,
  };
}

function inspectorHelper(
  over: Partial<InspectorControllerHelper> & { agentId: string },
): InspectorControllerHelper {
  return {
    name: 'Shared Helper',
    status: 'running',
    provider: 'claude-code',
    model: 'sonnet',
    effort: null,
    createdAt: '2026-12-08T09:50:00Z',
    startedAt: NOW - 60_000,
    ...over,
  };
}

describe('dispatcherHelperModel (#5246)', () => {
  it('keys helper identities by machine and agentId, never by display name', () => {
    expect(dispatcherHelperIdentityKey('helper-h')).toBe('local:helper-h');
    expect(dispatcherHelperIdentityKey('helper-h', null)).toBe('local:helper-h');
    expect(dispatcherHelperIdentityKey('helper-h', 'machine-r')).toBe('machine:machine-r:helper-h');
    expect(dispatcherHelperIdentityKey('helper-h', 'MACHINE-R')).toBe('machine:machine-r:helper-h');
    expect(dispatcherHelperIdentityKey(namespacedAgentId('sat-r', 'helper-h'))).toBe('remote:sat-r:helper-h');
    expect(dispatcherHelperIdentityKey(namespacedAgentId('SAT-R', 'helper-h'))).toBe('remote:sat-r:helper-h');
    expect(dispatcherHelperIdentityKey('helper-h')).not.toBe(
      dispatcherHelperIdentityKey(namespacedAgentId('sat-r', 'helper-h')),
    );
  });

  it('reconciles a local helper carried by both ownership (idle) and inspector (running) feeds to one owned row', () => {
    const owned = [ownershipHelper({ agentId: 'helper-h', name: 'Shared Helper', status: { state: 'idle', since: NOW, taps: 0, pendingTaps: 0 } })];
    const inspected = [inspectorHelper({ agentId: 'helper-h', name: 'Shared Helper', status: 'running' })];

    const reconciled = reconcileDispatcherSidebarHelpers(owned, inspected);
    expect(reconciled.ownedHelpers).toHaveLength(1);
    expect(reconciled.ownedHelpers[0].agentId).toBe('helper-h');
    expect(reconciled.ownedHelpers[0].status.state).toBe('idle');
    expect(reconciled.debugOnlyHelpers).toEqual([]);
    expect(reconciled.ownedKeys.has('local:helper-h')).toBe(true);

    // Updating the same local helper to working keeps a single owned row.
    const workingOwned = [ownershipHelper({ agentId: 'helper-h', name: 'Shared Helper', status: { state: 'working', since: NOW + 1_000, taps: 0, pendingTaps: 0 } })];
    const updated = reconcileDispatcherSidebarHelpers(workingOwned, inspected);
    expect(updated.ownedHelpers).toHaveLength(1);
    expect(updated.ownedHelpers[0].status.state).toBe('working');
    expect(updated.debugOnlyHelpers).toEqual([]);
  });

  it('preserves distinct debug-only helpers while hiding disposed records and collapsing same-feed duplicates', () => {
    const owned = [
      ownershipHelper({ agentId: 'helper-h', name: 'Shared Helper' }),
      ownershipHelper({ agentId: 'helper-h', name: 'Shared Helper' }),
    ];
    const inspected = [
      inspectorHelper({ agentId: 'helper-h', name: 'Shared Helper', status: 'running' }),
      inspectorHelper({ agentId: 'helper-debug', name: 'Debug Only', status: 'running' }),
      inspectorHelper({ agentId: 'helper-debug', name: 'Debug Only', status: 'running' }),
      inspectorHelper({ agentId: 'helper-disposed', name: 'Gone', status: 'disposed', disposedAt: '2026-12-08T09:55:00Z' }),
    ];

    const reconciled = reconcileDispatcherSidebarHelpers(owned, inspected);
    expect(reconciled.ownedHelpers.map((h) => h.agentId)).toEqual(['helper-h']);
    expect(reconciled.debugOnlyHelpers.map((h) => h.agentId)).toEqual(['helper-debug']);
  });

  it('keeps same-name helpers distinct when agentId or machine differs', () => {
    const remoteSameRawId = namespacedAgentId('sat-r', 'helper-h');
    const owned = [
      ownershipHelper({ agentId: 'helper-h', name: 'Shared Helper' }),
      ownershipHelper({ agentId: 'helper-h2', name: 'Shared Helper' }),
    ];
    const inspected = [
      inspectorHelper({ agentId: 'helper-h', name: 'Shared Helper', status: 'running' }),
      inspectorHelper({ agentId: 'helper-h3', name: 'Shared Helper', status: 'running' }),
      inspectorHelper({ agentId: remoteSameRawId, name: 'Shared Helper', status: 'running' }),
    ];

    const reconciled = reconcileDispatcherSidebarHelpers(owned, inspected);
    expect(reconciled.ownedHelpers.map((h) => h.agentId)).toEqual(['helper-h', 'helper-h2']);
    expect(reconciled.debugOnlyHelpers.map((h) => h.agentId)).toEqual(['helper-h3', remoteSameRawId]);

    const explicitMachines = dedupeDispatcherHelpers([
      { agentId: 'helper-h', machineId: 'machine-l' },
      { agentId: 'helper-h', machineId: 'machine-r' },
      { agentId: 'helper-h', machineId: 'machine-l' },
    ]);
    expect(explicitMachines.items).toEqual([
      { agentId: 'helper-h', machineId: 'machine-l' },
      { agentId: 'helper-h', machineId: 'machine-r' },
    ]);
  });
});
