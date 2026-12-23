/** Incoming file offers in Needs you (#5167): shown to devices, one answer, cleared everywhere, outcome reported. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-grants-service', () => ({ setAgentGrant: vi.fn() }));
vi.mock('./clubhouse-mcp/tools/helper-delivery', () => ({ deliverHelperUpdate: vi.fn(async () => 'delivered') }));
vi.mock('./grant-telemetry', () => ({ recordGrantRequest: vi.fn() }));

import {
  _resetFileOfferRequestsForTesting, attachFileOfferRequests, claimFileOfferOnThisComputer, listFileOfferOutcomes,
  reconcileFileOffers, type FileOfferHost,
} from './file-offer-requests';
import { _resetGrantRequestsForTesting, listGrantRequests, onGrantRequestsChanged, type GrantRequestChange } from './grant-requests';
import { answerGrantRequest } from './grant-request-answers';
import { buildMobileGrantRequests, grantSnapshotForPeer, runGrantCommand, type GrantRequestPlaces } from './mobile-grant-requests';
import { withSettingsSurface } from './settings-audit';
import { HandoffArtifactError } from './handoff-artifact-errors';
import { FILE_OFFER_REVIEW_MODE } from '../../shared/approval-features';
import type { HandoffArtifactOffer } from '../../shared/handoff-artifacts';
import type { StoredHandoffArtifact } from './handoff-artifact-store';
import type { MobileCommand } from '../../shared/mobile-control';

const SENDER = 'a'.repeat(64);
const ME = 'b'.repeat(64);
const OFFER = '0b5d5f7e-3c1a-4f00-8a00-000000000001';
const PHONE = 'phone-fingerprint';
const places: GrantRequestPlaces = { projects: [], app: { projectId: '__app__', agentId: '__app__' }, dispatcher: null };
const FEATURES = [FILE_OFFER_REVIEW_MODE];

function record(state: HandoffArtifactOffer['state'] = 'offered', id = OFFER): StoredHandoffArtifact {
  const now = Date.now();
  return {
    direction: 'received', owner: 'o'.repeat(32),
    offer: {
      v: 1, kind: 'artifact', id, createdAt: now, expiresAt: now + 60 * 60_000,
      from: { machine: SENDER, actor: 'dispatcher', name: 'Dispatcher' }, to: { machine: ME },
      manifest: { v: 1, kind: 'artifact', file: { name: 'report.pdf', size: 2048, sha256: 'c'.repeat(64) }, inspection: { detected: 'binary', archive: false, coverage: 'path-only' }, manifest_sha256: 'd'.repeat(64) },
      state,
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

let records: StoredHandoffArtifact[];
let listener: ((records: StoredHandoffArtifact[]) => void) | undefined;
let host: FileOfferHost & { saveUnattended: ReturnType<typeof vi.fn>; decline: ReturnType<typeof vi.fn> };
let refresh: ReturnType<typeof vi.fn<() => void>>;
/** Drains queued promise work (answers, listings) without a timer. */
const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
const commit = (next: StoredHandoffArtifact[]) => { records = next; listener?.(next); };

function grantAnswer(requestId: string, answer: 'allow_once' | 'decline'): Extract<MobileCommand, { type: 'grant.answer' }> {
  return { type: 'grant.answer', commandId: `cmd-${Math.random()}`, requestId, answer } as Extract<MobileCommand, { type: 'grant.answer' }>;
}
const fromPhone = (requestId: string, answer: 'allow_once' | 'decline', options: { assertAuthorized?: () => void; features?: string[]; actor?: string } = {}) =>
  withSettingsSurface('mobile', options.actor ?? PHONE, () => runGrantCommand(grantAnswer(requestId, answer), places, {
    assertAuthorized: options.assertAuthorized ?? (() => {}), viewer: PHONE, features: options.features ?? FEATURES,
  }));
const pendingFileOfferRequests = () => listGrantRequests().filter((r) => !!r.fileOfferReview);
const requestId = () => pendingFileOfferRequests()[0]!.requestId;

beforeEach(async () => {
  _resetGrantRequestsForTesting();
  _resetFileOfferRequestsForTesting();
  records = [record()];
  listener = undefined;
  refresh = vi.fn<() => void>();
  host = {
    // Like the service: the journal commits the settled state before the answer resolves.
    saveUnattended: vi.fn(async () => { commit([record('saved')]); return { offer: { ...record().offer, state: 'saved' as const }, cleanupFailed: false, savedAs: 'report (1).pdf' }; }),
    decline: vi.fn(async () => { commit([record('declined')]); return { offer: { ...record().offer, state: 'declined' as const }, cleanupFailed: false }; }),
    onRecordsChanged: (next) => { listener = next; return () => { listener = undefined; }; },
    pendingReceived: async () => records.filter((r) => ['offered', 'transferring', 'verified'].includes(r.offer.state)),
  };
  attachFileOfferRequests({ host, downloads: () => '/Users/me/Downloads', computerName: () => 'Studio Mac', current: () => {}, refresh });
  await settle();
});

describe('an incoming file offer in Needs you', () => {
  it('appears for a paired device with sender, file name and size', () => {
    const [request] = pendingFileOfferRequests();
    expect(request).toMatchObject({ agentId: '__app__', projectPath: '__app__', kind: 'call', toolName: 'file_offer.receive', actions: [] });
    const rows = grantSnapshotForPeer(buildMobileGrantRequests(places), { fingerprint: PHONE, networkEnabled: true, sessionOnly: false, hostLabel: 'Laptop', surface: 'mobile', features: FEATURES }).grantRequests;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      requestId: request.requestId, projectId: '__app__', answers: ['allow_once', 'decline'],
      fileOfferReview: { offerId: OFFER, machine: SENDER, machineName: 'Studio Mac', sender: { actor: 'dispatcher', name: 'Dispatcher' }, file: { name: 'report.pdf', size: 2048, reportedType: 'binary' } },
    });
    expect(rows[0].summary).toBe('The Dispatcher on Studio Mac offers the file "report.pdf" (2 KB).');
  });

  it('shows an older viewer only that an offer waits, with no answers', async () => {
    const rows = grantSnapshotForPeer(buildMobileGrantRequests(places), { fingerprint: PHONE, networkEnabled: true, sessionOnly: false, hostLabel: 'Laptop', surface: 'mobile', features: [] }).grantRequests;
    expect(rows[0]).toMatchObject({ reviewUnavailable: true, answers: [], summary: 'A file offer waits in Needs you on Laptop.' });
    expect(rows[0].fileOfferReview).toBeUndefined();
    await expect(fromPhone(requestId(), 'allow_once', { features: [] })).rejects.toMatchObject({ code: 'review_unavailable' });
    expect(host.saveUnattended).not.toHaveBeenCalled();
    expect(pendingFileOfferRequests()).toHaveLength(1);
  });

  it('asks once per offer, and withdraws the request when the offer is settled or cancelled elsewhere', async () => {
    reconcileFileOffers(records); reconcileFileOffers(records);
    expect(pendingFileOfferRequests()).toHaveLength(1);
    commit([record('cancelled')]);
    await settle();
    expect(pendingFileOfferRequests()).toHaveLength(0);
  });

  it('withdraws the request when the offer expires, though nothing is committed then', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const soon = record(); soon.offer.expiresAt = Date.now() + 5_000;
      records = [soon];
      reconcileFileOffers(records);
      expect(pendingFileOfferRequests()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_002);
      expect(pendingFileOfferRequests()).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it('looks again within a minute, so turning receiving off or unpairing withdraws the request', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      reconcileFileOffers(records);
      expect(pendingFileOfferRequests()).toHaveLength(1);
      records = []; // the service now hides it; nothing was committed
      await vi.advanceTimersByTimeAsync(60_002);
      expect(pendingFileOfferRequests()).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it('lists only through the service, so a stale listing cannot bring back an answered offer', async () => {
    const slow = deferred<StoredHandoffArtifact[]>();
    const original = host.pendingReceived;
    host.pendingReceived = vi.fn().mockReturnValueOnce(slow.promise).mockImplementation(original);
    listener?.(records); // starts the slow listing
    commit([record('declined')]); // a newer listing sees it answered
    await settle();
    slow.resolve([record()]);
    await settle();
    expect(pendingFileOfferRequests()).toHaveLength(0);
  });

  it('accepting from a device saves into Downloads, clears everywhere and reports the outcome', async () => {
    const changes: GrantRequestChange[] = [];
    onGrantRequestsChanged((change) => changes.push(change));
    const id = requestId();
    await expect(fromPhone(id, 'allow_once')).resolves.toMatchObject({ requestId: id, answer: 'allow_once' });
    // Cleared at once, for every device and this computer's Needs you.
    expect(changes).toContainEqual({ kind: 'closed', requestIds: [id], reason: 'answered', allowed: false });
    expect(listGrantRequests()).toHaveLength(0);
    expect(buildMobileGrantRequests(places).filter((r) => r.fileOfferReview)).toHaveLength(0);
    expect(host.saveUnattended).toHaveBeenCalledWith(expect.anything(), OFFER, '/Users/me/Downloads');
    await settle();
    expect(listFileOfferOutcomes()).toEqual([expect.objectContaining({ offerId: OFFER, requestId: id, state: 'received', answeredOn: 'device', savedAs: 'report (1).pdf', folder: 'downloads', fileName: 'report.pdf' })]);
    expect(refresh).toHaveBeenCalled();
    const rows = grantSnapshotForPeer(buildMobileGrantRequests(places), { fingerprint: PHONE, networkEnabled: true, sessionOnly: false, hostLabel: 'Laptop', surface: 'mobile', features: FEATURES }).grantRequests;
    expect(rows).toEqual([expect.objectContaining({ requestId: `file_offer_outcome_${OFFER}`, answers: [], summary: 'Received "report.pdf" from Studio Mac as "report (1).pdf" in Downloads.', fileOfferOutcome: expect.objectContaining({ state: 'received' }) })]);
    // Outcome rows are for viewers that declared the feature, and can't be answered.
    expect(grantSnapshotForPeer(buildMobileGrantRequests(places), { fingerprint: PHONE, networkEnabled: true, sessionOnly: false, hostLabel: 'Laptop', surface: 'mobile', features: [] }).grantRequests).toEqual([]);
    await expect(fromPhone(`file_offer_outcome_${OFFER}`, 'decline')).rejects.toMatchObject({ code: 'grant_request_not_found' });
    expect(pendingFileOfferRequests()).toHaveLength(0);
  });

  it('declining from a device reports declined', async () => {
    await fromPhone(requestId(), 'decline');
    commit([record('declined')]);
    await settle();
    expect(host.decline).toHaveBeenCalledOnce();
    expect(host.saveUnattended).not.toHaveBeenCalled();
    expect(listFileOfferOutcomes()).toEqual([expect.objectContaining({ state: 'declined', answeredOn: 'device' })]);
  });

  it('reports a failed save and asks again while the offer can still be saved', async () => {
    host.saveUnattended.mockRejectedValueOnce(new HandoffArtifactError('interrupted'));
    await fromPhone(requestId(), 'allow_once');
    await settle(); await settle();
    expect(listFileOfferOutcomes()).toEqual([expect.objectContaining({ state: 'failed', reason: 'interrupted' })]);
    expect(pendingFileOfferRequests()).toHaveLength(1);
  });
});

describe('one answer, whichever side answers first', () => {
  it('two devices at once: exactly one answer is taken', async () => {
    const id = requestId();
    const results = await Promise.allSettled([fromPhone(id, 'allow_once'), fromPhone(id, 'decline')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'grant_request_not_found' } });
    expect(host.saveUnattended.mock.calls.length + host.decline.mock.calls.length).toBe(1);
  });

  it('a device first: this computer\'s Save or Decline is refused while it is under way', async () => {
    const save = deferred<{ offer: HandoffArtifactOffer; cleanupFailed: boolean; savedAs: string }>();
    host.saveUnattended.mockReturnValueOnce(save.promise);
    await fromPhone(requestId(), 'allow_once');
    expect(() => claimFileOfferOnThisComputer(OFFER)).toThrow(expect.objectContaining({ code: 'busy' }));
    save.resolve({ offer: { ...record().offer, state: 'saved' }, cleanupFailed: false, savedAs: 'report.pdf' });
    commit([record('saved')]);
    await settle();
    expect(host.saveUnattended).toHaveBeenCalledOnce();
  });

  it('this computer first: a device answering afterwards finds the request gone', async () => {
    const id = requestId();
    const ended = claimFileOfferOnThisComputer(OFFER);
    expect(listGrantRequests()).toHaveLength(0);
    await expect(fromPhone(id, 'allow_once')).rejects.toMatchObject({ code: 'grant_request_not_found' });
    commit([record('saved')]);
    ended({ state: 'received', savedAs: 'report.pdf' });
    await settle();
    expect(host.saveUnattended).not.toHaveBeenCalled();
    expect(listFileOfferOutcomes()).toEqual([expect.objectContaining({ state: 'received', answeredOn: 'this_computer', folder: 'chosen', requestId: id })]);
  });

  it('a cancelled Save on this computer asks again in Needs you', async () => {
    const ended = claimFileOfferOnThisComputer(OFFER);
    expect(pendingFileOfferRequests()).toHaveLength(0);
    ended({ state: 'cancelled' });
    await settle();
    expect(pendingFileOfferRequests()).toHaveLength(1);
    expect(listFileOfferOutcomes()).toEqual([]);
  });
});

describe('who may answer', () => {
  it('refuses a device whose authorization changed, and nothing is taken', async () => {
    const id = requestId();
    const revoked = () => { throw new Error('authorization_revoked'); };
    await expect(fromPhone(id, 'allow_once', { assertAuthorized: revoked })).rejects.toThrow('authorization_revoked');
    expect(host.saveUnattended).not.toHaveBeenCalled();
    expect(pendingFileOfferRequests().map((r) => r.requestId)).toEqual([id]);
  });

  it('refuses a command that is not the authenticated device\'s own approval UI', async () => {
    await expect(fromPhone(requestId(), 'allow_once', { actor: 'another-device' })).rejects.toMatchObject({ code: 'grant_answer_not_offered' });
    expect(host.saveUnattended).not.toHaveBeenCalled();
  });

  it('refuses an agent or the app itself, and an Allow on this computer goes through its folder picker instead', async () => {
    const id = requestId();
    await expect(withSettingsSurface('mcp' as never, 'agent-1', () => answerGrantRequest(id, true, undefined, () => {}))).resolves.toMatchObject({ ok: false });
    await expect(answerGrantRequest(id, true)).resolves.toMatchObject({ ok: false });
    await expect(withSettingsSurface('ui', undefined, () => answerGrantRequest(id, true))).resolves.toMatchObject({ ok: false, error: expect.stringContaining('Choose a folder') });
    expect(host.saveUnattended).not.toHaveBeenCalled();
    expect(pendingFileOfferRequests()).toHaveLength(1);
    // Decline in this computer's Needs you is a normal answer.
    await expect(withSettingsSurface('ui', undefined, () => answerGrantRequest(id, false))).resolves.toEqual({ ok: true });
    await settle();
    expect(host.decline).toHaveBeenCalledOnce();
  });
});
