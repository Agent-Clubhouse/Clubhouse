import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type { AnnexPeer } from '../../shared/types';
import type { HandoffPolicyView } from '../../shared/remote-handoff-policy';
const state = vi.hoisted(() => ({ dir: '', generation: 0, receipt: vi.fn(), missing: false }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => state.dir }));
vi.mock('./project-store', () => ({
  projectRegistryMutationState: () => ({ generation: state.generation, pending: false }),
  peekProjects: async () => state.missing ? [] : [{ id: 'project', name: 'Project', path: path.join(state.dir, 'project') }],
  peekProjectsChecked: async () => ({ readable: true, projects: state.missing ? [] : [{ id: 'project', name: 'Project', path: path.join(state.dir, 'project') }] }),
}));
vi.mock('./actions', () => ({ actionsReady: () => true, recordExternalRun: state.receipt }));
vi.mock('../telemetry/persist', () => ({ persist: { recovery: vi.fn(), timed: (_area: string, run: () => Promise<void>) => run() } }));
import { HostHandoffPolicy } from './remote-handoff-policy-host';
import { RemoteHandoffPolicy, HandoffPolicyError } from './remote-handoff-policy';
import { dispatchHandoffPolicyRoute } from './remote-handoff-policy-routes';
import { HumanPairingLifetimes } from './annex-human-pairing';
import { _resetHandoffSecretSettingsForTesting, getHandoffSecretSettings, setHandoffSecretSettings } from './handoff-secret-settings';
import { _resetHandoffTransferSettingsForTesting, getHandoffTransferBounds, setHandoffTransferBounds } from './handoff-transfer-settings';
import { HANDOFF_TRANSFER_DEFAULTS } from '../../shared/handoff-manifest';
import { withSettingsSurface } from './settings-audit';
const change = { kind: 'bounds' as const, bounds: { totalBytes: 2048, perFileBytes: 1024, maxFiles: 1 } };
let service: RemoteHandoffPolicy, peer: AnnexPeer, session: boolean, pairings: HumanPairingLifetimes;
let now: number, elapsed: number;
function capture() {
  const original = pairings.capture('peer');
  return { owner: String(original.key), current: () => { if (!original.current()) throw new HandoffPolicyError('handoff_policy_authorization_changed', 403); } };
}
const read = async () => {
  const response = await dispatchHandoffPolicyRoute(service, { kind: 'read', projectId: 'project', readBody: async () => Buffer.alloc(0) }, capture);
  expect(response.status).toBe(200); return response.body as HandoffPolicyView;
};
const submit = (view: HandoffPolicyView, input: unknown = change) => dispatchHandoffPolicyRoute(service, { kind: 'submit',
  readBody: async () => Buffer.from(JSON.stringify({ intent: view.intent, change: input })) }, capture);
beforeEach(() => {
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-handoff-policy-'));
  fs.mkdirSync(path.join(state.dir, 'project'));
  fs.writeFileSync(path.join(state.dir, 'projects.json'), '{}');
  state.generation = 0; state.missing = false; state.receipt.mockResolvedValue(undefined);
  _resetHandoffSecretSettingsForTesting(); _resetHandoffTransferSettingsForTesting();
  now = 1_000; elapsed = 0;
  service = new RemoteHandoffPolicy(new HostHandoffPolicy(), () => now, () => elapsed);
  peer = { fingerprint: 'peer', pin: 'same-pin', alias: 'Original', role: 'member', kind: 'desktop' } as AnnexPeer;
  session = false;
  pairings = new HumanPairingLifetimes(() => ({ peer, session }), p => [p.fingerprint, p.pin, p.role]);
});
afterEach(() => { removeTestTempDirSync(state.dir); });

it('round-trips real registered-host settings and coalesces duplicate submissions before discovery/audit', async () => {
  const view = await read();
  const [first, duplicate] = await Promise.all([submit(view), submit(view)]);
  expect(first.body).toEqual({ state: 'completed' });
  expect(['pending', 'completed']).toContain((duplicate.body as { state: string }).state);
  expect((await submit(view)).body).toEqual({ state: 'completed' });
  expect(await getHandoffTransferBounds('project')).toEqual(change.bounds);
  expect((await read()).bounds).toEqual(change.bounds);
  expect(state.receipt).not.toHaveBeenCalled();
  expect((await submit(view, { kind: 'not-secret', paths: ['fixture.txt'] })).status).toBe(409);
});
it('durably confirms remote exact paths only after one audit and coalesces duplicate secret submissions', async () => {
  const view = await read();
  state.receipt.mockImplementationOnce(async () => expect((await getHandoffSecretSettings('project')).notSecretPaths).toEqual([]));
  const input = { kind: 'not-secret', paths: ['fixture.txt'] };
  const [first, duplicate] = await Promise.all([submit(view, input), submit(view, input)]);
  expect(first.body).toEqual({ state: 'completed' });
  expect(['pending', 'completed']).toContain((duplicate.body as { state: string }).state);
  expect((await submit(view, input)).body).toEqual({ state: 'completed' });
  expect(state.receipt).toHaveBeenCalledOnce();
  expect((await read()).notSecretPaths).toEqual(['fixture.txt']);
  _resetHandoffSecretSettingsForTesting();
  expect((await getHandoffSecretSettings('project')).notSecretPaths).toEqual(['fixture.txt']);
});
it.each([false, true])('checks the same effective pairing after secret audit and before policy rename (session=%s)', async useSession => {
  session = useSession; const view = await read();
  state.receipt.mockImplementationOnce(async () => pairings.renew('peer'));
  const rename = vi.spyOn(fs.promises, 'rename');
  expect((await submit(view, { kind: 'not-secret', paths: ['fixture.txt'] })).status).toBe(403);
  expect(rename).not.toHaveBeenCalled();
  expect(await getHandoffSecretSettings('project')).toEqual({ notSecretPaths: [], historyActionIds: [] });
  expect(fs.existsSync(path.join(state.dir, 'handoff-secret-settings.json'))).toBe(false);
});
it.each(['renew', 'shadow', 'generation', 'target', 'expiry'] as const)('refuses final publication after temp fsync when original %s retires', async reason => {
  const view = await read(), originalOpen = fs.promises.open;
  vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
    const handle = await originalOpen(...args), sync = handle.sync.bind(handle);
    handle.sync = async () => {
      await sync();
      if (reason === 'renew') pairings.renew('peer');
      if (reason === 'shadow') session = true;
      if (reason === 'generation') state.generation++;
      if (reason === 'target') fs.renameSync(path.join(state.dir, 'project'), path.join(state.dir, 'old-project'));
      if (reason === 'expiry') elapsed += 5 * 60_000;
    };
    return handle;
  });
  const rename = vi.spyOn(fs.promises, 'rename');
  const result = await submit(view);
  expect(result.status).toBe(reason === 'renew' || reason === 'shadow' ? 403 : 200);
  if (result.status === 200) expect(result.body).toEqual({ state: 'unknown' });
  expect(rename).not.toHaveBeenCalled();
  expect(await getHandoffTransferBounds('project')).toEqual(HANDOFF_TRANSFER_DEFAULTS);
});
it('keeps alias-only edits current, preserving normal local actorless writes without a precondition', async () => {
  const view = await read(); peer.alias = 'New alias'; pairings.observe();
  expect((await submit(view)).body).toEqual({ state: 'completed' });
  await withSettingsSurface('ui', undefined, () => setHandoffTransferBounds('project', HANDOFF_TRANSFER_DEFAULTS));
  await withSettingsSurface('ui', undefined, () => setHandoffSecretSettings('project', ['fixture.txt']));
  expect((await getHandoffSecretSettings('project')).notSecretPaths).toEqual(['fixture.txt']);
}, 30_000);
it('captures original authority before receiving a held POST body, never adopting an equal-scalar re-pair', async () => {
  const view = await read(); let release!: (bytes: Buffer) => void;
  const result = dispatchHandoffPolicyRoute(service, { kind: 'submit', readBody: () => new Promise(resolve => { release = resolve; }) }, capture);
  pairings.renew('peer'); release(Buffer.from(JSON.stringify({ intent: view.intent, change })));
  expect((await result).status).toBe(403);
  expect(await getHandoffTransferBounds('project')).toEqual(HANDOFF_TRANSFER_DEFAULTS);
});
it('refuses a competing local edit and stale registered target before dispatch', async () => {
  const view = await read();
  await withSettingsSurface('ui', undefined, () => setHandoffTransferBounds('project', { ...change.bounds, totalBytes: 4096 }));
  expect((await submit(view)).body).toMatchObject({ state: 'refused', notDispatched: true });
  expect((await getHandoffTransferBounds('project')).totalBytes).toBe(4096);
  const next = await read(); state.missing = true; state.generation++;
  expect((await submit(next)).body).toMatchObject({ state: 'refused', notDispatched: true });
});
it('keeps unknown/expired/restarted IDs status-only and requires a distinct fresh read plus explicit submit', async () => {
  const view = await read(); now += 3600_000; elapsed += 3600_000;
  expect((await submit(view)).body).toEqual({ state: 'unknown' });
  expect(await getHandoffTransferBounds('project')).toEqual(HANDOFF_TRANSFER_DEFAULTS);
  const fresh = await read(); expect(fresh.intent.id).not.toBe(view.intent.id);
  expect(await getHandoffTransferBounds('project')).toEqual(HANDOFF_TRANSFER_DEFAULTS);
  expect((await submit(fresh)).body).toEqual({ state: 'completed' });
  const original = capture(); service = new RemoteHandoffPolicy(new HostHandoffPolicy());
  expect(service.status(original.owner, fresh.intent, original.current)).toEqual({ state: 'unknown' });
  expect((await submit(fresh)).body).toEqual({ state: 'unknown' });
});
it('does not extend the original review deadline after a wall jump, correction and exact monotonic expiry', async () => {
  now += 3600_000; const view = await read();
  now -= 3600_000; elapsed += 5 * 60_000;
  expect((await submit(view)).body).toEqual({ state: 'unknown' });
  expect(await getHandoffTransferBounds('project')).toEqual(HANDOFF_TRANSFER_DEFAULTS);
});
it('keeps a completed receipt queryable after target deletion but denies replacement pairing ownership', async () => {
  const view = await read(), original = capture();
  expect((await submit(view)).body).toEqual({ state: 'completed' });
  state.missing = true; state.generation++;
  expect(service.status(original.owner, view.intent, original.current)).toEqual({ state: 'completed' });
  pairings.renew('peer'); const replacement = capture();
  expect(() => service.status(replacement.owner, view.intent, replacement.current)).toThrow('handoff_policy_authorization_changed');
});
it.each([null, 1, [], 'text', { intent: null, change }, { intent: {}, change }])('returns a structured 400 for malformed valid JSON: %j', async raw => {
  const response = await dispatchHandoffPolicyRoute(service, { kind: 'submit', readBody: async () => Buffer.from(JSON.stringify(raw)) }, capture);
  expect(response).toEqual({ status: 400, body: { error: 'invalid_handoff_policy' } });
});
