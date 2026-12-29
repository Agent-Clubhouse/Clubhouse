import { vi } from 'vitest';
import './mock-registry-resolver';
import { permissionControlsFixture, setupControlsFixture, blockControlsFixture, templateControlsFixture, skillControlsFixture } from './mobile-paired-controls-fixture';

vi.mock('../annex-agent-permissions-host', async original => {
  const actual = await original<typeof import('../annex-agent-permissions-host')>();
  return { ...actual, createAnnexAgentPermissions: () => permissionControlsFixture(actual.createAnnexAgentPermissions) };
});
vi.mock('../annex-managed-setup-host', async original => {
  const actual = await original<typeof import('../annex-managed-setup-host')>();
  return { ...actual, createAnnexManagedSetup: () => setupControlsFixture(actual.createAnnexManagedSetup) };
});
vi.mock('../annex-managed-parts-host', async original => {
  const actual = await original<typeof import('../annex-managed-parts-host')>();
  return { ...actual, createAnnexManagedParts: () => blockControlsFixture(actual.createAnnexManagedParts) };
});
vi.mock('../annex-managed-templates-host', async original => {
  const actual = await original<typeof import('../annex-managed-templates-host')>();
  return { ...actual, createAnnexManagedTemplates: () => templateControlsFixture(actual.createAnnexManagedTemplates) };
});
vi.mock('../annex-managed-payload-host', async original => {
  const actual = await original<typeof import('../annex-managed-payload-host')>();
  return { ...actual, createAnnexManagedSkills: () => skillControlsFixture(actual.createAnnexManagedSkills) };
});
vi.mock('../annex-agent-helper-template-host', async () => {
  const { AnnexAgentHelperTemplates } = await import('../annex-agent-helper-template');
  return { annexAgentHelperTemplates: new AnnexAgentHelperTemplates({ prepare: async (target, current) => {
    current(); return { view: { version: 1, target, revision: 'a'.repeat(64), value: null as null, primaryValue: null as null,
      appDefault: { id: 'default', name: 'Default' }, templates: [{ id: 'default', name: 'Default' }, { id: 'chosen', name: 'Chosen' }] },
    apply: async (_value, fence) => { fence(); return { applied: true, persistence: 'observed' }; }, close: async () => {} };
  } }) };
});
vi.mock('../annex-helper-settings-host', async () => {
  const { AnnexHelperSettings } = await import('../annex-helper-settings');
  let globalHelperCap = 4;
  return { annexHelperSettings: new AnnexHelperSettings({ read: async () => ({ defaultTemplate: 'default', templateChoice: true, globalHelperCap, templates: [{ id: 'default', name: 'Default' }] }),
    change: async (change, current) => { current(); if (change.key === 'globalHelperCap') globalHelperCap = change.value; } }) };
});
vi.mock('../annex-managed-library-host', async original => {
  const actual = await original<typeof import('../annex-managed-library-host')>();
  return { ...actual, createAnnexManagedLibraryRead: () => actual.createAnnexManagedLibraryRead(() => ({
    current: () => true, page: (query: { kind: import('../../../shared/remote-managed-library').ManagedLibraryKind }) => ({
      version: 1, state: 'recorded', kind: query.kind, offset: 0, selection: 'c'.repeat(64), total: 0, next: null, rows: [], payloadsVerified: false,
    }),
  }) as ReturnType<typeof import('../remote-managed-library-source').captureManagedLibraryMetadata>) };
});
vi.mock('../annex-agent-launch-catalog-host', async original => {
  const actual = await original<typeof import('../annex-agent-launch-catalog-host')>();
  const capture = async (target: import('../../../shared/remote-agent-launch-catalog').AgentLaunchCatalogTarget, current: () => void) => {
    current(); return { data: { version: 1, target, editable: false, wrapperConfigured: true, catalog: [] as never[], defaultMcpIds: [] as never[], agentMcpIds: null as null, nextStartMcpIds: [] as never[] }, assertRecoveryCurrent: current };
  };
  return { ...actual, createAnnexAgentLaunchCatalog: () => actual.createAnnexAgentLaunchCatalog({ capture: capture as unknown as typeof actual.captureAgentLaunchCatalog }) };
});
const detailsLeaf = vi.hoisted(() => ({ beforeRead: undefined as undefined | (() => void) }));
vi.mock('../remote-agent-details', () => ({ readRemoteAgentDetails: async (agentId: string, authorized: () => boolean) => {
  detailsLeaf.beforeRead?.();
  if (!authorized()) return { status: 403, body: { error: 'settings_read_refused' } };
  return { status: 200, body: { version: 1, agentId, readOnly: true, readAt: 1800000000000, providerId: 'claude-code', running: false,
    status: 'sleeping', spawnedAt: null as null, sessionId: null as null, nativeSessionId: null as null, settings: null as null,
    cards: ['settings', 'dispatcher', 'orchestrate', 'connections', 'actions', 'skills-mcp', 'session', 'canvases', 'changes'].map(id => ({ id, title: id, state: 'ok', summary: '', rows: [] as never[], notes: [] as never[], omitted: 0, observedAt: 1800000000000 })) } };
} }));
vi.mock('../agent-runtime-switch', async original => {
  const actual = await original<typeof import('../agent-runtime-switch')>();
  let nextRuntime: 'chat' | 'terminal' = 'terminal';
  return { ...actual, readAgentRuntimeInfo: async (_project: unknown, agentId: string, current: () => void) => {
    current(); return { version: 1, agentId, running: false, chat: false, chatAvailable: true, switchAvailable: false, runtime: nextRuntime, nextRuntime, sessionId: null as null };
  }, switchDurableAgentRuntime: async (_project: unknown, agentId: string, runtime: string, current: () => void, expected?: string) => {
    current(); if (expected !== undefined && expected !== nextRuntime) throw new actual.RuntimeSwitchError('stale_state', 'The runtime changed. Refresh before switching.');
    nextRuntime = runtime as 'chat' | 'terminal';
    return { version: 1, agentId, runtime: nextRuntime, sessionId: null as null, resumed: false };
  } };
});
vi.mock('../agent-session-resume', async original => ({ ...await original<typeof import('../agent-session-resume')>(),
  resumeSelectedAgentSession: async (_project: unknown, agentId: string, sessionId: string, _message: unknown, current: () => void) => { current(); return { version: 1, agentId, sessionId, resumed: true, started: true }; },
  listAgentResumeSessions: async (_project: unknown, _agent: string, current: () => void) => { current(); return [{ sessionId: 'history-session', startedAt: '2026-12-01T12:00:00.000Z', lastActiveAt: '2026-12-01T13:00:00.000Z', friendlyName: 'Previous task', orchestrator: 'claude-code' }]; },
}));

export { detailsLeaf };
