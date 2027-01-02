import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentArtifactPresentationEvent } from '../../shared/agent-artifact-types';
import { emptyPane } from '../../shared/agent-panel-mcp';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';

const mocks = vi.hoisted(() => ({
  getAgent: vi.fn(),
  authListeners: new Set<(agentId: string) => void>(),
  published: vi.fn(),
  findDispatcherArtifact: vi.fn(),
  isTrackedDispatcherChat: vi.fn(),
  isDispatcherEnabled: vi.fn(),
}));

vi.mock('./agent-registry', () => ({
  agentRegistry: {
    get: mocks.getAgent,
    onAuthChange: (listener: (agentId: string) => void) => {
      mocks.authListeners.add(listener);
      return () => { mocks.authListeners.delete(listener); };
    },
  },
}));

vi.mock('./agent-artifact/manager', () => ({
  agentArtifactManager: () => ({
    published: mocks.published,
  }),
}));

vi.mock('./agent-artifact/dispatcher-visibility', () => ({
  findDispatcherArtifact: mocks.findDispatcherArtifact,
}));

vi.mock('./clubhouse-mcp/dispatcher-gate', () => ({
  isTrackedDispatcherChat: mocks.isTrackedDispatcherChat,
}));

vi.mock('./dispatcher/dispatcher-settings', () => ({
  isDispatcherEnabled: mocks.isDispatcherEnabled,
}));

import {
  closeArtifactPresentation,
  closeArtifactPresentationsForArtifact,
  closeArtifactPresentationsForDispatcher,
  dismissArtifactPresentation,
  getArtifactPresentation,
  inFlightPresentationResolutionCountForTesting,
  listArtifactPresentations,
  notifyAgentAuthChangeForPresentations,
  notifyDispatcherPresentationRevalidation,
  onArtifactPresentationChange,
  recordArtifactPresentation,
  resetArtifactPresentationsForTesting,
} from './agent-artifact-presentations';
import {
  handleAgentAuthChangeForPresentations,
  revalidateDispatcherArtifactPresentations,
} from './agent-artifact-presentation-resolver';
import {
  commandPane,
  publishPaneState,
  resetAgentPanelBridgeForTesting,
  syncPaneState,
} from './agent-panel-mcp-bridge';

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe('agent-artifact-presentations', () => {
  const events: AgentArtifactPresentationEvent[] = [];
  let stopEvents: (() => void) | undefined;

  const regA = { nonce: 'nonce-a', projectPath: '/work/p1' };
  const regB = { nonce: 'nonce-b', projectPath: '/work/p2' };
  const regDisp = { nonce: 'nonce-disp', projectPath: '/work/dispatcher' };

  const publishedRows = new Map<string, {
    identity: { hostId: string; pairingIncarnation: string; projectId: string; agentId: string; artifactId: string };
    summary: { artifactId: string; agentId: string; projectId: string; title: string; version: number; latestVersion: number; versions: number[]; digest: string; bytes: number; fileCount: number; createdAt: number };
  }>();

  function addPublished(opts: {
    artifactId: string;
    agentId: string;
    projectId: string;
    title: string;
    versions?: number[];
    latestVersion?: number;
  }) {
    const versions = opts.versions ?? [1];
    const latestVersion = opts.latestVersion ?? versions[versions.length - 1];
    publishedRows.set(opts.artifactId, {
      identity: {
        hostId: 'host-1',
        pairingIncarnation: 'local',
        projectId: opts.projectId,
        agentId: opts.agentId,
        artifactId: opts.artifactId,
      },
      summary: {
        artifactId: opts.artifactId,
        agentId: opts.agentId,
        projectId: opts.projectId,
        title: opts.title,
        version: latestVersion,
        latestVersion,
        versions,
        digest: 'sha',
        bytes: 100,
        fileCount: 1,
        createdAt: 1000,
      },
    });
  }

  beforeEach(() => {
    resetAgentPanelBridgeForTesting();
    resetArtifactPresentationsForTesting();
    mocks.authListeners.clear();
    publishedRows.clear();
    events.length = 0;

    mocks.getAgent.mockImplementation((id: string) => {
      if (id === 'agent-a') return regA;
      if (id === 'agent-b') return regB;
      if (id === 'disp-chat') return regDisp;
      return undefined;
    });
    mocks.published.mockImplementation((artifactId?: string) => {
      if (artifactId === undefined) return [...publishedRows.values()];
      const row = publishedRows.get(artifactId);
      return row ? [row] : [];
    });
    mocks.isTrackedDispatcherChat.mockImplementation((id: string) => id === 'disp-chat');
    mocks.isDispatcherEnabled.mockReturnValue(true);
    mocks.findDispatcherArtifact.mockResolvedValue(undefined);

    stopEvents = onArtifactPresentationChange(event => events.push(event));
  });

  afterEach(() => {
    stopEvents?.();
    resetAgentPanelBridgeForTesting();
    resetArtifactPresentationsForTesting();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it('records fresh presentations on artifact_show-style commandPane calls, replaces previous per agent, and sanitizes paths', () => {
    addPublished({
      artifactId: 'art-1',
      agentId: 'agent-a',
      projectId: 'proj-1',
      title: 'Plan in /Users/alice/secret/repo',
      versions: [1, 2],
      latestVersion: 2,
    });

    commandPane('agent-a', {
      surface: 'artifacts',
      artifactId: 'art-1',
      title: 'Plan in /Users/alice/secret/repo',
      version: 1,
    });

    expect(events).toHaveLength(1);
    const first = events[0];
    expect(first).toMatchObject({
      action: 'presented',
      agentId: 'agent-a',
      projectId: 'proj-1',
      artifactId: 'art-1',
      ownerAgentId: 'agent-a',
      ownerProjectId: 'proj-1',
      version: 1,
      title: 'Plan in .../repo',
    });
    expect(first.presentationId).toBeTruthy();
    expect(JSON.stringify(first)).not.toContain('/Users/alice');

    // Presenting again for the same agent replaces the previous presentation with a fresh presentationId
    commandPane('agent-a', {
      surface: 'artifacts',
      artifactId: 'art-1',
      title: '550e8400-e29b-41d4-a716-446655440000',
      version: 2,
    });

    expect(events).toHaveLength(2);
    const second = events[1];
    expect(second).toMatchObject({
      action: 'presented',
      agentId: 'agent-a',
      artifactId: 'art-1',
      version: 2,
      title: 'Artifact',
    });
    expect(second.presentationId).not.toBe(first.presentationId);
    expect(listArtifactPresentations()).toHaveLength(1);
    expect(getArtifactPresentation('agent-a')?.presentationId).toBe(second.presentationId);
  });

  it('works cleanly when Dispatcher presents its own artifact and when Dispatcher opens a connected agent shared artifact', async () => {
    addPublished({
      artifactId: 'disp-own',
      agentId: 'disp-chat',
      projectId: DISPATCHER_PROJECT_ID,
      title: 'Daily Briefing',
      versions: [1],
    });
    addPublished({
      artifactId: 'shared-1',
      agentId: 'agent-a',
      projectId: 'proj-1',
      title: 'Build Report',
      versions: [1, 2],
      latestVersion: 2,
    });

    // Dispatcher's own artifact (synchronous)
    commandPane('disp-chat', {
      surface: 'artifacts',
      artifactId: 'disp-own',
      title: 'Daily Briefing',
      version: 1,
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'presented',
      agentId: 'disp-chat',
      projectId: DISPATCHER_PROJECT_ID,
      artifactId: 'disp-own',
      ownerAgentId: 'disp-chat',
      ownerProjectId: DISPATCHER_PROJECT_ID,
      version: 1,
      title: 'Daily Briefing',
    });

    // Dispatcher opening a connected agent's shared artifact
    mocks.findDispatcherArtifact.mockResolvedValueOnce({
      artifactId: 'shared-1',
      version: 2,
      title: 'Build Report in /Users/bob/app',
      ownerAgentId: 'agent-a',
      ownerName: 'Agent A',
    });
    commandPane('disp-chat', { surface: 'artifacts', artifactId: 'shared-1', version: 2 });
    await vi.waitFor(() => expect(events).toHaveLength(2));
    expect(events[1]).toMatchObject({
      action: 'presented',
      agentId: 'disp-chat',
      projectId: DISPATCHER_PROJECT_ID,
      artifactId: 'shared-1',
      ownerAgentId: 'agent-a',
      ownerProjectId: 'proj-1',
      version: 2,
      title: 'Build Report in .../app',
    });
    expect(listArtifactPresentations()).toHaveLength(1);
  });

  it('fails closed for unauthorized cross-agent pane_open, non-existent/unsealed artifacts, invalid versions, and missing activeTab', async () => {
    addPublished({
      artifactId: 'art-a',
      agentId: 'agent-a',
      projectId: 'proj-1',
      title: 'Private Plan',
      versions: [1],
    });

    // Non-Dispatcher agent cannot present another agent's artifact
    commandPane('agent-b', { surface: 'artifacts', artifactId: 'art-a', version: 1 });
    // Non-existent artifact
    commandPane('agent-a', { surface: 'artifacts', artifactId: 'does-not-exist' });
    // Invalid version
    commandPane('agent-a', { surface: 'artifacts', artifactId: 'art-a', version: 99 });
    // No artifactId and no valid activeTab
    commandPane('agent-a', { surface: 'artifacts' });
    // Dispatcher opening unconnected agent's artifact (findDispatcherArtifact returns undefined)
    mocks.findDispatcherArtifact.mockResolvedValueOnce(undefined);
    commandPane('disp-chat', { surface: 'artifacts', artifactId: 'art-a' });
    await flushAsync();

    expect(events).toEqual([]);
    expect(listArtifactPresentations()).toEqual([]);
  });

  it('resolves pane_open({ surface: "artifacts" }) without artifactId from a valid authorized activeTab', () => {
    addPublished({
      artifactId: 'art-a',
      agentId: 'agent-a',
      projectId: 'proj-1',
      title: 'Active Tab Plan',
      versions: [1, 2],
      latestVersion: 2,
    });
    publishPaneState('agent-a', {
      ...emptyPane(),
      open: true,
      surface: 'artifacts',
      innerTabs: {
        artifacts: {
          activeTab: 'art-a',
          tabs: [{ id: 'art-a', title: 'Active Tab Plan', artifactId: 'art-a', version: 2 }],
        },
      },
    });
    expect(events).toEqual([]);

    commandPane('agent-a', { surface: 'artifacts' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'presented',
      agentId: 'agent-a',
      artifactId: 'art-a',
      version: 2,
      title: 'Active Tab Plan',
    });
  });

  it('never emits presentations for desktop publishPaneState/syncPaneState, and still emits when desktop panel is already open', () => {
    addPublished({
      artifactId: 'art-a',
      agentId: 'agent-a',
      projectId: 'proj-1',
      title: 'Live Dashboard',
      versions: [1],
    });

    const alreadyOpen = {
      ...emptyPane(),
      open: true,
      surface: 'artifacts',
      innerTabs: {
        artifacts: {
          activeTab: 'art-a',
          tabs: [{ id: 'art-a', title: 'Live Dashboard', artifactId: 'art-a', version: 1 }],
        },
      },
    };
    publishPaneState('agent-a', alreadyOpen);
    syncPaneState('agent-a', alreadyOpen);
    expect(events).toEqual([]);
    expect(listArtifactPresentations()).toEqual([]);

    // Agent presentation STILL emits even though desktop panel already has that artifact open
    commandPane('agent-a', { surface: 'artifacts', artifactId: 'art-a', version: 1, title: 'Live Dashboard' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: 'presented', agentId: 'agent-a', artifactId: 'art-a' });
  });

  it('emits closed on pane_close, artifact delete/clear, auth change, and Dispatcher disable', async () => {
    addPublished({ artifactId: 'art-a', agentId: 'agent-a', projectId: 'proj-1', title: 'A', versions: [1] });
    addPublished({ artifactId: 'art-b', agentId: 'agent-b', projectId: 'proj-2', title: 'B', versions: [1] });

    // 1. pane_close
    commandPane('agent-a', { surface: 'artifacts', artifactId: 'art-a' });
    const firstId = getArtifactPresentation('agent-a')!.presentationId;
    commandPane('agent-a', null);
    expect(events[events.length - 1]).toEqual({
      action: 'closed',
      agentId: 'agent-a',
      projectId: 'proj-1',
      presentationId: firstId,
    });
    expect(getArtifactPresentation('agent-a')).toBeUndefined();

    // 2. artifact deleted/cleared closes both owner and Dispatcher shared presentations
    commandPane('agent-a', { surface: 'artifacts', artifactId: 'art-a' });
    mocks.findDispatcherArtifact.mockResolvedValueOnce({
      artifactId: 'art-a',
      version: 1,
      title: 'A',
      ownerAgentId: 'agent-a',
    });
    commandPane('disp-chat', { surface: 'artifacts', artifactId: 'art-a' });
    await vi.waitFor(() => expect(listArtifactPresentations()).toHaveLength(2));

    const closedCount = closeArtifactPresentationsForArtifact('art-a');
    expect(closedCount).toBe(2);
    expect(listArtifactPresentations()).toEqual([]);
    expect(events.slice(-2).map(e => ({ action: e.action, agentId: e.agentId }))).toEqual(
      expect.arrayContaining([
        { action: 'closed', agentId: 'agent-a' },
        { action: 'closed', agentId: 'disp-chat' },
      ]),
    );

    // 3. auth change closes presenting agent AND closes Dispatcher presentation when owner is no longer authorized
    commandPane('agent-b', { surface: 'artifacts', artifactId: 'art-b' });
    mocks.findDispatcherArtifact.mockResolvedValueOnce({
      artifactId: 'art-b',
      version: 1,
      title: 'B',
      ownerAgentId: 'agent-b',
    });
    commandPane('disp-chat', { surface: 'artifacts', artifactId: 'art-b' });
    await vi.waitFor(() => expect(listArtifactPresentations()).toHaveLength(2));

    // Next findDispatcherArtifact returns undefined (e.g. agent-b disconnected/disposed)
    mocks.findDispatcherArtifact.mockResolvedValueOnce(undefined);
    handleAgentAuthChangeForPresentations('agent-b');
    await vi.waitFor(() => expect(listArtifactPresentations()).toEqual([]));

    // 4. Dispatcher disable closes Dispatcher presentations
    mocks.findDispatcherArtifact.mockResolvedValueOnce({
      artifactId: 'art-b',
      version: 1,
      title: 'B',
      ownerAgentId: 'agent-b',
    });
    commandPane('disp-chat', { surface: 'artifacts', artifactId: 'art-b' });
    await vi.waitFor(() => expect(getArtifactPresentation('disp-chat')).toBeDefined());

    const dispClosed = closeArtifactPresentationsForDispatcher('disp-chat');
    expect(dispClosed).toBe(1);
    expect(getArtifactPresentation('disp-chat')).toBeUndefined();
  });

  it('keeps Dispatcher shared presentation when sleeping owner remains authorized on authChange, and closes if visibility drops', async () => {
    addPublished({ artifactId: 'art-a', agentId: 'agent-a', projectId: 'proj-1', title: 'A', versions: [1] });
    mocks.findDispatcherArtifact.mockResolvedValueOnce({
      artifactId: 'art-a',
      version: 1,
      title: 'A',
      ownerAgentId: 'agent-a',
    });
    commandPane('disp-chat', { surface: 'artifacts', artifactId: 'art-a' });
    await vi.waitFor(() => expect(getArtifactPresentation('disp-chat')).toBeDefined());
    const active = getArtifactPresentation('disp-chat')!;

    // Owner goes to sleep (authChange fires) but stays connected & published
    mocks.findDispatcherArtifact.mockResolvedValueOnce({
      artifactId: 'art-a',
      version: 1,
      title: 'A',
      ownerAgentId: 'agent-a',
    });
    handleAgentAuthChangeForPresentations('agent-a');
    await vi.waitFor(() => expect(mocks.findDispatcherArtifact).toHaveBeenCalledTimes(2));
    expect(getArtifactPresentation('disp-chat')?.presentationId).toBe(active.presentationId);

    // Owner later disconnected -> revalidate closes the Dispatcher presentation
    mocks.findDispatcherArtifact.mockResolvedValueOnce(undefined);
    revalidateDispatcherArtifactPresentations();
    await vi.waitFor(() => expect(getArtifactPresentation('disp-chat')).toBeUndefined());
  });

  it('cancels stale in-flight Dispatcher presentation when pane_close happens before lookup settles', async () => {
    addPublished({ artifactId: 'art-a', agentId: 'agent-a', projectId: 'proj-1', title: 'A', versions: [1] });
    let resolveLookup!: (value: unknown) => void;
    mocks.findDispatcherArtifact.mockReturnValueOnce(new Promise(resolve => { resolveLookup = resolve; }));

    commandPane('disp-chat', { surface: 'artifacts', artifactId: 'art-a' });
    commandPane('disp-chat', null);
    resolveLookup({ artifactId: 'art-a', version: 1, title: 'A', ownerAgentId: 'agent-a' });
    await flushAsync();

    expect(listArtifactPresentations()).toEqual([]);
    expect(events).toEqual([]);
  });

  it('dismisses matching presentationId idempotently without clobbering a newer presentation', () => {
    const first = recordArtifactPresentation({
      agentId: 'agent-a',
      projectId: 'proj-1',
      artifactId: 'art-1',
      ownerAgentId: 'agent-a',
      ownerProjectId: 'proj-1',
      version: 1,
      title: 'First',
    });
    const second = recordArtifactPresentation({
      agentId: 'agent-a',
      projectId: 'proj-1',
      artifactId: 'art-1',
      ownerAgentId: 'agent-a',
      ownerProjectId: 'proj-1',
      version: 2,
      title: 'Second',
    });

    // Stale presentationId does NOT clear the newer presentation
    expect(dismissArtifactPresentation('agent-a', first.presentationId)).toBe(false);
    expect(getArtifactPresentation('agent-a')?.presentationId).toBe(second.presentationId);

    // Matching presentationId clears and emits 'dismissed'
    expect(dismissArtifactPresentation('agent-a', second.presentationId)).toBe(true);
    expect(getArtifactPresentation('agent-a')).toBeUndefined();
    expect(events[events.length - 1]).toEqual({
      action: 'dismissed',
      agentId: 'agent-a',
      projectId: 'proj-1',
      presentationId: second.presentationId,
    });

    // Repeated dismiss is idempotent and emits nothing
    const beforeLen = events.length;
    expect(dismissArtifactPresentation('agent-a', second.presentationId)).toBe(false);
    expect(events).toHaveLength(beforeLen);

    // Closing non-existent presentation is a no-op
    expect(closeArtifactPresentation('agent-a')).toBe(false);
  });

  it('does not retain unbounded resolution entries when auth changes fire for unrelated agents', () => {
    for (let i = 0; i < 50; i += 1) {
      notifyAgentAuthChangeForPresentations(`ephemeral-helper-${i}`);
    }
    expect(inFlightPresentationResolutionCountForTesting()).toBe(0);
  });

  it('cancels an in-flight Dispatcher lookup when the artifact is cleared before lookup settles', async () => {
    addPublished({ artifactId: 'art-a', agentId: 'agent-a', projectId: 'proj-1', title: 'A', versions: [1] });
    let resolveLookup!: (value: unknown) => void;
    mocks.findDispatcherArtifact.mockReturnValueOnce(new Promise(resolve => { resolveLookup = resolve; }));

    commandPane('disp-chat', { surface: 'artifacts', artifactId: 'art-a' });
    expect(inFlightPresentationResolutionCountForTesting()).toBe(1);

    // Clear leaves sealed snapshots published, yet must still invalidate the in-flight lookup
    closeArtifactPresentationsForArtifact('art-a');
    expect(inFlightPresentationResolutionCountForTesting()).toBe(0);

    resolveLookup({ artifactId: 'art-a', version: 1, title: 'A', ownerAgentId: 'agent-a' });
    await flushAsync();

    expect(listArtifactPresentations()).toEqual([]);
    expect(events).toEqual([]);
  });

  it('coalesces concurrent auth-change revalidations and revalidates Dispatcher presentations via leaf hook', async () => {
    addPublished({ artifactId: 'art-a', agentId: 'agent-a', projectId: 'proj-1', title: 'A', versions: [1] });
    mocks.findDispatcherArtifact.mockResolvedValueOnce({
      artifactId: 'art-a',
      version: 1,
      title: 'A',
      ownerAgentId: 'agent-a',
    });
    commandPane('disp-chat', { surface: 'artifacts', artifactId: 'art-a' });
    await vi.waitFor(() => expect(getArtifactPresentation('disp-chat')).toBeDefined());

    let resolveRevalidate!: (value: unknown) => void;
    mocks.findDispatcherArtifact.mockReturnValueOnce(new Promise(resolve => { resolveRevalidate = resolve; }));

    // Firing auth change twice concurrently triggers only one lookup
    notifyAgentAuthChangeForPresentations('agent-a');
    notifyAgentAuthChangeForPresentations('agent-a');
    await vi.waitFor(() => expect(mocks.findDispatcherArtifact).toHaveBeenCalledTimes(2));

    resolveRevalidate({ artifactId: 'art-a', version: 1, title: 'A', ownerAgentId: 'agent-a' });
    await flushAsync();

    // Leaf Dispatcher revalidation closes presentation once visibility drops
    mocks.findDispatcherArtifact.mockResolvedValueOnce(undefined);
    notifyDispatcherPresentationRevalidation();
    await vi.waitFor(() => expect(getArtifactPresentation('disp-chat')).toBeUndefined());

    // Zero-cost no-op once no shared Dispatcher presentations remain
    notifyDispatcherPresentationRevalidation();
    expect(mocks.findDispatcherArtifact).toHaveBeenCalledTimes(3);
  });
});
