/**
 * Module mocks that annex-server.test.ts and annex-server-mocks (for the sibling
 * suites) declare identically (#4519).
 *
 * Import this before anything that loads one of these modules. Mock each of them
 * here only: another vi.mock() of one of them loses to this one. Defaults set with
 * .mockReturnValue() are cleared by mockReset.
 */
import { vi } from 'vitest';

vi.mock('../mobile-handoffs', () => ({ runMobileHandoff: vi.fn() }));
vi.mock('../annex-marketplace-host', () => ({ annexMarketplace: { catalog: vi.fn(), submit: vi.fn(), status: vi.fn() } }));
vi.mock('../remote-agent-changes', () => ({ readRemoteAgentChanges: vi.fn() }));
vi.mock('../remote-agent-details', () => ({ readRemoteAgentDetails: vi.fn() }));
vi.mock('../remote-agent-settings', () => ({ readRemoteAgentSettings: vi.fn() }));
vi.mock('../project-links-network', () => ({ projectLinksCapabilities: () => ({ version: 1, maxRecords: 200 }), receiveProjectLinks: vi.fn(async () => ({ version: 1, records: [] })) }));
vi.mock('../agent-runtime/chat-sent-files', async (original) => ({
  ...await original<typeof import('../agent-runtime/chat-sent-files')>(),
  readSentFile: vi.fn(),
}));
vi.mock('../group-project-network', () => ({
  receiveGroupProjectSync: vi.fn(async () => ({ v: 1, projects: [], unchanged: [], tombstones: [] })),
  receiveGroupProjectWrites: vi.fn(async () => ({ v: 1, results: [] })),
  receiveGroupProjectChanged: vi.fn(),
  groupWriteIncarnation: vi.fn(() => 'test-group-write'),
}));
vi.mock('../handoff-capacity-host', () => ({ receiveCapacityProbe: vi.fn() }));
vi.mock('../quota-forecast-host', () => ({ receiveQuotaForecastProbe: vi.fn() }));
vi.mock('../handoff-host', () => ({ receiveNetworkHandoff: vi.fn(), receiveHandoffTransfer: vi.fn() }));
vi.mock('../group-project-host', async () =>
  (await import('../__tests__/group-project-host-passthrough')).passthroughHostModule());
vi.mock('../annex-client', () => ({ getSatellites: vi.fn(() => []), scan: vi.fn(), startClient: vi.fn(), stopClient: vi.fn(), connect: vi.fn(), forgetSatellite: vi.fn(), retry: vi.fn() }));
vi.mock('../annex-chat-content', () => ({ readMobileChatContent: vi.fn() }));
vi.mock('../agent-runtime/chat-files', async (importOriginal) => ({
  ...await importOriginal<typeof import('../agent-runtime/chat-files')>(),
  agentFolders: vi.fn(async () => ['/test/project/.clubhouse/agents/a', '/test/project']),
}));
vi.mock('../mobile-helper-requests', () => ({
  buildMobileHelperRequests: vi.fn(() => []),
  runHelperCommand: vi.fn(async () => ({ requestId: 'hstart_1', kind: 'start', declined: true })),
}));
vi.mock('../log-service', () => ({
  appLog: vi.fn(),
}));
vi.mock('../group-project-bulletin', () => ({
  getBulletinBoard: vi.fn().mockReturnValue({
    getDigest: vi.fn().mockResolvedValue([]),
    getTopicMessages: vi.fn().mockResolvedValue([]),
    getAllMessages: vi.fn().mockResolvedValue([]),
    postMessage: vi.fn().mockResolvedValue({ id: 'msg_1', sender: 'test', topic: 'test', body: 'test', timestamp: new Date().toISOString() }),
  }),
}));
