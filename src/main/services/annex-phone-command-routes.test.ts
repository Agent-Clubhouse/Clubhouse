import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APPROVAL_FEATURES_HEADER } from '../../shared/approval-features';
import type { AnnexRouteContext } from './annex-route';
import type { PhoneCommandDeps } from './annex-phone-commands';
import {
  handleManagedRemoteRoute, handleManagedStatusBatchRoute, handleMobileCommandReceiptRoute, handleMobileCommandRoute,
  handleMobileCreateOptionsRoute, handleProjectManagementRoute, handleUpdateRecoveryRoute,
} from './annex-phone-command-routes';

const auth = vi.hoisted(() => ({
  reauthorize: vi.fn(), stillAuthorized: vi.fn(), current: vi.fn(), waiting: vi.fn(), humanCurrent: vi.fn(),
  capture: vi.fn(), requireMtls: vi.fn(), connection: vi.fn(), captureRestartSender: vi.fn(),
}));
const mobileCommands = vi.hoisted(() => ({ epoch: 'epoch', execute: vi.fn(), lookup: vi.fn(), reject: vi.fn() }));
const sockets = vi.hoisted(() => ({
  mobileCommands, humanPairings: { capture: auth.capture }, authorizerDeps: {}, serverGeneration: 1, tlsServer: {},
  findPairedPeer: vi.fn(), controllerSurface: vi.fn(),
}));
const services = vi.hoisted(() => ({
  findMobileAgent: vi.fn(), findProjectById: vi.fn(), buildCreateOptions: vi.fn(), manageRemoteProject: vi.fn(),
  statusFor: vi.fn(), isAgentWorking: vi.fn(), readRestartStatus: vi.fn(), statusBatchHeads: vi.fn(),
  thisMachine: vi.fn(), getAppUpdateStatus: vi.fn(), buildMobileGrantRequests: vi.fn(), namesExecutionPolicy: vi.fn(),
  isAgentRunning: vi.fn(), mobileStarts: { isStarting: vi.fn() }, run: vi.fn(), appLog: vi.fn(),
}));
const http = vi.hoisted(() => ({ sendJson: vi.fn(), sendConditionalJson: vi.fn(), sendJsonAndDrain: vi.fn() }));

vi.mock('./annex-http', () => http);
vi.mock('./annex-sockets', () => sockets);
vi.mock('./annex-authorizer', () => ({ ...auth, isRefusal: (result: { ok: boolean }) => !result.ok }));
vi.mock('./annex-peer-auth', () => ({
  callerOf: () => ({ whileWaiting: () => auth.current }), readCallerOf: () => auth,
  readJsonBody: (ctx: AnnexRouteContext, run: (body: object) => Promise<void>) => ctx.trackOperation!(run({ name: 'new' })),
}));
vi.mock('./annex-phone-commands', () => ({
  createPhoneCommands: (deps: PhoneCommandDeps) => Object.assign(services.run, { deps }),
}));
vi.mock('./annex-phone-settings-routes', () => ({ createPhoneSettingsRoutes: () => ({}) }));
vi.mock('./annex-group-project-routes', () => auth);
vi.mock('./annex-agent-lookup', () => services);
vi.mock('./annex-agent-start-stop', () => ({ stopAgentForAnnex: vi.fn() }));
vi.mock('./annex-agent-status', () => services);
vi.mock('./annex-quick-agents', () => ({ localQuickTargetCheck: vi.fn(), trackedQuickAgents: new Map() }));
vi.mock('./annex-route-sets', () => ({ ...services, mobileAttachments: {} }));
vi.mock('./annex-snapshot', () => ({ broadcastAgentChange: vi.fn(), broadcastSnapshotRefresh: vi.fn() }));
vi.mock('./annex-snapshot-fields', () => ({ ...services, projectStateEntry: vi.fn(), finishedQuickAgentList: vi.fn() }));
vi.mock('./app-update-request', () => services);
vi.mock('./mobile-agents', () => services);
vi.mock('./mobile-grant-requests', () => services);
vi.mock('./mobile-execution-policy', () => services);
vi.mock('./managed-agents', () => services);
vi.mock('./managed-agents/restart-status', () => services);
vi.mock('./remote-project-management', () => services);
vi.mock('./log-service', () => services);
vi.mock('./agent-runtime/chat-attachments', () => ({ STAGED_TTL_MS: 1 }));
vi.mock('./deliver-to-agent', () => ({}));
vi.mock('./settings-audit', () => ({}));
vi.mock('./voice/voice-busy', () => ({}));

const peer = { ok: true, principal: { pin: 'pin', role: 'controller' }, peer: { pairingId: 'p', pairedAt: 42 } };
const pairing = JSON.stringify(['pin', 'p', 'controller']);
const agent = { project: { id: 'project', path: '/work' }, config: {} };
const denied = { error: 'authorization_revoked' };
const terminal = { statusCode: 200, body: { status: 'completed', commandId: 'id', result: 'private' } };
const spawn = { type: 'agent.spawn', contractVersion: 2 };
const ordinary = { type: 'agent.stop', agentId: 'a' };
const match = (...parts: string[]) => ['', ...parts] as RegExpMatchArray;

// Use the real capped reader. Changing authority after calling a handler but before
// awaiting it simulates a rotation while a body is still arriving.
function request(body: unknown = {}, url = '/api/v1/agents/a%20b/managed') {
  const data = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const req = Object.assign(Readable.from([data]), { url, headers: { [APPROVAL_FEATURES_HEADER]: 'unknown, file-offer-review' } });
  const res = { setHeader: vi.fn(), end: vi.fn(), statusCode: 0 };
  const pending: Promise<unknown>[] = [];
  const ctx = {
    url, method: 'POST', req, res, requireMtls: auth.requireMtls, reauthorize: auth.connection,
    mobilePrincipal: 'PHONE', principal: peer.principal, trackOperation: (p: Promise<unknown>) => pending.push(p),
  } as unknown as AnnexRouteContext;
  return { ctx, res, pending };
}

beforeEach(() => {
  auth.reauthorize.mockReturnValue(peer);
  auth.connection.mockReturnValue(peer);
  auth.stillAuthorized.mockReturnValue(true);
  auth.humanCurrent.mockReturnValue(true);
  auth.capture.mockReturnValue({ key: 'human', current: auth.humanCurrent });
  auth.captureRestartSender.mockReturnValue('sender');
  mobileCommands.reject.mockImplementation((code, statusCode, commandId) => ({
    statusCode, body: { status: 'rejected', commandId, error: { code } },
  }));
  mobileCommands.execute.mockResolvedValue(terminal);
  mobileCommands.lookup.mockReturnValue(terminal);
  services.findMobileAgent.mockResolvedValue(agent);
  services.findProjectById.mockResolvedValue(agent.project);
  services.thisMachine.mockReturnValue({ machine: { fingerprint: 'host' } });
  services.buildMobileGrantRequests.mockReturnValue([]);
});

afterEach(() => {
  mobileCommands.epoch = 'epoch';
  sockets.serverGeneration = 1;
  sockets.tlsServer = {};
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('command admission and receipts', () => {
  it('refuses an unpinned caller without reading or caching its command', async () => {
    const { ctx, res } = request(ordinary);
    ctx.mobilePrincipal = undefined;
    await handleMobileCommandRoute(ctx);
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(ctx.req.readableFlowing).toBeNull();
    expect(http.sendJson).toHaveBeenCalledWith(res, 403, expect.objectContaining({ error: { code: 'client_certificate_required' } }));
    expect(mobileCommands.execute).not.toHaveBeenCalled();
  });

  it('scopes commands, approvals and settings handles to the controller and its pairing', async () => {
    sockets.findPairedPeer.mockReturnValue(peer.peer);
    sockets.controllerSurface.mockReturnValue('desktop');
    mobileCommands.execute.mockImplementation(async (_, input, run) => { await run(input); return terminal; });
    const { ctx, res } = request(spawn);
    await handleMobileCommandRoute(ctx);
    expect(mobileCommands.execute).toHaveBeenCalledWith('PHONE', spawn, expect.any(Function), 'desktop', pairing, 'human');
    expect(services.run).toHaveBeenCalledWith(spawn, expect.any(Function), 'PHONE', ['file-offer-review'], 'sender');
    expect(http.sendJson).toHaveBeenCalledWith(res, 200, terminal.body);
    expect(services.appLog).not.toHaveBeenCalled();
    const { deps } = services.run as typeof services.run & { deps: PhoneCommandDeps };
    expect(deps.executionPolicyOwner('PHONE', 'e')).toBe('["phone","e","human"]');
    services.isAgentRunning.mockReturnValue(true);
    expect(deps.mobileLiveState('a')).toBe('running');
    services.mobileStarts.isStarting.mockReturnValue(true);
    expect(deps.mobileLiveState('a')).toBe('starting');
  });

  it.each(['role', 'pin', 'pairing', 'connection', 'refusal'])('withholds the principal after a change in %s during upload', async change => {
    const operation = handleMobileCommandRoute(request(ordinary).ctx);
    if (change === 'connection') auth.connection.mockReturnValue({ ok: false });
    else if (change === 'refusal') auth.reauthorize.mockReturnValue({ ok: false });
    else if (change === 'pairing') auth.reauthorize.mockReturnValue({ ...peer, peer: { pairingId: 'new' } });
    else auth.reauthorize.mockReturnValue({ ...peer, principal: { ...peer.principal, [change]: 'new' } });
    await operation;
    expect(mobileCommands.execute).toHaveBeenCalledWith(undefined, ordinary, expect.any(Function), 'mobile', pairing, undefined);
  });

  it.each([spawn, { type: 'agent.update', sandbox: 'workspace-write' }, { type: 'handoff.respond' }, { type: 'group.create' }])(
    'binds $type to the original human lifetime through execution and reply', async input => {
      services.namesExecutionPolicy.mockReturnValue(true);
      const { ctx, res } = request(input);
      const operation = handleMobileCommandRoute(ctx);
      auth.capture.mockReturnValue({ key: 'replacement', current: () => true });
      auth.humanCurrent.mockReturnValue(false);
      await operation;
      expect(mobileCommands.execute.mock.calls[0][5]).toBe('human');
      await mobileCommands.execute.mock.calls[0][2](input);
      expect(services.run.mock.calls[0][1]).toThrow('authorization_revoked');
      expect(http.sendJson).toHaveBeenCalledExactlyOnceWith(res, 403, { error: 'authorization_changed' });
    });

  it.each(['epoch', 'pairing', 'generation', 'server', 'principal', 'connection'])('rechecks handoff %s before committing', async change => {
    const input = { type: 'handoff.offer' };
    await handleMobileCommandRoute(request(input).ctx);
    await mobileCommands.execute.mock.calls[0][2](input);
    const authorize = services.run.mock.calls[0][1];
    expect(authorize).not.toThrow();
    if (change === 'epoch') mobileCommands.epoch = 'new';
    if (change === 'pairing') auth.reauthorize.mockReturnValue({ ok: false });
    if (change === 'generation') sockets.serverGeneration++;
    if (change === 'server') sockets.tlsServer = {};
    if (change === 'principal') auth.stillAuthorized.mockReturnValue(false);
    if (change === 'connection') auth.connection.mockReturnValue({ ok: false });
    expect(authorize).toThrow('authorization_revoked');
  });

  it.each([ordinary, { type: 'agent.spawn', contractVersion: 1 }, { type: 'agent.update', name: 'name' }])(
    'keeps an ordinary $type bound to the pairing if the transport drops', async input => {
      await handleMobileCommandRoute(request(input).ctx);
      expect(mobileCommands.execute.mock.calls[0][5]).toBeUndefined();
      await mobileCommands.execute.mock.calls[0][2](input);
      auth.connection.mockReturnValue({ ok: false });
      auth.humanCurrent.mockReturnValue(false);
      expect(services.run.mock.calls[0][1]).not.toThrow();
    });

  it.each(['epoch', 'pairing', 'revoked'])('suppresses stale receipt details on %s change', async change => {
    mobileCommands.execute.mockImplementation(async () => {
      if (change === 'epoch') mobileCommands.epoch = 'different';
      else auth.reauthorize.mockReturnValue({ ok: false });
      return change !== 'revoked' ? terminal : { body: {
        status: 'rejected', commandId: 'id', error: { code: 'authorization_revoked', detail: 'private' },
      } };
    });
    const { ctx, res } = request(ordinary);
    await handleMobileCommandRoute(ctx);
    expect(http.sendJson).toHaveBeenCalledExactlyOnceWith(res, 403, change === 'revoked'
      ? { status: 'rejected', commandId: 'id', error: { code: 'authorization_revoked' } }
      : { error: 'authorization_changed' });
  });

  it.each([true, false])('translates pending outcomes only for legacy clients (versioned=%s)', async versioned => {
    const { ctx, res } = request(ordinary, versioned ? '/?receiptVersion=1' : '/');
    const body = { status: 'pending', commandId: 'id' };
    mobileCommands.execute.mockResolvedValue({ statusCode: 202, body });
    await handleMobileCommandRoute(ctx);
    expect(http.sendJson).toHaveBeenCalledWith(res, versioned ? 202 : 504,
      versioned ? body : { error: 'command_outcome_unknown', commandId: 'id', epoch: 'epoch' });
  });

  it.each(['agent.stop', 'private-type'])('logs only the known type and refusal metadata for %s', async type => {
    mobileCommands.execute.mockResolvedValue(mobileCommands.reject('invalid_command', 400));
    await handleMobileCommandRoute(request({ type, text: 'private body' }).ctx);
    expect(services.appLog).toHaveBeenCalledOnce();
    expect(services.appLog.mock.calls[0][3]).toEqual({ meta: {
      code: 'invalid_command', status: 400, type: type === 'agent.stop' ? type : 'unknown',
    } });
    expect(JSON.stringify(services.appLog.mock.calls)).not.toContain('private');
  });

  it('keeps invalid JSON and oversized bodies out of execution and drains only the latter', async () => {
    const bad = request('{private');
    await handleMobileCommandRoute(bad.ctx);
    expect(http.sendJson).toHaveBeenCalledWith(bad.res, 400, expect.objectContaining({ error: { code: 'invalid_command' } }));
    const big = request('x'.repeat(1048577));
    await handleMobileCommandRoute(big.ctx);
    expect(http.sendJsonAndDrain).toHaveBeenCalledExactlyOnceWith(big.ctx.req, big.res, 413, { status: 'rejected', error: { code: 'too_large' } });
    expect(mobileCommands.execute).not.toHaveBeenCalled();
    expect(JSON.stringify(services.appLog.mock.calls)).not.toContain('private');
    await handleMobileCommandRoute(request(JSON.stringify(ordinary).padEnd(1048576)).ctx);
    expect(mobileCommands.execute).toHaveBeenCalledOnce();
  });

  it.each(['', 'epoch=e', 'commandId=c', 'epoch=e&epoch=e&commandId=c', 'epoch=e&commandId=c&commandId=c'])(
    'rejects ambiguous or incomplete receipt query %s', async query => {
      const { ctx, res } = request({}, '/?' + query);
      await handleMobileCommandReceiptRoute(ctx);
      expect(http.sendJson).toHaveBeenCalledWith(res, 400, { error: 'invalid_receipt' });
      expect(mobileCommands.lookup).not.toHaveBeenCalled();
    });

  it('sends a current private receipt with its original status and no storage', async () => {
    const { ctx, res } = request({}, '/?epoch=e&commandId=cmd%20id');
    const body = { status: 'pending', commandId: 'cmd id' };
    mobileCommands.lookup.mockReturnValue({ statusCode: 202, body });
    await handleMobileCommandReceiptRoute(ctx);
    expect(mobileCommands.lookup).toHaveBeenCalledWith('PHONE', 'e', 'cmd id', pairing, 'human');
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(res.statusCode).toBe(202);
    expect(res.end).toHaveBeenCalledExactlyOnceWith(JSON.stringify(body));
    expect(auth.current).toHaveBeenCalledBefore(res.end);
  });

  it('looks up with pairedAt for older peers and fences the private write through serialization', async () => {
    auth.reauthorize.mockReturnValue({ ...peer, peer: { pairedAt: 42 } });
    const { ctx, res } = request({}, '/?commandId=c&epoch=e');
    mobileCommands.lookup.mockReturnValue({ statusCode: 200, body: { toJSON() {
      auth.current.mockImplementation(() => { throw Error('retired'); });
      return 'private';
    } } });
    await handleMobileCommandReceiptRoute(ctx);
    expect(mobileCommands.lookup).toHaveBeenCalledWith('PHONE', 'e', 'c', '["pin",42,"controller"]', 'human');
    expect(ctx.assertRecoveryCurrent).toBe(auth.current);
    expect(res.statusCode).toBe(403);
    expect(res.end).toHaveBeenCalledExactlyOnceWith(JSON.stringify(denied));
  });

  it('does not use a refused pairing for lookup or disclose an already revoked receipt', async () => {
    auth.reauthorize.mockReturnValue({ ok: false });
    auth.current.mockImplementation(() => { throw Error('retired'); });
    const { ctx, res } = request({}, '/?commandId=c&epoch=e');
    await handleMobileCommandReceiptRoute(ctx);
    expect(mobileCommands.lookup).toHaveBeenCalledWith(undefined, 'e', 'c', undefined, 'human');
    expect(http.sendJson).toHaveBeenCalledWith(res, 403, denied);
    expect(res.end).not.toHaveBeenCalled();
  });
});

describe('private managed reads', () => {
  it.each([
    handleManagedRemoteRoute, handleManagedStatusBatchRoute, handleUpdateRecoveryRoute, handleMobileCommandReceiptRoute,
  ])('stops at the mTLS gate for %s', async handle => {
    auth.requireMtls.mockReturnValue(true);
    const { ctx, res } = request();
    await handle(ctx);
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(auth.reauthorize).not.toHaveBeenCalled();
    expect(http.sendJson).not.toHaveBeenCalled();
  });

  it.each(['status', 'working', 'restart-status'])('routes %s to the decoded agent and checks the pairing again', async operation => {
    const { ctx, res } = request({ operation });
    const read = operation === 'status' ? services.statusFor : operation === 'working' ? services.isAgentWorking : services.readRestartStatus;
    read.mockResolvedValue('value');
    await handleManagedRemoteRoute(ctx);
    expect(services.findMobileAgent).toHaveBeenCalledWith('a b');
    expect(read.mock.calls).toEqual([operation === 'working' ? ['a b'] : ['/work', 'a b']]);
    expect(http.sendJson).toHaveBeenCalledWith(res, 200, { ok: true, value: 'value' });
  });

  it.each([{ operation: 'restart' }, { operation: 'status', extra: 0 }, [], null, '{"operation":"status"}'.padEnd(4097)])(
    'rejects malformed, mutating or oversized inspection %# before lookup', async input => {
      await handleManagedRemoteRoute(request(input).ctx);
      expect(services.findMobileAgent).not.toHaveBeenCalled();
      expect(http.sendJson.mock.calls[0][2]).toMatchObject({ ok: false, code: 'failed' });
    });

  it('redacts restart inspection errors and never queries disposed agents', async () => {
    services.readRestartStatus.mockRejectedValue(Error('private'));
    await handleManagedRemoteRoute(request({ operation: 'restart-status' }).ctx);
    expect(http.sendJson.mock.calls[0][2]).toEqual({
      ok: false, code: 'failed', message: 'Restart status is unavailable. No lifecycle action was taken.',
    });
    services.findMobileAgent.mockResolvedValue({ ...agent, config: { disposedAt: 1 } });
    await handleManagedRemoteRoute(request({ operation: 'status' }).ctx);
    expect(services.statusFor).not.toHaveBeenCalled();
    expect(http.sendJson.mock.calls[1][2]).toMatchObject({ ok: false });
  });

  it.each(['batch', 'single'])('checks %s authority before lookup and after the last async read', async mode => {
    const run = () => mode === 'batch'
      ? handleManagedStatusBatchRoute(request({ agentIds: ['a'] }).ctx)
      : handleManagedRemoteRoute(request({ operation: 'status' }).ctx);
    auth.connection.mockReturnValueOnce({ ok: false });
    await run();
    expect(services.findMobileAgent).not.toHaveBeenCalled();
    services.statusFor.mockImplementation(async () => {
      auth.reauthorize.mockReturnValue({ ...peer, peer: { pairingId: 'other' } });
      return 'private';
    });
    await run();
    expect(services.statusFor).toHaveBeenCalledOnce();
    for (const [, status, body] of http.sendJson.mock.calls) {
      expect(status).toBe(200);
      expect(body).toEqual({ ok: false, code: 'failed', message: 'Authorization changed.' });
    }
    expect(http.sendJson).toHaveBeenCalledTimes(2);
  });

  it.each([
    '{', null, { agentIds: [], extra: true }, { agentIds: 'id' }, { agentIds: ['id', { length: 1 }] },
    { agentIds: [''] }, { agentIds: ['a'.repeat(257)] }, { agentIds: Array(2001).fill('a') },
  ])('refuses invalid batch %# as a whole', async input => {
    const { ctx, res } = request(input);
    await handleManagedStatusBatchRoute(ctx);
    expect(http.sendJson).toHaveBeenCalledWith(res, 400, expect.objectContaining({ ok: false, code: 'failed' }));
    expect(services.statusBatchHeads).not.toHaveBeenCalled();
  });

  it('accepts 2000 maximum-length ids at the byte limit and drains one byte over', async () => {
    const body = JSON.stringify({ agentIds: Array(2000).fill('a'.repeat(256)) }).padEnd(524288);
    services.statusFor.mockResolvedValue('idle');
    await handleManagedStatusBatchRoute(request(body).ctx);
    expect(http.sendJson).toHaveBeenCalledExactlyOnceWith(expect.anything(), 200, expect.objectContaining({ ok: true }));
    expect(http.sendJson.mock.calls[0][2].results).toHaveLength(2000);
    const { ctx, res } = request(body + ' ');
    await handleManagedStatusBatchRoute(ctx);
    expect(http.sendJsonAndDrain).toHaveBeenCalledWith(ctx.req, res, 413, { error: 'too_large', maxBytes: 524288 });
  });

  it('preserves order and individual failures using a single batch of repository heads', async () => {
    const heads = new Map();
    services.statusBatchHeads.mockReturnValue(heads);
    services.findMobileAgent.mockResolvedValueOnce(agent).mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...agent, config: { disposedAt: 1 } }).mockRejectedValueOnce('failure');
    services.statusFor.mockResolvedValueOnce('idle').mockRejectedValueOnce(Error('busy'));
    const { ctx, res } = request({ agentIds: ['a', 'missing', 'disposed', 'broken', 'b'] });
    await handleManagedStatusBatchRoute(ctx);
    expect(services.statusBatchHeads).toHaveBeenCalledOnce();
    expect(services.statusFor.mock.calls).toEqual([['/work', 'a', heads], ['/work', 'b', heads]]);
    const missing = { ok: false, code: 'failed', message: 'Agent no longer exists.' };
    expect(http.sendJson).toHaveBeenCalledWith(res, 200, { ok: true, results: [
      { ok: true, value: 'idle' }, missing, missing,
      { ok: false, code: 'failed', message: 'Managed operation failed.' },
      { ok: false, code: 'failed', message: 'busy' },
    ] });
  });
});

describe('recovery and project routes', () => {
  it.each(['connection', 'principal', 'identity'])('refuses recovery without %s before reading approval rows', async missing => {
    const { ctx, res } = request();
    if (missing === 'connection') auth.connection.mockReturnValue({ ok: false });
    if (missing === 'principal') ctx.mobilePrincipal = undefined;
    if (missing === 'identity') services.thisMachine.mockReturnValue({});
    await handleUpdateRecoveryRoute(ctx);
    if (missing === 'identity') expect(http.sendJson).toHaveBeenCalledWith(res, 503, { error: 'identity_unavailable' });
    else expect(http.sendJson).toHaveBeenCalledWith(res, 403, denied);
    expect(services.buildMobileGrantRequests).not.toHaveBeenCalled();
  });

  it('exposes only the local app update approval with bounded working agents', async () => {
    const update = { version: 'v', workingAgents: Array(51).fill({ name: 'worker', agentId: 'a', secret: 1 }) };
    const row = { projectId: '__app__', requestId: 'local', update, answers: ['decline'], expiresAt: 'later' };
    services.buildMobileGrantRequests.mockReturnValue([
      { ...row, requestId: 'other', projectId: 'project' }, { ...row, requestId: 'remote', origin: 'peer' }, row,
    ]);
    services.getAppUpdateStatus.mockReturnValue({ state: 'ready' });
    await handleUpdateRecoveryRoute(request().ctx);
    expect(http.sendJson.mock.calls[0][2]).toMatchObject({
      epoch: 'epoch', machine: { fingerprint: 'host' }, update: { state: 'ready' },
      approval: { requestId: 'local', version: 'v', workingAgentCount: 51, answers: ['decline'], expiresAt: 'later' },
    });
    expect(http.sendJson.mock.calls[0][2].approval.workingAgents).toEqual(Array(50).fill({ name: 'worker', agentId: 'a' }));
  });

  it.each([
    ['GET', 'imports', '', 'imports', 'completed', 200],
    ['POST', 'imports', 'cancel', 'cancel-import', 'queued', 202],
    ['POST', 'add', '', 'add', 'needs_approval', 202],
    ['GET', 'a%20b', 'defaults', 'defaults', 'completed', 200],
    ['POST', 'a%20b', 'defaults', 'save-defaults', 'refused', 409],
    ['POST', 'a%20b', 'close-preview', 'preview', 'completed', 200],
    ['POST', 'a%20b', 'close', 'close', 'completed', 200],
    ['POST', 'a%20b', 'reset-preview', 'reset-preview', 'completed', 200],
    ['POST', 'a%20b', 'reset', 'reset', 'completed', 200],
    ['POST', 'a%20b', '', 'update', 'completed', 200],
    ['GET', 'a%20b', '', 'settings', 'completed', 200],
  ] as const)('routes %s %s/%s as %s', async (method, segment, action, operation, status, code) => {
    const { ctx, res, pending } = request();
    ctx.method = method;
    services.manageRemoteProject.mockResolvedValue({ status });
    await handleProjectManagementRoute(ctx, match(segment, action));
    await Promise.all(pending);
    expect(services.manageRemoteProject).toHaveBeenCalledWith(ctx.principal, operation, segment === 'a%20b' ? 'a b' : undefined,
      method === 'GET' ? {} : { name: 'new' }, expect.any(Function));
    if (operation === 'imports') expect(http.sendConditionalJson).toHaveBeenCalledWith(ctx, auth.waiting, { status });
    else expect(http.sendJson).toHaveBeenCalledWith(res, code, { status });
  });

  it('refuses to reveal a completed project operation after revocation and bounds uncertain outcomes', async () => {
    const { ctx, res } = request();
    ctx.method = 'GET';
    auth.connection.mockReturnValue({ ok: false });
    services.manageRemoteProject.mockResolvedValueOnce({ status: 'completed', private: true }).mockRejectedValueOnce(Error('sensitive'));
    await handleProjectManagementRoute(ctx, match('p'));
    expect(http.sendJson).toHaveBeenCalledWith(res, 403, expect.objectContaining({ reason: 'authorization_revoked' }));
    expect(services.manageRemoteProject.mock.calls[0][4]()).toBe(false);
    await handleProjectManagementRoute(ctx, match('p'));
    expect(http.sendJson).toHaveBeenCalledWith(res, 500, expect.objectContaining({ status: 'indeterminate' }));
    expect(JSON.stringify([services.appLog.mock.calls, http.sendJson.mock.calls])).not.toMatch(/sensitive|private/);
  });

  it('checks create options eligibility after the catalog read and bounds failures', async () => {
    const { ctx, res } = request();
    const read = () => handleMobileCreateOptionsRoute(ctx, match('a%20b'));
    services.findProjectById.mockResolvedValueOnce(null);
    await read();
    expect(services.findProjectById).toHaveBeenCalledWith('a b');
    expect(http.sendJson).toHaveBeenCalledWith(res, 404, { error: 'project_not_found' });
    services.buildCreateOptions.mockResolvedValue({ models: ['m'] });
    auth.waiting.mockReturnValueOnce(true).mockReturnValue(false);
    await read();
    expect(http.sendJson).toHaveBeenCalledWith(res, 200, {
      version: 1, epoch: 'epoch', models: ['m'], quickSpawn: { contractVersion: 2 },
    }, ctx.req);
    await read();
    expect(http.sendJson).toHaveBeenCalledWith(res, 403, denied);
    services.buildCreateOptions.mockRejectedValue(Error('private'));
    await read();
    expect(http.sendJson).toHaveBeenCalledWith(res, 500, { error: 'create_options_failed' });
  });
});
