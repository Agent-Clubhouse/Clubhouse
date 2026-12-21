import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Real policy producer, Actions facade/engine/history store and Annex history
// adapter. Native, agent, peer and notification effects are inert at their ports.
const fixture = vi.hoisted(() => ({ dir: '', effect: vi.fn() }));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('events');
  return {
    app: Object.assign(new EventEmitter(), { getPath: () => fixture.dir }),
    powerMonitor: Object.assign(new EventEmitter(), { getSystemIdleTime: () => 0 }),
    BrowserWindow: { getFocusedWindow: () => null },
  };
});
vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
vi.mock('../telemetry/persist', () => ({ persist: { recovery: vi.fn(), timed: (_area: string, run: () => Promise<void>) => run() } }));
vi.mock('./agent-system', () => ({ isAgentRunning: () => false }));
vi.mock('./annex-device-presence', () => ({ devicePresenceOnline: () => undefined }));
vi.mock('./annex-devices', () => ({ listDevices: () => [] }));
vi.mock('./group-project-registry', () => ({ groupProjectRegistry: { getSync: () => null } }));
vi.mock('./group-project-host', () => ({ groupProjectHost: { isThisMachine: () => true, list: async () => [], post: fixture.effect } }));
vi.mock('./group-project-roles', () => ({ groupProjectMay: () => false }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: () => undefined, isAgentStoppingError: () => false }));
vi.mock('./app-event-bus', () => ({ onAppEvent: () => () => {}, publishAppEvent: vi.fn(), setAgentChain: vi.fn() }));
vi.mock('./app-event-sources', () => ({ knownAgent: () => undefined, knownAgents: () => new Map() }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getBindingsForAgent: () => [] } }));
vi.mock('./clubhouse-mcp/orchestration-gate', () => ({ isCrossProjectEnabled: () => false, isOrchestrationEnabled: () => false, orchestrationControl: () => undefined }));
vi.mock('./connection-grants-store', () => ({ localConnectionWakeOn: () => false }));
vi.mock('./dispatcher/dispatcher-settings', () => ({ isDispatcherEnabled: () => false }));
vi.mock('./clubhouse-mcp/tools/agent-lifecycle', () => ({ agentInputReadiness: () => 'running', sleepAgent: fixture.effect, wakeWiredAgent: fixture.effect }));
vi.mock('./clubhouse-mcp/tools/dispatcher-delivery', () => ({ deliverToDispatcher: fixture.effect, dispatcherInboxId: (id: string) => id }));
vi.mock('./dispatcher/dispatcher-usage', () => ({ noteDispatcherBackgroundWork: fixture.effect, clearDispatcherBackgroundWork: fixture.effect }));
vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherAgentId: () => 'fixture-dispatcher', dispatcherDisplayName: () => 'Fixture', isDispatcherAgentId: () => false, isDispatcherIdentityAgentId: () => false, isDispatcherPath: () => false }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./notification-service', () => ({ getSettings: () => ({ enabled: false }), sendNotification: fixture.effect }));
vi.mock('./project-store', () => ({
  list: async () => [], onProjectsChanged: () => () => {},
  peekProjects: async () => [{ id: 'fixture-project', path: path.join(fixture.dir, 'absent-project') }],
}));
vi.mock('./agent-grants-service', () => ({ grantsFromFacts: () => [] }));
vi.mock('./actions/quick-routing', () => ({ startActionQuickAgent: fixture.effect }));
vi.mock('./actions/remote-targets', () => ({
  canonicalActionReference: (id: string) => id, remoteActionAgent: () => undefined,
  remoteActionState: () => undefined, remoteSnapshotReady: () => false, remoteActionConnected: () => false,
  remoteSourceRefusal: () => 'Remote observation is unavailable in this fixture.',
  subscribeRemoteActionEvents: () => () => {},
  remoteMessageRefusal: () => null, sendRemoteActionMessage: fixture.effect,
  currentRemoteReceipt: (_owner: unknown, _dispatcher: unknown, receipt: unknown) => receipt,
}));

import { annexActions } from './annex-actions-host';
import { actionHistory, getAction, listActions, startActions, stopActions } from './actions';
import { AnnexActionsError } from './annex-actions';
import { _resetHandoffSecretSettingsForTesting, getHandoffSecretSettings, HandoffSecretPolicy, setHandoffSecretSettings } from './handoff-secret-settings';
import { withSettingsSurface } from './settings-audit';

beforeEach(async () => {
  fixture.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-secret-history-'));
  _resetHandoffSecretSettingsForTesting();
  await startActions();
});
afterEach(async () => {
  stopActions();
  _resetHandoffSecretSettingsForTesting();
  // Windows CI finished the body in 123ms but hit ENOTEMPTY during removal.
  await fs.promises.rm(fixture.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it('reads real sanitized confirmation and use receipts through Annex history without an executable Action, including reopen', async () => {
  const token = `ghp_${'a'.repeat(36)}`;
  const name = `fixtures/${token}.txt`;
  const settings = await withSettingsSurface('ui', undefined, () => setHandoffSecretSettings('fixture-project', [name, 'ordinary.txt']));
  const confirmationId = settings.historyActionIds[0];
  const check = vi.fn();
  const confirmation = annexActions.history(confirmationId, check);
  expect(check).toHaveBeenCalledTimes(2);
  expect(confirmation).toHaveLength(1);
  expect(confirmation[0]).toMatchObject({ actionId: confirmationId, externalSource: 'handoff_secret', owner: { kind: 'user' }, outcome: 'done' });
  expect(confirmation[0].steps[0].detail).toBe('fixtures/[redacted].txt\nordinary.txt');
  expect(JSON.stringify(confirmation)).not.toContain(token);

  const policy = await HandoffSecretPolicy.forProject('fixture-project');
  policy.scan(name, Buffer.from(token));
  await policy.recordUse('00000000-0000-4000-8000-000000000001', 'receiver');
  const ids = (await getHandoffSecretSettings('fixture-project')).historyActionIds;
  expect(ids).toHaveLength(2);
  const before = ids.map(id => annexActions.history(id, () => {}));
  expect(before[0][0].steps[0].detail).toBe('fixtures/[redacted].txt');
  expect(JSON.stringify(before)).not.toContain(token);
  for (const id of ids) {
    expect(getAction(id)).toBeUndefined();
    expect(actionHistory(id, { kind: 'agent', agentId: 'fixture-agent' })).toEqual([]);
    expect(actionHistory(id, { kind: 'dispatcher' })).toEqual([]);
    expect(actionHistory(id, { kind: 'user' })).toHaveLength(1);
  }
  expect(listActions()).toEqual([]);
  const historyFile = path.join(fixture.dir, 'action-history.json');
  const bytes = fs.readFileSync(historyFile);
  expect(bytes.toString()).not.toContain(token);
  stopActions();
  _resetHandoffSecretSettingsForTesting();
  await startActions();
  expect(ids.map(id => annexActions.history(id, () => {}))).toEqual(before);
  expect(fs.readFileSync(historyFile)).toEqual(bytes);
  expect(listActions()).toEqual([]);
  expect(fixture.effect).not.toHaveBeenCalled();
});

it('withholds the real private history on original-authority retirement before or after host lookup', async () => {
  const settings = await withSettingsSurface('ui', undefined, () => setHandoffSecretSettings('fixture-project', ['ordinary.txt']));
  const id = settings.historyActionIds[0];
  const refused = () => { throw new AnnexActionsError('action_authorization_revoked'); };
  expect(() => annexActions.history(id, refused)).toThrow('action_authorization_revoked');
  let calls = 0;
  expect(() => annexActions.history(id, () => { if (++calls === 2) refused(); })).toThrow('action_authorization_revoked');
  expect(calls).toBe(2);
  expect(annexActions.history(id, () => {})).toHaveLength(1);
  expect(fixture.effect).not.toHaveBeenCalled();
});
