import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import fixture from '../../../specs/fixtures/grant-approval-digest-parity.json';
import { APPROVAL_FEATURES } from '../../shared/approval-features';
import { connectionApprovalView, reviewApprovalView } from '../../shared/approval-routing';
import type { GrantRequest } from '../../shared/grant-requests';
import type { MobileGrantAnswer, MobileGrantRequest } from '../../shared/mobile-control';
import { extractRawRequestPayload, parseStructuredJsonFields } from '../../renderer/features/agents/GrantRequestReviewSummary';

const mocks = vi.hoisted(() => ({
  setAgentGrant: vi.fn(async () => ({ rows: [] })),
  rows: [] as unknown[],
  answerRemoteGrantRequest: vi.fn(async (..._args: unknown[]) => ({ status: 'completed' })),
}));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/grant-telemetry', () => ({ recordGrantRequest: vi.fn() }));
vi.mock('../services/agent-grants-service', () => ({ setAgentGrant: mocks.setAgentGrant }));
vi.mock('../services/clubhouse-mcp/tools/helper-delivery', () => ({ deliverHelperUpdate: vi.fn(async () => 'delivered') }));
vi.mock('../services/annex-peers', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/annex-peers')>(),
  listPeers: () => [{ fingerprint: 'studio' }], controlledFromHere: () => true, peerNeedsPairing: () => false,
}));
vi.mock('../services/annex-client', () => ({
  satelliteKeyFor: () => 'studio',
  canReachMachine: () => true,
  getSatellites: () => [{ fingerprint: 'studio', snapshot: { grantRequests: mocks.rows } }],
  answerRemoteGrantRequest: mocks.answerRemoteGrantRequest,
}));

import { answerBrowserEvaluateApproval, requestBrowserEvaluateApproval } from '../services/browser-evaluate-approval';
import { answerFollowerApproval } from '../services/dispatcher-lead-approvals';
import { _resetFileOfferRequestsForTesting, attachFileOfferRequests, type FileOfferHost } from '../services/file-offer-requests';
import { answerGrantRequest } from '../services/grant-request-answers';
import { _resetGrantRequestsForTesting, consumeCallApproval, listGrantRequests, peekGrantRequest, recordGrantRequest } from '../services/grant-requests';
import type { StoredHandoffArtifact } from '../services/handoff-artifact-store';
import { buildMobileGrantRequests, grantSnapshotForPeer, runGrantCommand, setGrantRequestRelay, toMobileGrantRequest, type GrantRequestPlaces } from '../services/mobile-grant-requests';
import { createGrantRelay } from '../services/remote-grant-relay';
import { withSettingsSurface } from '../services/settings-audit';

interface Vector { id: string; reviewType: string; requiredFeatures: string[]; request: MobileGrantRequest; canonical: string; sha256Hex: string }
const vectors = fixture.vectors as unknown as Vector[];
const plainRequests = fixture.plainRequests as unknown as Array<Pick<Vector, 'id' | 'requiredFeatures' | 'request'>>;
const vector = (id: string) => vectors.find((v) => v.id === id)!;
const plain = (id: string) => plainRequests.find((p) => p.id === id)!;

const REPO_ROOT = path.resolve(__dirname, '../../..');
const KEY = 'digest-parity';
const PHONE = 'phone';
const STALE = '0'.repeat(64);
const ALL = [...APPROVAL_FEATURES];
const places: GrantRequestPlaces = { projects: [{ id: 'demo', path: '/projects/demo' }], app: { projectId: '__app__', agentId: '__app__' }, dispatcher: null };
type Surface = 'mobile' | 'annex_desktop';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const canonicalOf = (row: MobileGrantRequest) => (reviewApprovalView(row) ?? connectionApprovalView(row))?.canonical;
const allowOf = (row: MobileGrantRequest): MobileGrantAnswer => (row.kind === 'call' ? 'allow_once' : 'allow_lasting');
const reversedKeys = (value: unknown): unknown => Array.isArray(value) ? value.map(reversedKeys)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reversedKeys(v)])) : value;

/** The host's own stored request behind a row. */
function stored(row: MobileGrantRequest): GrantRequest {
  const { arguments: args, detail, toolName, target, reason, agent, requestedAt, projectId } = row;
  return {
    requestId: row.requestId, kind: row.kind, agentId: agent.agentId, agentName: agent.name,
    projectPath: projectId === '__app__' ? '__app__' : '/projects/demo',
    actions: row.actions as GrantRequest['actions'], where: row.where,
    ...(toolName !== null && { toolName }), ...(target !== null && { target }), ...(reason !== null && { reason }),
    ...(detail !== null && { detail }), ...(args !== null && { argumentsText: args }), ...(row.details !== undefined && { details: row.details }),
    ...(row.deleteReview && { deleteReview: row.deleteReview }), ...(row.remoteCreateReview && { remoteCreateReview: row.remoteCreateReview }),
    ...(row.browserEvaluateReview && { browserEvaluateReview: row.browserEvaluateReview }), ...(row.grantChangeReview && { grantChangeReview: row.grantChangeReview }),
    ...(row.importReview && { importReview: row.importReview }), ...(row.agentReview && { agentReview: row.agentReview }),
    ...(row.fileOfferReview && { fileOfferReview: row.fileOfferReview }),
    createdAt: requestedAt, expiresAt: row.expiresAt,
  };
}

/** Puts a vector's request in Needs you under a new id; returns its row and current digest. */
function waiting(source: MobileGrantRequest): { row: MobileGrantRequest; digest: string | undefined; outcome?: Promise<{ allowed: boolean }> } {
  _resetGrantRequestsForTesting({ keepListeners: true });
  const request = stored(source);
  let outcome: Promise<{ allowed: boolean }> | undefined;
  if (request.browserEvaluateReview) {
    outcome = requestBrowserEvaluateApproval(request.browserEvaluateReview, { projectPath: request.projectPath, agentName: request.agentName }, () => true, () => () => {});
  } else expect(recordGrantRequest(KEY, request).ok).toBe(true);
  const [row] = buildMobileGrantRequests(places);
  const canonical = canonicalOf(row);
  return { row, digest: canonical && sha256(canonical), outcome };
}

const answer = (surface: Surface, requestId: string, choice: MobileGrantAnswer, reviewedDigest?: string, features: readonly string[] = ALL) =>
  withSettingsSurface(surface, PHONE, () => runGrantCommand(
    { version: 1, commandId: 'c', epoch: 'e', type: 'grant.answer', requestId, answer: choice, ...(reviewedDigest !== undefined && { reviewedDigest }) },
    places, { viewer: PHONE, features, assertAuthorized: () => {} },
  ));
/** Another computer's row, as a paired phone is offered it here. */
function relayed(source: MobileGrantRequest) {
  const { origin: _origin, ...row } = source;
  mocks.rows = [row];
  const relay = createGrantRelay(() => [{ fingerprint: 'studio', alias: 'Studio', state: 'connected', snapshot: { grantRequests: [row] } }], answerFollowerApproval);
  setGrantRequestRelay(relay);
  const [offered] = relay.list();
  return { row, offered, digest: sha256(canonicalOf(offered)!) };
}

beforeEach(() => {
  vi.clearAllMocks();
  _resetGrantRequestsForTesting();
  _resetFileOfferRequestsForTesting();
  setGrantRequestRelay(null);
  mocks.rows = [];
});

describe('specs/grant-approval-digest-parity.feature executable contract', () => {
  it('keeps feature scenarios, fixture scenarios, review types and specs/INDEX.md in step', () => {
    const specsDir = path.join(REPO_ROOT, 'specs');
    const feature = fs.readFileSync(path.join(specsDir, 'grant-approval-digest-parity.feature'), 'utf8');
    const titles = [...feature.matchAll(/^\s*Scenario: (.+?)\s*$/gm)].map((m) => m[1]);
    expect(fixture.schemaVersion).toBe(1);
    expect(fixture.scenarios).toEqual(titles);
    expect(Object.keys(SCENARIOS)).toEqual(titles);
    expect([...new Set(vectors.map((v) => v.reviewType))].sort()).toEqual(
      ['agentReview', 'browserEvaluateReview', 'connection', 'deleteReview', 'grantChangeReview', 'importReview', 'remoteCreateReview'],
    );
    const features = fs.readdirSync(specsDir).filter((name) => name.endsWith('.feature')).sort();
    const linked = [...new Set([...fs.readFileSync(path.join(specsDir, 'INDEX.md'), 'utf8').matchAll(/\(([a-z0-9-]+\.feature)\)/g)].map((m) => m[1]))].sort();
    expect(linked).toEqual(features);
  });

  const SCENARIOS: Record<string, () => void | Promise<void>> = {
    'Every reviewed request has one digest on every device': () => {
      for (const { id, reviewType, request, canonical, sha256Hex } of vectors) {
        expect(canonicalOf(request), id).toBe(canonical);
        expect(sha256(canonical), id).toBe(sha256Hex);
        expect(canonicalOf(reversedKeys(request) as MobileGrantRequest), id).toBe(canonical);
        expect(canonical, id).not.toContain('\\/');
        // The host's stored request makes this exact row, and the same review.
        const { origin: _origin, ...row } = request;
        expect(toMobileGrantRequest(stored(request), places), id).toEqual(row);
        if (reviewType !== 'connection') expect(reviewApprovalView(stored(request))?.canonical, id).toBe(canonical);
      }
      // The connection vector also covers an argument order that differs only inside the JSON text.
      const connection = vector('connection-key-order');
      const reordered = JSON.stringify(reversedKeys(JSON.parse(connection.request.arguments!)));
      expect(connectionApprovalView({ ...connection.request, arguments: reordered })?.canonical).toBe(connection.canonical);

      const bare = vector('create-managed-agent-null-arguments');
      expect(bare.request.arguments).toBeNull();
      expect(Object.keys(JSON.parse(bare.canonical) as object)).toEqual(['agentReview', 'requestId']);
      expect(reviewApprovalView({ ...stored(bare.request), argumentsText: undefined, details: '' })?.canonical).toBe(bare.canonical);

      const marked = vector('delete-explicit-mode').request;
      expect(marked.deleteReview!.items[0].mode).toBe('delete');
      const unmarked = { ...marked, deleteReview: { items: marked.deleteReview!.items.map(({ mode: _mode, ...item }) => item) } };
      expect(canonicalOf(unmarked)).toBe(canonicalOf(marked));
      const patch = vector('delete-save-patch').request;
      const { mode: _mode, ...plainItem } = patch.deleteReview!.items[0];
      expect(canonicalOf({ ...patch, deleteReview: { items: [plainItem] } })).not.toBe(canonicalOf(patch));
    },

    'Allow counts only for the exact review I saw': async () => {
      for (const { id, request, reviewType } of vectors) {
        const allow = allowOf(request);
        const { row, digest, outcome } = waiting(request);
        // A phone may answer this computer's own connection request without a digest; a paired desktop may not.
        const surfaces: Surface[] = reviewType === 'connection' ? ['annex_desktop'] : ['mobile', 'annex_desktop'];
        for (const surface of surfaces) {
          await expect(answer(surface, row.requestId, allow), id).rejects.toMatchObject({ code: 'grant_request_changed', statusCode: 409 });
          await expect(answer(surface, row.requestId, allow, STALE), id).rejects.toMatchObject({ code: 'grant_request_changed', statusCode: 409 });
        }
        expect(peekGrantRequest(row.requestId), id).not.toBeNull();
        await expect(answer(surfaces[0], row.requestId, allow, digest), id).resolves.toMatchObject({ requestId: row.requestId, answer: allow });
        expect(listGrantRequests(), id).toEqual([]);
        await expect(answer(surfaces[0], row.requestId, allow, digest), id).rejects.toMatchObject({ code: 'grant_request_not_found' });
        if (outcome) expect(await outcome).toMatchObject({ allowed: true });
        else if (request.kind === 'call') expect([consumeCallApproval(KEY), consumeCallApproval(KEY)], id).toEqual([true, false]);
        else expect(mocks.setAgentGrant).toHaveBeenCalledOnce();

        const remote = relayed(request);
        for (const wrong of [undefined, STALE]) {
          await expect(answer('mobile', remote.offered.requestId, allow, wrong), id).rejects.toMatchObject({ code: 'grant_request_changed' });
          await expect(answerFollowerApproval('studio', remote.row.requestId, allow, wrong), id).rejects.toThrow('changed or cannot be reviewed');
        }
        expect(mocks.answerRemoteGrantRequest, id).not.toHaveBeenCalled();
        await answer('mobile', remote.offered.requestId, allow, remote.digest);
        // The host gets the digest of its own request id, not the relay's.
        expect(mocks.answerRemoteGrantRequest.mock.calls, id).toEqual([['studio', remote.row.requestId, allow, sha256(canonicalOf(remote.row)!)]]);
        mocks.answerRemoteGrantRequest.mockClear();
        setGrantRequestRelay(null);
      }

      // This computer's own screen is held to it for the two reviews that apply at once.
      const ui = (requestId: string, digest?: string) => withSettingsSurface('ui', undefined, () => answerGrantRequest(requestId, true, undefined, undefined, digest));
      for (const id of ['grant-change', 'browser-evaluate']) {
        const { row, digest } = waiting(vector(id).request);
        for (const wrong of [undefined, STALE]) expect(await ui(row.requestId, wrong), id).toMatchObject({ ok: false });
        expect(await ui(row.requestId, digest), id).toEqual({ ok: true });
      }
    },

    'Decline works without a digest or with an old one': async () => {
      for (const { id, request } of vectors) {
        for (const digest of [undefined, STALE]) {
          for (const surface of ['mobile', 'annex_desktop', 'ui'] as const) {
            const { row, outcome } = waiting(request);
            if (surface !== 'ui') await expect(answer(surface, row.requestId, 'decline', digest), id).resolves.toMatchObject({ answer: 'decline' });
            else expect(await withSettingsSurface('ui', undefined, () => answerGrantRequest(row.requestId, false, undefined, undefined, digest)), id).toEqual({ ok: true });
            expect(listGrantRequests(), id).toEqual([]);
            expect(consumeCallApproval(KEY), id).toBe(false);
            if (outcome) expect(await outcome).toMatchObject({ allowed: false });
          }
          const remote = relayed(request);
          await expect(answer('mobile', remote.offered.requestId, 'decline', digest), id).resolves.toMatchObject({ answer: 'decline' });
          await expect(answerFollowerApproval('studio', remote.row.requestId, 'decline', digest), id).resolves.toBeUndefined();
          expect(mocks.answerRemoteGrantRequest.mock.calls.map((call) => call.slice(0, 3)), id).toEqual(Array(2).fill(['studio', remote.row.requestId, 'decline']));
          mocks.answerRemoteGrantRequest.mockClear();
          setGrantRequestRelay(null);
        }
      }
      expect(mocks.setAgentGrant).not.toHaveBeenCalled();

      const { row, outcome } = waiting(vector('browser-evaluate').request);
      expect(withSettingsSurface('mcp', 'dispatcher', () => answerBrowserEvaluateApproval(row.requestId, false))).toMatchObject({ ok: false });
      expect(peekGrantRequest(row.requestId)).not.toBeNull();
      expect(withSettingsSurface('ui', undefined, () => answerBrowserEvaluateApproval(row.requestId, false))).toEqual({ ok: true });
      expect(await outcome).toMatchObject({ allowed: false });
      const change = waiting(vector('grant-change').request).row;
      expect(await withSettingsSurface('mcp', 'dispatcher', () => answerGrantRequest(change.requestId, false))).toMatchObject({ ok: false });
      expect(peekGrantRequest(change.requestId)).not.toBeNull();
    },

    'Older devices and requests without a digest keep their own rules': async () => {
      const snapshot = (row: MobileGrantRequest, features: readonly string[]) => grantSnapshotForPeer([row], { fingerprint: PHONE, networkEnabled: true, sessionOnly: false, hostLabel: 'Desk', surface: 'mobile', features }).grantRequests[0];
      const gated = [...vectors, ...plainRequests].filter((v) => v.requiredFeatures.length > 0);
      expect(gated.flatMap((v) => v.requiredFeatures).sort()).toEqual([...ALL].sort());
      for (const { id, requiredFeatures, request } of gated) {
        const { row, digest } = waiting(request);
        const without = ALL.filter((feature) => !requiredFeatures.includes(feature));
        const hidden = snapshot(row, without);
        expect(hidden, id).toMatchObject({ requestId: row.requestId, reviewUnavailable: true, answers: [] });
        expect(canonicalOf(hidden), id).toBeUndefined();
        for (const choice of [allowOf(row), 'decline'] as const) {
          await expect(answer('mobile', row.requestId, choice, digest, without), id).rejects.toMatchObject({ code: 'review_unavailable', statusCode: 409 });
        }
        expect(peekGrantRequest(row.requestId), id).not.toBeNull();
        expect(snapshot(row, requiredFeatures), id).toEqual(row);
        expect(row.answers, id).toEqual([allowOf(row), 'decline']);
      }
      for (const { id, requiredFeatures, request } of vectors.filter((v) => v.requiredFeatures.length === 0)) {
        expect(snapshot(waiting(request).row, requiredFeatures), id).toMatchObject({ answers: [allowOf(request), 'decline'] });
      }

      const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
      const now = Date.now();
      const { fileOfferReview } = plain('file-offer').request;
      const offer = (state: string) => ({
        direction: 'received', owner: 'o'.repeat(32),
        offer: {
          v: 1, kind: 'artifact', id: fileOfferReview!.offerId, createdAt: now, expiresAt: now + 60_000, from: { machine: 'desktop-a', actor: 'human', name: 'Desk' }, to: { machine: 'here' },
          manifest: { v: 1, kind: 'artifact', file: { name: 'report.pdf', size: 2048, sha256: 'c'.repeat(64) }, inspection: { detected: 'binary', archive: false, coverage: 'path-only' }, manifest_sha256: 'd'.repeat(64) }, state,
        },
      }) as unknown as StoredHandoffArtifact;
      const offerWaiting = async () => {
        _resetGrantRequestsForTesting();
        _resetFileOfferRequestsForTesting();
        const host = {
          saveUnattended: vi.fn(async () => ({ offer: offer('saved').offer, cleanupFailed: false, savedAs: 'report.pdf' })),
          decline: vi.fn(async () => ({ offer: offer('declined').offer, cleanupFailed: false })),
          onRecordsChanged: () => () => {}, pendingReceived: async () => [offer('offered')],
        };
        attachFileOfferRequests({ host: host as unknown as FileOfferHost, downloads: () => '/downloads', computerName: () => 'Desk', current: () => {}, refresh: () => {} });
        await settle();
        const [row] = buildMobileGrantRequests(places);
        expect(row.fileOfferReview).toBeDefined();
        expect(canonicalOf(row)).toBeUndefined();
        return { host, id: row.requestId };
      };
      const accepted = await offerWaiting();
      await expect(answer('mobile', accepted.id, 'allow_once', STALE)).rejects.toMatchObject({ statusCode: 409 });
      expect(await withSettingsSurface('mobile', PHONE, () => answerGrantRequest(accepted.id, true, undefined, () => {}, STALE))).toMatchObject({ ok: false });
      expect(accepted.host.saveUnattended).not.toHaveBeenCalled();
      await answer('mobile', accepted.id, 'allow_once');
      expect(accepted.host.saveUnattended).toHaveBeenCalledOnce();
      for (const digest of [undefined, STALE]) {
        const declined = await offerWaiting();
        await expect(answer('mobile', declined.id, 'decline', digest)).resolves.toMatchObject({ answer: 'decline' });
        expect(declined.host.decline).toHaveBeenCalledOnce();
        expect(declined.host.saveUnattended).not.toHaveBeenCalled();
        await settle();
      }

      for (const choice of ['allow_once', 'decline'] as const) {
        const { row, digest } = waiting(plain('connection-read').request);
        expect(digest).toBeUndefined();
        await expect(answer('mobile', row.requestId, 'allow_once', STALE)).rejects.toMatchObject({ code: 'grant_request_changed' });
        await expect(answer('mobile', row.requestId, choice)).resolves.toMatchObject({ answer: choice });
      }
    },
    // The rendered card is covered in GrantRequestReviewSummary.test.tsx.
    'Reviews lead with readable facts': () => {
      const payloadOf = (row: MobileGrantRequest) => extractRawRequestPayload({ detail: row.detail, argumentsText: row.arguments, details: row.details });
      for (const { id, request } of vectors.filter((v) => v.request.arguments !== null)) {
        const [json] = payloadOf(request).json;
        expect(json.raw, id).toBe(request.arguments);
        expect(parseStructuredJsonFields(json.raw)?.map((f) => f.key), id).toEqual(Object.keys(JSON.parse(request.arguments!) as object));
      }
      const unreadable = { ...vectors[0].request, arguments: '{', details: undefined };
      expect(payloadOf(unreadable)).toMatchObject({ texts: [{ text: '{', fromArguments: true }], json: [] });
      // A script is part of its review, never of the collapsed JSON.
      for (const { id, request } of vectors.filter((v) => v.reviewType === 'browserEvaluateReview')) {
        expect(JSON.stringify(payloadOf(request).json), id).not.toContain(JSON.stringify(request.browserEvaluateReview!.expression));
      }
    },

    'Raw JSON opens without changing the review': async () => {
      for (const { id, request, canonical } of vectors) {
        extractRawRequestPayload({ detail: request.detail, argumentsText: request.arguments, details: request.details });
        expect(canonicalOf(request), id).toBe(canonical);
      }
      const { row, digest } = waiting(vector('create-managed-agent').request);
      await expect(answer('mobile', row.requestId, 'allow_once', STALE)).rejects.toMatchObject({ code: 'grant_request_changed' });
      await expect(answer('mobile', row.requestId, 'allow_once', digest)).resolves.toMatchObject({ answer: 'allow_once' });
      const declined = waiting(vector('create-managed-agent').request);
      await expect(answer('mobile', declined.row.requestId, 'decline')).resolves.toMatchObject({ answer: 'decline' });
    },
  };

  it.each(fixture.scenarios)('%s', async (title) => { await SCENARIOS[title](); });
});
