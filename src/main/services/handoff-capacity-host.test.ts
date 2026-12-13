import { beforeEach, expect, it, vi } from 'vitest';
import * as path from 'path';
import * as os from 'os';
import type { QuotaView } from '../../shared/helper-routing';

const state = vi.hoisted(() => ({
  settings: { enableServer: true, networkEnabled: true, acceptHandoffs: true },
  projects: [] as Array<{ path: string }>, agents: [] as Array<{ id: string }>,
  runtimes: new Map<string, { isRunning(): boolean; getState(): string; getTurnState?(): string; hasPendingWork?(): boolean }>(),
  quota: 'unknown', agy: undefined as QuotaView | undefined, allowed: true, devices: [] as unknown[], post: vi.fn(),
  agreed: new Set<string>(), agreedCalls: [] as Array<[string, string]>,
}));
const machine = Array(32).fill('aa').join(':');
vi.mock('./annex-identity', () => ({ getOrCreateIdentity: () => ({ fingerprint: Array(32).fill('aa').join(':') }) }));
vi.mock('./annex-settings', () => ({ getSettings: () => state.settings, networkEnabled: () => state.settings.networkEnabled }));
vi.mock('./annex-devices', () => ({ listDevices: () => state.devices }));
vi.mock('./annex-client', () => ({ canReachMachine: () => true, postToMachine: (...args: unknown[]) => state.post(...args) }));
vi.mock('./project-store', () => ({ peekProjects: async () => state.projects }));
vi.mock('./agent-config', () => ({ peekDurableConfigs: async () => state.agents }));
vi.mock('./agent-registry', () => ({ agentRegistry: { getAllRegistrations: () => new Map([...state.runtimes.keys()].map((id) => [id, {}])) } }));
vi.mock('./headless-manager', () => ({ isHeadless: (id: string) => id === 'headless' }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: (id: string) => state.runtimes.get(id) }));
vi.mock('./provider-quota', () => ({ peekProviderQuota: (id: string) => id === 'antigravity-cli' && state.agy ? state.agy : { state: state.quota } }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ holdsGrant: () => state.allowed }));
vi.mock('./annex-control', () => ({
  peerAgreedFeature: (fingerprint: string, feature: string) => { state.agreedCalls.push([fingerprint, feature]); return state.agreed.has(fingerprint); },
}));
import { acceptingRemoteHandoffs, capacityAgentCounts, capacityProviders, handoffCapacityService, receiveCapacityProbe } from './handoff-capacity-host';

beforeEach(() => {
  state.settings = { enableServer: true, networkEnabled: true, acceptHandoffs: true };
  state.projects = [{ path: path.join(os.tmpdir(), 'capacity-project') }];
  state.agents = [];
  state.runtimes.clear();
  state.allowed = true;
  state.quota = 'unknown';
  state.agy = undefined;
  state.agreed = new Set();
  state.agreedCalls = [];
});

it('defaults acceptance to the active Annex setting, and honors either off switch', () => {
  expect(acceptingRemoteHandoffs()).toBe(true);
  state.settings.acceptHandoffs = false;
  expect(acceptingRemoteHandoffs()).toBe(false);
  state.settings.acceptHandoffs = true;
  state.settings.networkEnabled = false;
  expect(acceptingRemoteHandoffs()).toBe(false);
});

it.each([
  ['unknown', 'unknown'], ['known', 'available'], ['low', 'limited'], ['near_limit', 'limited'], ['exhausted', 'unavailable'],
])('maps cached quota %s to %s without querying a provider', (quota, expected) => {
  state.quota = quota;
  expect(Object.values(capacityProviders())).toEqual([expected, expected, expected, expected]);
});

it('samples every tracked provider locally, Antigravity included', () => {
  expect(Object.keys(capacityProviders())).toEqual(['claude-code', 'copilot-cli', 'codex-cli', 'antigravity-cli']);
});

it('distinguishes mixed capacity from healthy and provider-wide exhaustion without a target model', () => {
  const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
  state.agy = {
    state: 'exhausted', source: 'cli_query', asOf: new Date().toISOString(), unscopedLimitReached: false,
    buckets: [
      { group: 'Claude/GPT', bucket: 'weekly', window: 'weekly', usedPercent: 100, limitReached: true, resetsAt },
      { group: 'Gemini Models', bucket: 'weekly', window: 'weekly', usedPercent: 0, resetsAt },
    ],
  };
  expect(capacityProviders()['antigravity-cli']).toBe('limited');
  state.agy.unscopedLimitReached = true;
  expect(capacityProviders()['antigravity-cli']).toBe('unavailable');
  state.agy = { ...state.agy, state: 'known', unscopedLimitReached: false,
    buckets: state.agy.buckets!.map((bucket) => ({ ...bucket, usedPercent: 10, limitReached: false })) };
  expect(capacityProviders()['antigravity-cli']).toBe('available');
});

it('answers a peer without the capacity-providers feature with exactly the legacy keys', async () => {
  state.projects = [{ path: os.tmpdir() }];
  const peer = Array(32).fill('cd').join(':');
  const answer = await receiveCapacityProbe(peer, {}, Date.now());
  expect(answer.online && Object.keys(answer.providers)).toEqual(['claude-code', 'copilot-cli', 'codex-cli']);
  expect(state.agreedCalls).toEqual([[peer, 'capacity-providers']]);
});

it('answers a peer whose current link agreed the feature with every tracked provider', async () => {
  state.projects = [{ path: os.tmpdir() }];
  const peer = Array(32).fill('ce').join(':');
  state.agreed.add(peer);
  const answer = await receiveCapacityProbe(peer, {}, Date.now());
  expect(answer.online && Object.keys(answer.providers)).toEqual(['claude-code', 'copilot-cli', 'codex-cli', 'antigravity-cli']);
});

it('reads the agreement after sampling, so a link lost meanwhile gets the legacy shape', async () => {
  state.projects = [{ path: os.tmpdir() }];
  const peer = Array(32).fill('cf').join(':');
  state.agreed.add(peer);
  const answer = await receiveCapacityProbe(peer, {}, Date.now(), () => false);
  expect(answer.online && Object.keys(answer.providers)).toEqual(['claude-code', 'copilot-cli', 'codex-cli']);
});

it('counts idle durable, sleeping, busy and quick agents once across duplicate project entries', async () => {
  state.projects.push(state.projects[0]);
  state.agents = [{ id: 'idle' }, { id: 'sleeping' }, { id: 'busy' }, { id: 'queued' }, { id: 'headless' }];
  state.runtimes.set('idle', { isRunning: () => true, getState: () => 'idle' });
  state.runtimes.set('busy', { isRunning: () => true, getState: () => 'running' });
  state.runtimes.set('queued', { isRunning: () => true, getState: () => 'idle', hasPendingWork: () => true });
  state.runtimes.set('quick', { isRunning: () => true, getState: () => 'idle' });
  expect(await capacityAgentCounts()).toEqual({ running: 4, sleeping: 1, idleDurable: 1 });
});

it('counts a terminal agent as idle only when its turn is known to have ended (#4647)', async () => {
  state.projects = [{ path: os.tmpdir() }];
  state.agents = [{ id: 'ended' }, { id: 'unreported' }];
  state.runtimes.set('ended', { isRunning: () => true, getState: () => 'idle', getTurnState: () => 'idle' });
  state.runtimes.set('unreported', { isRunning: () => true, getState: () => 'idle', getTurnState: () => 'unknown' });
  expect(await capacityAgentCounts()).toEqual({ running: 1, sleeping: 0, idleDurable: 1 });
});

it('checks device.read before sampling, including an agent holding a stale tool list', async () => {
  state.allowed = false;
  await expect(handoffCapacityService().probe('caller', machine)).rejects.toThrow('not authorized');
  expect(state.post).not.toHaveBeenCalled();
});

it('refuses additional peer fields before any resource sampling', async () => {
  await expect(receiveCapacityProbe(machine, { path: os.tmpdir() })).rejects.toThrow('Invalid capacity request');
});

it('carries the sample cancellation signal and a bounded response size to the pinned HTTP transport', async () => {
  const other = Array(32).fill('be').join(':');
  state.devices = [{ fingerprint: other, role: 'member', kind: 'desktop', lastSeen: '' }];
  state.post.mockResolvedValue({ status: 200, body: {
    machine: other, online: true, sampledAt: 100, lastSeen: 100,
    agents: { running: 0, sleeping: 0, idleDurable: 0 }, load: 'low', disk: 'ample', providers: capacityProviders(), accepting_handoffs: true,
  } });
  expect((await handoffCapacityService().probe('caller', other))[0].online).toBe(true);
  expect(state.post).toHaveBeenCalledWith(other, '/api/v1/network/handoff-capacity', {}, {
    signal: expect.any(AbortSignal), maxResponseBytes: 16 * 1024,
  });
});
