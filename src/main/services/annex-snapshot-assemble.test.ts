import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { ANNEX_PROTOCOL_VERSION, type DurableAgentConfig, type Project } from '../../shared/types';
import { SNAPSHOT_VERSIONS } from '../../shared/annex-snapshot-protocol';

const mocks = vi.hoisted(() => ({
  detectWindowsPty: vi.fn(),
  observationProjectPaths: new Map<string, string>(),
  getDetailedStatus: vi.fn(),
  isAgentRunning: vi.fn(),
  lastActivityAt: vi.fn(),
  boundToolInput: vi.fn(),
  getLastSeq: vi.fn(),
  fitSnapshotFrame: vi.fn(),
  canObserveAgentState: vi.fn(),
  sessionPaused: false,
  listPending: vi.fn(),
  reconcileLocalQuickAgents: vi.fn(),
  trackedQuickAgents: new Map<string, Record<string, unknown>>(),
  networkEnabled: vi.fn(),
  dispatcherAgentView: vi.fn(),
  finishedQuickAgentsSnapshot: vi.fn(),
  getOrchestratorsMap: vi.fn(),
  getTerminalColors: vi.fn(),
  getThemeColors: vi.fn(),
  mapDurableAgent: vi.fn(),
  projectStateSnapshot: vi.fn(),
  snapshotProjectLinks: vi.fn(),
  thisMachine: vi.fn(),
  controllerSurface: vi.fn(),
  findPairedPeer: vi.fn(),
  isPhoneSocket: vi.fn(),
  mobileSessionPeers: new Map<string, unknown>(),
  wsPeerFingerprints: new WeakMap<WebSocket, string>(),
  getAppUpdateStatus: vi.fn(),
  getAllBindings: vi.fn(),
  getDispatcherPresence: vi.fn(),
  getDispatcherState: vi.fn(),
  grantRequestPlaces: vi.fn(),
  localMemberObservation: vi.fn(),
  helperRoutingRevision: vi.fn(),
  dispatcherOffFields: vi.fn(),
  dispatcherRecord: vi.fn(),
  dispatcherSnapshotFlags: vi.fn(),
  buildMobileGrantRequests: vi.fn(),
  grantSnapshotForPeer: vi.fn(),
  buildMobileHelperRequests: vi.fn(),
  listAllManifests: vi.fn(),
  listArtifactPresentations: vi.fn(),
}));

vi.mock('../util/windows-pty', () => ({ detectWindowsPty: mocks.detectWindowsPty }));
vi.mock('./annex-agent-observation', () => ({ observationProjectPaths: mocks.observationProjectPaths }));
vi.mock('./annex-agent-status', () => ({
  getDetailedStatus: mocks.getDetailedStatus,
  isAgentRunning: mocks.isAgentRunning,
  lastActivityAt: mocks.lastActivityAt,
}));
vi.mock('./annex-chat-bounds', () => ({ boundToolInput: mocks.boundToolInput }));
vi.mock('./annex-event-replay', () => ({ getLastSeq: mocks.getLastSeq }));
vi.mock('./annex-frame-limits', () => ({ fitSnapshotFrame: mocks.fitSnapshotFrame }));
vi.mock('./annex-live-frames', () => ({ canObserveAgentState: mocks.canObserveAgentState }));
vi.mock('./annex-parked-sockets', () => ({
  get sessionPaused() {
    return mocks.sessionPaused;
  },
}));
vi.mock('./annex-permission-queue', () => ({ listPending: mocks.listPending }));
vi.mock('./annex-quick-agents', () => ({
  QUICK_AGENT_COLOR: 'gray',
  quickAgentWireFields: (qa: Record<string, unknown>) => ({
    id: qa.id,
    name: qa.name,
    kind: qa.kind,
    status: qa.status,
    projectId: qa.projectId,
    spawnedAt: qa.spawnedAt,
  }),
  reconcileLocalQuickAgents: mocks.reconcileLocalQuickAgents,
  trackedQuickAgents: mocks.trackedQuickAgents,
}));
vi.mock('./annex-settings', () => ({ networkEnabled: mocks.networkEnabled }));
vi.mock('./annex-snapshot-fields', () => ({
  dispatcherAgentView: mocks.dispatcherAgentView,
  finishedQuickAgentsSnapshot: mocks.finishedQuickAgentsSnapshot,
  getOrchestratorsMap: mocks.getOrchestratorsMap,
  getTerminalColors: mocks.getTerminalColors,
  getThemeColors: mocks.getThemeColors,
  mapDurableAgent: mocks.mapDurableAgent,
  projectStateSnapshot: mocks.projectStateSnapshot,
  snapshotProjectLinks: mocks.snapshotProjectLinks,
  thisMachine: mocks.thisMachine,
}));
vi.mock('./annex-sockets', () => ({
  controllerSurface: mocks.controllerSurface,
  findPairedPeer: mocks.findPairedPeer,
  isPhoneSocket: mocks.isPhoneSocket,
  mobileSessionPeers: mocks.mobileSessionPeers,
  wsPeerFingerprints: mocks.wsPeerFingerprints,
}));
vi.mock('./app-update-request', () => ({ getAppUpdateStatus: mocks.getAppUpdateStatus }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({
  bindingManager: { getAllBindings: mocks.getAllBindings },
}));
vi.mock('./dispatcher-presence', () => ({ getDispatcherPresence: mocks.getDispatcherPresence }));
vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherState: mocks.getDispatcherState }));
vi.mock('./grant-request-places', () => ({ grantRequestPlaces: mocks.grantRequestPlaces }));
vi.mock('./group-project-member-status', () => ({ localMemberObservation: mocks.localMemberObservation }));
vi.mock('./helper-routing', () => ({ helperRoutingRevision: mocks.helperRoutingRevision }));
vi.mock('./mobile-dispatcher', () => ({
  DISPATCHER_PROJECT_ID: '__dispatcher__',
  dispatcherOffFields: mocks.dispatcherOffFields,
  dispatcherRecord: mocks.dispatcherRecord,
  dispatcherSnapshotFlags: mocks.dispatcherSnapshotFlags,
}));
vi.mock('./mobile-grant-requests', () => ({
  buildMobileGrantRequests: mocks.buildMobileGrantRequests,
  grantSnapshotForPeer: mocks.grantSnapshotForPeer,
}));
vi.mock('./mobile-helper-requests', () => ({ buildMobileHelperRequests: mocks.buildMobileHelperRequests }));
vi.mock('./plugin-manifest-registry', () => ({ listAllManifests: mocks.listAllManifests }));
vi.mock('./agent-artifact-presentations', () => ({ listArtifactPresentations: mocks.listArtifactPresentations }));
vi.mock('./remote-agent-event-feed', () => ({ REMOTE_AGENT_OBSERVATION_VERSION: 7 }));

import {
  agentPolicies,
  type AssembledSources,
  assembleSnapshot,
  type BuiltSnapshot,
  grantsForViewer,
  grantViewerOf,
  snapshotFrame,
} from './annex-snapshot-assemble';

function makeProject(overrides: Partial<Project> = {}): Project {
  return { id: 'p1', name: 'Project 1', path: '/proj/1', ...overrides };
}

function makeDurable(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return { id: 'a1', name: 'Alpha', color: 'blue', createdAt: '2026-01-01', ...overrides };
}

function makeSources(overrides: Partial<AssembledSources> = {}): AssembledSources {
  const p1 = makeProject();
  return {
    projects: [p1],
    durablesByProject: { p1: [makeDurable()] },
    policiesByProject: { p1: new Map() },
    iconSet: {
      projectIcons: { p1: 'data:image/png;base64,p1' },
      agentIcons: { a1: 'data:image/png;base64,a1' },
      stats: { iconCount: 2, iconBytes: 50, iconsLeftOut: 0 },
      iconRefs: {
        projects: { p1: { version: 'vp1', type: 'image/png', bytes: 20, width: 32, height: 32 } },
        agents: { a1: { version: 'va1', type: 'image/png', bytes: 30, width: 32, height: 32 } },
      },
    },
    canvasState: { p1: { canvases: [{ id: 'c1' }], activeCanvasId: 'c1' } },
    appCanvasState: { canvases: [{ id: 'app1' }], activeCanvasId: 'app1' },
    groupProjects: [],
    groupProjectActions: [],
    bulletinDigests: {},
    repoKeys: {},
    ...overrides,
  };
}

describe('annex-snapshot-assemble', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-01T12:00:00.000Z'));

    mocks.observationProjectPaths.clear();
    mocks.trackedQuickAgents.clear();
    mocks.mobileSessionPeers.clear();
    mocks.sessionPaused = false;

    mocks.detectWindowsPty.mockReturnValue(undefined);
    mocks.getDetailedStatus.mockReturnValue({ state: 'working', message: 'Working', timestamp: 100 });
    mocks.isAgentRunning.mockReturnValue(false);
    mocks.lastActivityAt.mockReturnValue(555);
    mocks.boundToolInput.mockImplementation((input: unknown) => ({ toolInput: input }));
    mocks.getLastSeq.mockReturnValue(10);
    mocks.fitSnapshotFrame.mockImplementation((payload: Record<string, unknown>) =>
      JSON.stringify({ type: 'snapshot', payload }),
    );
    mocks.canObserveAgentState.mockReturnValue(false);
    mocks.listPending.mockReturnValue([]);
    mocks.networkEnabled.mockReturnValue(true);
    mocks.dispatcherRecord.mockReturnValue(null);
    mocks.dispatcherAgentView.mockImplementation((rec: DurableAgentConfig) => ({
      id: rec.id,
      status: 'running',
      executionMode: 'chat',
      isDispatcher: true,
    }));
    mocks.dispatcherSnapshotFlags.mockReturnValue({ enabled: true, flagOn: true, requestsUnderWay: 0, voiceCallActive: false });
    mocks.dispatcherOffFields.mockReturnValue({});
    mocks.getDispatcherState.mockReturnValue({ enabled: true });
    mocks.getDispatcherPresence.mockReturnValue([]);
    mocks.finishedQuickAgentsSnapshot.mockReturnValue({ finishedQuickAgents: {} });
    mocks.getOrchestratorsMap.mockReturnValue({ cc: { displayName: 'Claude', shortName: 'CC' } });
    mocks.getTerminalColors.mockReturnValue({ background: '#000' });
    mocks.getThemeColors.mockReturnValue({ base: '#111' });
    mocks.mapDurableAgent.mockImplementation((d: DurableAgentConfig, projectId: string) => ({
      id: d.id,
      projectId,
      status: d.id === 'a1' ? 'running' : 'sleeping',
      executionMode: d.id === 'a1' ? 'pty' : null,
    }));
    mocks.projectStateSnapshot.mockReturnValue({ projectState: {}, idleDays: 7 });
    mocks.snapshotProjectLinks.mockReturnValue({ projectLinks: [] });
    mocks.thisMachine.mockReturnValue({ machine: { fingerprint: 'fp-host', name: 'HostMac' } });
    mocks.controllerSurface.mockReturnValue('mobile');
    mocks.findPairedPeer.mockReturnValue(undefined);
    mocks.isPhoneSocket.mockReturnValue(false);
    mocks.getAppUpdateStatus.mockReturnValue({ status: 'idle' });
    mocks.getAllBindings.mockReturnValue([]);
    mocks.grantRequestPlaces.mockReturnValue({ projects: [], dispatcher: null });
    mocks.localMemberObservation.mockReturnValue({ status: 'online' });
    mocks.helperRoutingRevision.mockReturnValue(9);
    mocks.buildMobileGrantRequests.mockReturnValue([]);
    mocks.grantSnapshotForPeer.mockImplementation(
      (rows: Array<{ requestId: string; restrictedTo?: string; secret?: string }>, opts: { fingerprint: string }) => ({
        grantRequests: rows
          .filter((row) => !row.restrictedTo || row.restrictedTo === opts.fingerprint)
          .map(({ requestId }) => ({ requestId, viewer: opts.fingerprint })),
      }),
    );
    mocks.buildMobileHelperRequests.mockReturnValue([]);
    mocks.listAllManifests.mockReturnValue([]);
    mocks.listArtifactPresentations.mockReturnValue([]);
  });

  afterEach(() => {
    mocks.observationProjectPaths.clear();
    mocks.trackedQuickAgents.clear();
    mocks.mobileSessionPeers.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  describe('assembleSnapshot', () => {
    it('reconciles only matching localQuickProjects (matching id and path) and skips when undefined', () => {
      const p1 = makeProject({ id: 'p1', path: '/proj/1' });
      const sourcesWithout = makeSources({ projects: [p1] });
      assembleSnapshot(sourcesWithout);
      expect(mocks.reconcileLocalQuickAgents).not.toHaveBeenCalled();

      const matching = makeProject({ id: 'p1', path: '/proj/1' });
      const wrongPath = makeProject({ id: 'p1', path: '/other' });
      const wrongId = makeProject({ id: 'p2', path: '/proj/1' });
      assembleSnapshot(makeSources({ projects: [p1], localQuickProjects: [matching, wrongPath, wrongId] }));
      expect(mocks.reconcileLocalQuickAgents).toHaveBeenCalledWith([matching]);
    });

    it('records observationProjectPaths, builds agentsMeta only for running agents including dispatcher, and populates tracked quick agents', () => {
      const d1 = makeDurable({ id: 'a1' });
      const d2 = makeDurable({ id: 'a2' });
      const dispRec = makeDurable({ id: 'disp-1' });
      mocks.dispatcherRecord.mockReturnValue(dispRec);
      mocks.trackedQuickAgents.set('q1', {
        id: 'q1',
        name: 'Quick 1',
        kind: 'quick',
        status: 'running',
        projectId: 'p1',
        spawnedAt: 1000,
      });
      mocks.trackedQuickAgents.set('q1b', {
        id: 'q1b',
        name: 'Quick 1B',
        kind: 'quick',
        status: 'running',
        projectId: 'p1',
        spawnedAt: 1500,
      });
      mocks.trackedQuickAgents.set('q2', {
        id: 'q2',
        name: 'Orphan Quick',
        kind: 'quick',
        status: 'running',
        projectId: 'p-orphan',
        spawnedAt: 2000,
      });

      const built = assembleSnapshot(makeSources({
        durablesByProject: { p1: [d1, d2] },
        repoKeys: { p1: 'repo-key-1' },
        groupProjectActions: [{ id: 'ga1' } as never],
      }));

      expect(mocks.observationProjectPaths.get('a1')).toBe('/proj/1');
      expect(mocks.observationProjectPaths.get('a2')).toBe('/proj/1');
      expect(built.payload.protocolVersion).toBe(ANNEX_PROTOCOL_VERSION);
      expect(built.payload.snapshotVersions).toEqual(SNAPSHOT_VERSIONS);
      expect(built.payload.agentRunStateVersion).toBe(1);
      expect(built.payload.projects).toEqual([{ id: 'p1', name: 'Project 1', path: '/proj/1', repoKey: 'repo-key-1' }]);
      expect(built.payload.agentsMeta).toEqual({
        a1: { executionMode: 'pty', detailedStatus: { state: 'working', message: 'Working', timestamp: 100 } },
        'disp-1': { executionMode: 'chat', detailedStatus: { state: 'working', message: 'Working', timestamp: 100 } },
      });
      expect(built.payload.quickAgents).toEqual({
        p1: [
          expect.objectContaining({
            id: 'q1',
            color: 'gray',
            detailedStatus: { state: 'working', message: 'Working', timestamp: 100 },
            lastActivityAt: 555,
          }),
          expect.objectContaining({
            id: 'q1b',
            color: 'gray',
            detailedStatus: { state: 'working', message: 'Working', timestamp: 100 },
            lastActivityAt: 555,
          }),
        ],
        'p-orphan': [expect.objectContaining({ id: 'q2', color: 'gray' })],
      });
      expect(built.payload.dispatcher).toMatchObject({
        enabled: true,
        projectId: '__dispatcher__',
        agent: { id: 'disp-1', isDispatcher: true },
      });
      expect(built.payload.groupProjectActions).toEqual([{ id: 'ga1' }]);
    });

    it('clamps pending permission remainingMs to >= 0, projects plugin annexEnabled, and omits empty groupProjectActions and null dispatcher', () => {
      const now = Date.now();
      mocks.listPending.mockReturnValue([
        { id: 'perm-future', createdAt: now - 1000, timeoutMs: 5000, toolInput: { cmd: 'ls' } },
        { id: 'perm-expired', createdAt: now - 9000, timeoutMs: 5000, toolInput: { cmd: 'rm' } },
      ]);
      mocks.listAllManifests.mockReturnValue([
        { id: 'pl-1', name: 'One', version: '1.0', scope: 'app', contributes: {}, permissions: ['annex'], secret: 'no' },
        { id: 'pl-2', name: 'Two', version: '2.0', scope: 'project', contributes: {} },
      ]);

      const built = assembleSnapshot(makeSources());
      expect(built.payload.pendingPermissions).toEqual([
        { id: 'perm-future', createdAt: now - 1000, timeoutMs: 5000, toolInput: { cmd: 'ls' }, remainingMs: 4000 },
        { id: 'perm-expired', createdAt: now - 9000, timeoutMs: 5000, toolInput: { cmd: 'rm' }, remainingMs: 0 },
      ]);
      expect(built.payload.plugins).toEqual([
        { id: 'pl-1', name: 'One', version: '1.0', scope: 'app', contributes: {}, annexEnabled: true },
        { id: 'pl-2', name: 'Two', version: '2.0', scope: 'project', contributes: {}, annexEnabled: false },
      ]);
      expect(built.payload).not.toHaveProperty('groupProjectActions');
      expect(built.payload.dispatcher).toBeNull();
    });

    it('builds groupProjectMembers with connected/sleeping status and tolerates bindingManager errors', () => {
      const gp1 = { id: 'gp-1', name: 'Team 1' } as never;
      const gp2 = { id: 'gp-2', name: 'Empty Team' } as never;
      mocks.getAllBindings.mockReturnValue([
        { targetKind: 'group-project', targetId: 'gp-1', agentId: 'a1', agentName: 'Alpha' },
        { targetKind: 'group-project', targetId: 'gp-1', agentId: 'a2', agentName: '' },
        { targetKind: 'agent', targetId: 'gp-1', agentId: 'ignored', agentName: 'Ignored' },
      ]);
      mocks.isAgentRunning.mockImplementation((id: string) => id === 'a1');

      const built = assembleSnapshot(makeSources({ groupProjects: [gp1, gp2] }));
      expect(built.payload.groupProjectMembers).toEqual({
        'gp-1': [
          { agentId: 'a1', agentName: 'Alpha', runtimeStatus: 'online', lastSeen: '2026-03-01T12:00:00.000Z', status: 'connected' },
          { agentId: 'a2', agentName: 'a2', runtimeStatus: 'online', lastSeen: '2026-03-01T12:00:00.000Z', status: 'sleeping' },
        ],
      });
      expect(built.payload.groupProjectMembers).not.toHaveProperty('gp-2');

      mocks.getAllBindings.mockImplementationOnce(() => {
        throw new Error('binding store unavailable');
      });
      const fallback = assembleSnapshot(makeSources({ groupProjects: [gp1] }));
      expect(fallback.payload.groupProjectMembers).toEqual({});
    });

    it('includes active artifactPresentations in the assembled snapshot payload', () => {
      const presentations = [{
        agentId: 'a1',
        projectId: 'p1',
        presentationId: 'pres-1',
        artifactId: 'art-1',
        ownerAgentId: 'a1',
        ownerProjectId: 'p1',
        version: 1,
        title: 'Summary',
        presentedAt: 1700000000000,
      }];
      mocks.listArtifactPresentations.mockReturnValue(presentations);
      const built = assembleSnapshot(makeSources());
      expect(built.payload.artifactPresentations).toEqual(presentations);
    });
  });

  describe('snapshotFrame', () => {
    function makeBuilt(overrides: Partial<BuiltSnapshot> = {}): BuiltSnapshot {
      return {
        payload: {
          protocolVersion: 2,
          projects: [{ id: 'p1' }],
          agents: { p1: [{ id: 'a1' }, { id: 'a2' }] },
          projectIcons: { p1: 'inline-p1' },
          agentIcons: { a1: 'inline-a1' },
          canvasState: { p1: {} },
          appCanvasState: { active: '1' },
          terminalColors: { bg: '#000' },
          grantRequests: [
            { requestId: 'g-public' },
            { requestId: 'g-alice-only', restrictedTo: 'alice', secret: 'alice-secret' },
          ],
        },
        icons: { iconCount: 2, iconBytes: 40, iconsLeftOut: 1 },
        iconRefs: {
          projects: { p1: { version: 'vp1', type: 'image/png', bytes: 10, width: 16, height: 16 } },
          agents: { a1: { version: 'va1', type: 'image/png', bytes: 10, width: 16, height: 16 } },
        },
        ...overrides,
      };
    }

    it('rejects unsupported encoder versions on either parameter or built payload', () => {
      expect(() => snapshotFrame(makeBuilt(), 'connect', 'inline', undefined, 3)).toThrow('Unsupported snapshot encoder');
      const badBuilt = makeBuilt();
      badBuilt.payload.protocolVersion = 1;
      expect(() => snapshotFrame(badBuilt, 'connect', 'inline', undefined, 2)).toThrow('Unsupported snapshot encoder');
    });

    it('projects viewer-specific grants per viewer over one built snapshot without leaking denied rows', () => {
      const built = makeBuilt();
      const ws = {} as WebSocket;

      const aliceFrame = JSON.parse(snapshotFrame(built, 'refresh', 'inline', 'alice', 2, ['review'], ws));
      const bobFrame = JSON.parse(snapshotFrame(built, 'refresh', 'inline', 'bob', 2, ['review'], ws));

      expect(aliceFrame.payload.grantRequests).toEqual([
        { requestId: 'g-public', viewer: 'alice' },
        { requestId: 'g-alice-only', viewer: 'alice' },
      ]);
      expect(bobFrame.payload.grantRequests).toEqual([
        { requestId: 'g-public', viewer: 'bob' },
      ]);
      expect(JSON.stringify(bobFrame)).not.toContain('g-alice-only');
      expect(JSON.stringify(bobFrame)).not.toContain('alice-secret');
    });

    it('enforces full 2x2 phone/desktop x inline/refs matrix so desktop redaction keys on phone, not refs', () => {
      const ws = {} as WebSocket;

      // 1. phone + inline: redacts desktop-only fields, keeps inline icons
      mocks.isPhoneSocket.mockReturnValue(true);
      mocks.fitSnapshotFrame.mockClear();
      const phoneInline = JSON.parse(snapshotFrame(makeBuilt(), 'refresh', 'inline', 'alice', 2, [], ws));
      expect(phoneInline.payload.projectIcons).toEqual({ p1: 'inline-p1' });
      expect(phoneInline.payload.agentIcons).toEqual({ a1: 'inline-a1' });
      expect(phoneInline.payload).not.toHaveProperty('iconRefs');
      expect(phoneInline.payload).not.toHaveProperty('canvasState');
      expect(phoneInline.payload).not.toHaveProperty('appCanvasState');
      expect(phoneInline.payload).not.toHaveProperty('terminalColors');
      expect(mocks.fitSnapshotFrame).toHaveBeenCalledWith(expect.any(Object), {
        form: 'inline',
        phone: true,
        trigger: 'refresh',
        items: 3,
        icons: { iconCount: 2, iconBytes: 40, iconsLeftOut: 1 },
      });

      // 2. phone + refs: redacts desktop-only fields, clears inline icons, includes iconRefs
      mocks.isPhoneSocket.mockReturnValue(true);
      mocks.fitSnapshotFrame.mockClear();
      const phoneRefs = JSON.parse(snapshotFrame(makeBuilt(), 'refresh', 'refs', 'alice', 2, ['feat-a'], ws));
      expect(phoneRefs.payload.projectIcons).toEqual({});
      expect(phoneRefs.payload.agentIcons).toEqual({});
      expect(phoneRefs.payload.iconRefs).toBeDefined();
      expect(phoneRefs.payload).not.toHaveProperty('canvasState');
      expect(phoneRefs.payload).not.toHaveProperty('appCanvasState');
      expect(phoneRefs.payload).not.toHaveProperty('terminalColors');
      expect(mocks.fitSnapshotFrame).toHaveBeenCalledWith(expect.any(Object), {
        form: 'refs',
        phone: true,
        trigger: 'refresh',
        items: 3,
        icons: { iconCount: 2, iconBytes: 0, iconsLeftOut: 0 },
      });

      // 3. desktop + inline: keeps desktop-only fields and inline icons
      mocks.isPhoneSocket.mockReturnValue(false);
      mocks.fitSnapshotFrame.mockClear();
      const desktopInline = JSON.parse(snapshotFrame(makeBuilt(), 'connect', 'inline', 'alice', 2, [], ws));
      expect(desktopInline.payload.projectIcons).toEqual({ p1: 'inline-p1' });
      expect(desktopInline.payload.agentIcons).toEqual({ a1: 'inline-a1' });
      expect(desktopInline.payload.canvasState).toEqual({ p1: {} });
      expect(desktopInline.payload.appCanvasState).toEqual({ active: '1' });
      expect(desktopInline.payload.terminalColors).toEqual({ bg: '#000' });
      expect(mocks.fitSnapshotFrame).toHaveBeenCalledWith(expect.any(Object), {
        form: 'inline',
        phone: false,
        trigger: 'connect',
        items: 3,
        icons: { iconCount: 2, iconBytes: 40, iconsLeftOut: 1 },
      });

      // 4. desktop + refs: keeps desktop-only fields even in refs form, clears inline icons, includes iconRefs
      mocks.isPhoneSocket.mockReturnValue(false);
      mocks.fitSnapshotFrame.mockClear();
      const desktopRefs = JSON.parse(snapshotFrame(makeBuilt(), 'connect', 'refs', 'alice', 2, [], ws));
      expect(desktopRefs.payload.projectIcons).toEqual({});
      expect(desktopRefs.payload.agentIcons).toEqual({});
      expect(desktopRefs.payload.iconRefs).toBeDefined();
      expect(desktopRefs.payload.canvasState).toEqual({ p1: {} });
      expect(desktopRefs.payload.appCanvasState).toEqual({ active: '1' });
      expect(desktopRefs.payload.terminalColors).toEqual({ bg: '#000' });
      expect(mocks.fitSnapshotFrame).toHaveBeenCalledWith(expect.any(Object), {
        form: 'refs',
        phone: false,
        trigger: 'connect',
        items: 3,
        icons: { iconCount: 2, iconBytes: 0, iconsLeftOut: 0 },
      });
    });

    it('keeps desktop fields for non-phone sockets and attaches agentObservation only when socket may observe and lease is current', () => {
      const ws = {} as WebSocket;
      mocks.isPhoneSocket.mockReturnValue(false);
      mocks.canObserveAgentState.mockReturnValue(true);
      mocks.getLastSeq.mockReturnValue(42);

      const builtCurrent = makeBuilt({
        observations: new Map([[ws, { states: { a1: { running: true } as never }, current: () => true }]]),
      });
      const parsedCurrent = JSON.parse(snapshotFrame(builtCurrent, 'connect', 'inline', undefined, 2, [], ws));
      expect(parsedCurrent.payload.canvasState).toEqual({ p1: {} });
      expect(parsedCurrent.payload.appCanvasState).toEqual({ active: '1' });
      expect(parsedCurrent.payload.terminalColors).toEqual({ bg: '#000' });
      expect(parsedCurrent.payload.agentObservation).toEqual({
        version: 7,
        lastSeq: 42,
        states: { a1: { running: true } },
      });

      // Stale lease omits agentObservation
      const builtStale = makeBuilt({
        observations: new Map([[ws, { states: { a1: { running: true } as never }, current: () => false }]]),
      });
      const parsedStale = JSON.parse(snapshotFrame(builtStale, 'connect', 'inline', undefined, 2, [], ws));
      expect(parsedStale.payload).not.toHaveProperty('agentObservation');

      // Unauthorized socket omits agentObservation even when current
      mocks.canObserveAgentState.mockReturnValue(false);
      const parsedUnauth = JSON.parse(snapshotFrame(builtCurrent, 'connect', 'inline', undefined, 2, [], ws));
      expect(parsedUnauth.payload).not.toHaveProperty('agentObservation');
    });
  });

  describe('grantsForViewer, grantViewerOf & agentPolicies', () => {
    it('projects grants with peer surface, sessionOnly, networkEnabled, and hostLabel fallback', () => {
      const peer = { fingerprint: 'fp-1', kind: 'phone' };
      mocks.findPairedPeer.mockReturnValue(peer);
      mocks.controllerSurface.mockReturnValue('mobile');
      mocks.mobileSessionPeers.set('fp-1', peer);
      mocks.networkEnabled.mockReturnValue(false);

      const builtPayload: BuiltSnapshot['payload'] = {
        projects: [],
        agents: {},
        grantRequests: [
          { requestId: 'r1' },
          { requestId: 'r-fp1-only', restrictedTo: 'fp-1' },
        ],
      };
      const projectedFp1 = grantsForViewer(builtPayload, 'fp-1', ['f1']);
      expect(projectedFp1).toEqual({
        grantRequests: [
          { requestId: 'r1', viewer: 'fp-1' },
          { requestId: 'r-fp1-only', viewer: 'fp-1' },
        ],
      });
      expect(mocks.grantSnapshotForPeer).toHaveBeenCalledWith(builtPayload.grantRequests, {
        fingerprint: 'fp-1',
        peer,
        networkEnabled: false,
        surface: 'mobile',
        features: ['f1'],
        sessionOnly: true,
        hostLabel: 'HostMac',
      });

      // Persistent paired viewer (not in mobileSessionPeers) has sessionOnly: false and does not see fp-1's restricted row
      mocks.grantSnapshotForPeer.mockClear();
      const persistentPeer = { fingerprint: 'fp-2', kind: 'desktop' };
      mocks.findPairedPeer.mockReturnValue(persistentPeer);
      mocks.controllerSurface.mockReturnValue('annex_desktop');
      const projectedFp2 = grantsForViewer(builtPayload, 'fp-2', []);
      expect(projectedFp2).toEqual({
        grantRequests: [{ requestId: 'r1', viewer: 'fp-2' }],
      });
      expect(mocks.grantSnapshotForPeer).toHaveBeenCalledWith(builtPayload.grantRequests, {
        fingerprint: 'fp-2',
        peer: persistentPeer,
        networkEnabled: false,
        surface: 'annex_desktop',
        features: [],
        sessionOnly: false,
        hostLabel: 'HostMac',
      });

      // Missing viewer and missing machine identity fall back cleanly
      mocks.grantSnapshotForPeer.mockClear();
      mocks.thisMachine.mockReturnValue({});
      grantsForViewer({ projects: [], agents: {} }, undefined, []);
      expect(mocks.grantSnapshotForPeer).toHaveBeenCalledWith([], {
        fingerprint: '',
        peer: undefined,
        networkEnabled: false,
        surface: undefined,
        features: [],
        sessionOnly: false,
        hostLabel: 'Clubhouse',
      });
    });

    it('lowercases peer fingerprint in grantViewerOf and serializes matching agent policies in agentPolicies', () => {
      const ws = {} as WebSocket;
      const built = { payload: { projects: [], agents: {} }, icons: { iconCount: 0, iconBytes: 0, iconsLeftOut: 0 }, iconRefs: undefined };
      expect(grantViewerOf(built, ws)).toBeUndefined();

      mocks.wsPeerFingerprints.set(ws, 'AB:CD:EF');
      expect(grantViewerOf(built, ws)).toBe('ab:cd:ef');

      const policies = agentPolicies(
        {
          p1: [
            { id: 'a1', orchestration: { allow: ['x'] } },
            { id: 'a2' },
            { id: 'a3', orchestration: { allow: ['y'] } },
          ],
        },
        new Set(['a1', 'a2']),
      );
      expect(policies).toEqual(
        new Map([
          ['a1', '{"allow":["x"]}'],
          ['a2', ''],
        ]),
      );
    });
  });
});
