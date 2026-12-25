import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OPERATION_RECEIPT_FIELD, OPERATION_REFUSAL_HEADER, type OperationReply } from '../../shared/operation-receipt';
import type { AnnexPeer } from '../../shared/types';
import { type AnnexAuthResult, refuse } from './annex-authorizer';
import {
  createGitOperationRoutes, type GitOperationRouteDeps, operationOwner, sendOperationRefusal,
} from './annex-git-operation-routes';
import * as reads from './annex-git-read';
import { readJsonBody } from './annex-peer-auth';
import { reverseIncomingMessage, ReverseResponse } from './annex-reverse-io';
import { type AnnexRouteContext, MAX_BODY_SIZE } from './annex-route';
import { appLog } from './log-service';
import { OperationReceipts, operationIntentHash } from './operation-receipts';
import { currentSettingsOrigin } from './settings-audit';

const git = vi.hoisted(() => ({
  listWorktrees: vi.fn(), probeRepoTopLevel: vi.fn(), resolveCommitSha: vi.fn(), showCommit: vi.fn(), getGithubRepo: vi.fn(),
  discardFile: vi.fn(), pushUpstream: vi.fn(), openPullRequest: vi.fn(), stageAll: vi.fn(),
  unstageAll: vi.fn(), commit: vi.fn(), push: vi.fn(), pull: vi.fn(), stash: vi.fn(), stashPop: vi.fn(),
}));
const host = vi.hoisted(() => ({
  list: vi.fn(), generation: vi.fn(), registrations: vi.fn(), registration: vi.fn(), change: vi.fn(), run: vi.fn(),
}));
vi.mock('./git-service', async () => {
  const { checkout, stage, unstage } = await import('./git-changes');
  return { ...git, checkout, stage, unstage };
});
// Exercise the actual branch/path validators, stopping at the command boundary.
vi.mock('./git-exec', () => ({
  gitOp: async (_op: string, action: () => Promise<{ value: unknown }>) => (await action()).value,
  runResultDetailed: host.run,
}));
vi.mock('./project-store', () => ({ onProjectsChanged: host.change }));
vi.mock('./agent-config', () => ({ listDurable: host.list, agentConfigGeneration: host.generation }));
vi.mock('./agent-registry', () => ({ agentRegistry: { getAllRegistrations: host.registrations, get: host.registration } }));
vi.mock('./mobile-dispatcher', () => ({ isDispatcherProjectId: (id: string) => id === '__dispatcher__' }));
vi.mock('./annex-sockets', () => ({}));
vi.mock('./annex-network-membership', () => ({}));
vi.mock('./annex-client-info', () => ({}));
vi.mock('./annex-tls', () => ({}));
vi.mock('./agent-runtime/chat-attachments', () => ({ STAGED_TTL_MS: 30000 }));
vi.mock('./mobile-control', () => ({ MobileControlError: Error }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

// Existing directories let the target resolver canonicalize paths on all platforms.
const project = { id: 'p 1', path: realpathSync.native(process.cwd()), name: 'repo' };
const worktree = path.join(project.path, 'test');
const selection = { agentId: 'agent', expectedWorktreePath: worktree };
const peer: AnnexPeer = {
  role: 'member', kind: 'desktop', fingerprint: 'remote', tlsCertificateFingerprint: 'cert', pairingId: 'first',
  alias: 'peer', color: 'blue', icon: 'circle', pairedAt: 'then', lastSeen: 'now', publicKey: 'key',
};
const principal = { fingerprint: 'remote', pin: 'cert', role: 'member', via: 'reverse' } as const;
const authorized = { ok: true, principal, fingerprint: principal.fingerprint, peer } as const;
const success = { ok: true, message: 'done' };
const match: [string, string] = ['', 'p%201'];
const route = '/api/v1/projects/p%201/git/';
const paired = vi.fn(() => true);
const sameRun = vi.fn(() => true);
const live = vi.fn(() => true);
const auth = vi.fn<() => AnnexAuthResult>();
const lookup = vi.fn<GitOperationRouteDeps['findProject']>();
const findPeer = vi.fn<GitOperationRouteDeps['findPeer']>();
const changes = new Set<() => void>();
let receipts: OperationReceipts;
let routes: ReturnType<typeof createGitOperationRoutes>;

function request(body: unknown = {}, url = route + 'stage-all') {
  const req = reverseIncomingMessage({ method: 'POST', path: url }, Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)), {
    remoteAddress: 'host', linkOpen: live, signal: new AbortController().signal, deadline: new AbortController().signal,
  });
  const res = new ReverseResponse();
  const work: Promise<unknown>[] = [];
  const ctx: AnnexRouteContext = {
    url, method: 'POST', req, res: res as unknown as AnnexRouteContext['res'], principal: { ...principal },
    requireMtls: vi.fn(() => false), reauthorize: auth, trackOperation: task => { work.push(task); },
  };
  const answer = (status: number, data: unknown) => {
    expect(res.statusCode, res.result().body.toString()).toBe(status);
    expect(JSON.parse(res.result().body.toString())).toEqual(data);
  };
  return { ctx, req, res, answer, work };
}

async function run(operation: string, body: unknown = {}) {
  const call = request(body, route + operation);
  await routes.handleGitOperationRoute(call.ctx, [...match, operation]);
  await Promise.all(call.work);
  if (call.res.statusCode === 413 && !call.res.writableEnded) await once(call.res, 'finish');
  return call;
}

function claim() {
  return { [OPERATION_RECEIPT_FIELD]: { version: 1, epoch: receipts.epoch, intentId: randomUUID() } };
}

beforeEach(() => {
  receipts = new OperationReceipts();
  auth.mockReturnValue(authorized);
  lookup.mockResolvedValue(project);
  findPeer.mockReturnValue(peer);
  host.generation.mockReturnValue(1);
  host.registrations.mockReturnValue(new Map());
  host.list.mockResolvedValue([]);
  host.run.mockResolvedValue({ value: success });
  host.change.mockImplementation(listener => {
    changes.add(listener);
    return () => changes.delete(listener);
  });
  for (const effect of Object.values(git)) effect.mockResolvedValue(success);
  git.listWorktrees.mockResolvedValue([{ path: worktree }]);
  git.probeRepoTopLevel.mockResolvedValue({ top: project.path });
  routes = createGitOperationRoutes({
    receipts, capturePairing: () => ({ key: 'pair', current: paired }), captureServerRun: () => sameRun,
    reauthorize: auth, requestLive: live, findProject: lookup, findPeer, surfaceOf: () => 'annex_desktop', readJsonBody,
  });
});

afterEach(() => {
  changes.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('private git reads', () => {
  it.each(['target', 'query', 'role'])('gates worktree listings by %s before reading git', async reason => {
    const call = request({}, route + 'list-worktrees' + (reason === 'query' ? '?agentId=a&cwd=other' : ''));
    if (reason === 'target') call.ctx.requireMtls = () => true;
    if (reason === 'role') findPeer.mockReturnValue({ ...peer, role: 'satellite' });
    await routes.handleGitListWorktreesRoute(call.ctx, match);
    expect(call.res.getHeader('cache-control')).toBe('no-store');
    if (reason === 'query') call.answer(400, { error: 'invalid_query' });
    if (reason === 'role') call.answer(403, { error: 'peer_role_not_allowed' });
    expect(lookup).not.toHaveBeenCalled();
    expect(host.list).not.toHaveBeenCalled();
  });

  it('audits a listing and reads the owning project even when the selector names an agent', async () => {
    const agents = [{ id: 'agent', worktreePath: worktree }];
    host.list.mockResolvedValue(agents);
    const list = vi.spyOn(reads, 'readWorktrees').mockImplementation(async () => ({
      status: 200, body: currentSettingsOrigin(),
    }));
    const call = request({}, route + 'list-worktrees?' + new URLSearchParams(selection));
    await routes.handleGitListWorktreesRoute(call.ctx, match);
    call.answer(200, { surface: 'annex_desktop', actorId: 'remote' });
    expect(list).toHaveBeenCalledWith(project.path, agents);
  });

  it('refuses option-like commit names before a git lookup', async () => {
    const call = request({}, route + 'show-commit?hash=--help');
    await routes.handleGitReadRoute(call.ctx, [...match, 'show-commit']);
    call.answer(400, { error: 'invalid_commit' });
    expect(git.resolveCommitSha).not.toHaveBeenCalled();
    expect(git.showCommit).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure'])('withholds a read %s after pairing replacement', async kind => {
    git.getGithubRepo.mockImplementation(async () => {
      paired.mockReturnValue(false);
      if (kind === 'failure') throw new Error('private failure');
      return 'private result';
    });
    const call = request();
    await routes.handleGitReadRoute(call.ctx, [...match, 'github-repo']);
    call.answer(403, { error: 'authorization_revoked' });
  });

  it('redacts native read errors from replies and logs', async () => {
    git.getGithubRepo.mockRejectedValue(new Error('failed at /home/private/repo'));
    const call = request();
    await routes.handleGitReadRoute(call.ctx, [...match, 'github-repo']);
    call.answer(500, { error: 'failed at <path>' });
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('private');
  });
});

describe('git write routing', () => {
  it('requires mTLS, a controlling peer and a real project before consuming the body', async () => {
    const call = request();
    call.ctx.requireMtls = () => true;
    await routes.handleGitOperationRoute(call.ctx, [...match, 'commit']);
    expect(findPeer).not.toHaveBeenCalled();
    findPeer.mockReturnValueOnce({ ...peer, role: 'satellite' });
    (await run('commit')).answer(403, { error: 'peer_role_not_allowed' });
    const dispatcher = request();
    await routes.handleGitOperationRoute(dispatcher.ctx, ['', '__dispatcher__', 'commit']);
    dispatcher.answer(409, { error: 'not_git_repo' });
    expect(lookup).not.toHaveBeenCalled();
    lookup.mockResolvedValue(undefined);
    (await run('commit')).answer(404, { error: 'project_not_found' });
    expect(lookup).toHaveBeenCalledWith('p 1');
    expect(git.commit).not.toHaveBeenCalled();
  });

  it('gives revocation priority over disclosing project existence', async () => {
    lookup.mockImplementation(async () => { auth.mockReturnValue(refuse(401, 'peer_not_paired')); return undefined; });
    (await run('commit')).answer(401, { error: 'peer_not_paired' });
  });

  it('uses the capped JSON reader and accepts the exact limit', async () => {
    (await run('commit', Buffer.from('{'))).answer(400, { error: 'invalid_json' });
    const bytes = Buffer.from('{"message":"commit"}'.padEnd(MAX_BODY_SIZE));
    (await run('commit', Buffer.concat([bytes, Buffer.from(' ')]))).answer(413, { error: 'too_large', maxBytes: MAX_BODY_SIZE });
    (await run('commit', bytes)).answer(200, success);
    expect(git.commit).toHaveBeenCalledExactlyOnceWith(project.path, 'commit');
    expect(changes.size).toBe(0);
  });

  it.each([
    ['checkout', { branch: '--help' }, "Invalid branch name: must not start with '-'"],
    ['checkout', { branch: 'a\0b' }, 'Invalid branch name: must not contain null bytes'],
    ['stage', { path: '..\\outside' }, 'Invalid file path: must not traverse above repository root'],
    ['unstage', { path: 'C:\\foreign' }, 'Invalid file path: must be relative'],
  ])('rejects unsafe %s arguments before executing git %#', async (name, body, error) => {
    (await run(name, body)).answer(500, { error });
    expect(host.run).not.toHaveBeenCalled();
  });

  it('keeps option-like filenames after the separator and checkout names out of path position', async () => {
    (await run('stage', { path: '--all' })).answer(200, success);
    (await run('unstage', { path: '--hard' })).answer(200, success);
    (await run('checkout', { branch: 'topic' })).answer(200, success);
    expect(host.run.mock.calls.map(([args]) => args)).toEqual([
      ['add', '--', '--all'], ['reset', 'HEAD', '--', '--hard'], ['checkout', 'topic', '--'],
    ]);
  });

  it.each([
    ['stage-all', git.stageAll], ['unstage-all', git.unstageAll], ['stash', git.stash], ['stash-pop', git.stashPop],
  ] as const)('dispatches %s in the registered directory only', async (name, effect) => {
    const call = await run(name, { cwd: 'other' });
    call.answer(200, success);
    expect(call.res.getHeader('cache-control')).toBe('no-store');
    expect(effect).toHaveBeenCalledExactlyOnceWith(project.path);
  });

  it('uses a strict boolean for untracked deletion and refuses unknown operations', async () => {
    for (const isUntracked of ['true', true]) await run('discard', { path: 'file', isUntracked });
    expect(git.discardFile.mock.calls).toEqual([[project.path, 'file', false], [project.path, 'file', true]]);
    (await run('reset')).answer(400, { error: 'unknown_operation' });
  });

  it.each([
    ['push', git.push], ['pull', git.pull], ['push-branch', git.pushUpstream], ['open-pull-request', git.openPullRequest],
  ] as const)('passes a live pre-effect fence to %s', async (name, effect) => {
    effect.mockImplementation(async (...args) => {
      paired.mockReturnValue(false);
      await args.at(-1)();
      return success;
    });
    (await run(name, { url: 'https://example.org/pr' })).answer(500, { error: 'git_authorization_changed' });
    expect(effect.mock.calls[0][0]).toBe(project.path);
    if (name === 'open-pull-request') expect(effect.mock.calls[0][1]).toBe('https://example.org/pr');
  });

  it('selects only the project’s registrations and gives saved agents priority', async () => {
    host.registrations.mockReturnValue(new Map([
      ['agent', { projectPath: 'foreign', cwd: worktree }], ['other', { projectPath: project.path, cwd: worktree }],
    ]));
    (await run('commit', selection)).answer(404, { error: 'agent_not_found' });
    host.list.mockResolvedValue([{ id: 'other', worktreePath: project.path }]);
    (await run('commit', { ...selection, agentId: 'other' })).answer(409, { error: 'git_target_changed' });
    host.list.mockResolvedValue([]);
    (await run('commit', { ...selection, agentId: 'other', message: 'ok' })).answer(200, success);
    expect(git.commit).toHaveBeenCalledExactlyOnceWith(worktree, 'ok');
  });

  it('rechecks pairing after successful target discovery before passing a read to git', async () => {
    host.list.mockImplementation(async () => {
      paired.mockReturnValue(false);
      return [{ id: 'agent', worktreePath: worktree }];
    });
    const call = request({}, route + 'github-repo?' + new URLSearchParams(selection));
    await routes.handleGitReadRoute(call.ctx, [...match, 'github-repo']);
    call.answer(403, { error: 'authorization_revoked' });
    expect(git.getGithubRepo).not.toHaveBeenCalled();
  });

  it('refuses conflicting selectors and sanitizes discovery errors unless authority has already ended', async () => {
    (await run('commit', { ...selection, worktreeId: 'id' })).answer(400, { error: 'git_target_conflict' });
    host.list.mockRejectedValueOnce(Object.assign(new Error('private'), { code: 'EACCES' }));
    (await run('commit', selection)).answer(403, { error: 'git_permission_denied' });
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('private');
    host.list.mockImplementation(async () => { paired.mockReturnValue(false); throw new Error('private'); });
    (await run('commit', selection)).answer(403, { error: 'authorization_revoked' });
    expect(git.commit).not.toHaveBeenCalled();
  });

  it.each(['project', 'final project', 'missing project', 'generation', 'registration', 'trust', 'server', 'notification', 'transport'])(
    'fences changes in %s during target revalidation', async change => {
      host.list.mockResolvedValue([{ id: 'agent', worktreePath: worktree }]);
      lookup.mockResolvedValueOnce(project).mockImplementationOnce(async () => {
        if (change === 'generation') host.generation.mockReturnValue(2);
        if (change === 'registration') host.registration.mockReturnValue({ nonce: 'new' });
        if (change === 'trust') findPeer.mockReturnValue({ ...peer, pairingId: 'new' });
        if (change === 'server') sameRun.mockReturnValue(false);
        if (change === 'notification') changes.forEach(listener => listener());
        if (change === 'transport') live.mockReturnValue(false);
        return change === 'project' ? { ...project, path: worktree } : project;
      });
      if (change === 'missing project') lookup.mockResolvedValueOnce(undefined);
      if (change === 'final project') lookup.mockResolvedValueOnce({ ...project, path: worktree });
      (await run('commit', selection)).answer(500, {
        error: change.includes('project') ? 'git_target_changed' : 'git_authorization_changed',
      });
      expect(git.commit).not.toHaveBeenCalled();
      expect(changes.size).toBe(0);
    },
  );

  it('reports a committed effect even when the receipt owner changes before publication', async () => {
    git.commit.mockImplementation(async () => {
      auth.mockReturnValue(refuse(403, 'unauthorized'));
      return success;
    });
    (await run('commit', claim())).answer(409, { error: 'authorization_revoked', committed: true });
    expect(git.commit).toHaveBeenCalledOnce();
  });
});

describe('receipt ownership and operation lifetime', () => {
  it('withholds capabilities and receipt data from a non-mTLS request', async () => {
    const caps = vi.spyOn(receipts, 'capabilities');
    const lookupReceipt = vi.spyOn(receipts, 'lookup');
    for (const handle of [routes.handleOperationCapabilitiesRoute, routes.handleOperationReceiptRoute]) {
      const call = request({}, '/receipt?epoch=e&intentId=i&intentHash=h');
      call.ctx.requireMtls = () => true;
      await handle(call.ctx);
      expect(call.res.getHeader('cache-control')).toBe('no-store');
      expect(call.res.headersSent).toBe(false);
    }
    expect(caps).not.toHaveBeenCalled();
    expect(lookupReceipt).not.toHaveBeenCalled();
  });

  it('publishes private capabilities, replays one effect and scopes lookup to its original owner and hash', async () => {
    const caps = request();
    await routes.handleOperationCapabilitiesRoute(caps.ctx);
    caps.answer(200, { version: 1, epoch: receipts.epoch });
    expect(caps.res.getHeader('cache-control')).toBe('no-store');
    const body = { ...claim(), message: 'first' };
    (await run('commit', body)).answer(200, success);
    (await run('commit', body)).answer(200, success);
    expect(git.commit).toHaveBeenCalledOnce();
    expect(changes.size).toBe(0);
    const changed = await run('commit', { ...body, message: 'second' });
    changed.answer(409, { error: 'operation_intent_conflict' });
    expect(changed.res.hasHeader(OPERATION_REFUSAL_HEADER)).toBe(true);
    const { epoch, intentId } = body[OPERATION_RECEIPT_FIELD];
    const intentHash = operationIntentHash(route + 'commit', body);
    const query = new URLSearchParams({ epoch, intentId, intentHash });
    const get = async () => {
      const call = request({}, '/receipt?' + query);
      await routes.handleOperationReceiptRoute(call.ctx);
      return call;
    };
    (await get()).answer(200, { version: 1, epoch, intentId, intentHash, state: 'completed', response: { status: 200, body: success } });
    auth.mockReturnValue({ ...authorized, peer: { ...peer, pairingId: 'other' } });
    (await get()).answer(404, { error: 'operation_receipt_unknown' });
    expect(git.commit).toHaveBeenCalledOnce();
  });

  it.each(['epoch', 'intentId', 'intentHash'])('refuses duplicated or missing %s before lookup', async key => {
    const spy = vi.spyOn(receipts, 'lookup');
    const query = new URLSearchParams({ epoch: 'e', intentId: 'i', intentHash: 'h' });
    query.append(key, 'other');
    for (const mode of ['duplicate', 'missing']) {
      if (mode === 'missing') query.delete(key);
      const call = request({}, '/receipt?' + query);
      await routes.handleOperationReceiptRoute(call.ctx);
      call.answer(400, { error: 'invalid_operation_receipt' });
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('binds a pre-dispatch proof to the body and route without query credentials', async () => {
    const body = { ...claim(), agentId: 'partial' };
    const call = request(body, route + 'commit?token=secret');
    await routes.handleGitOperationRoute(call.ctx, [...match, 'commit']);
    await Promise.all(call.work);
    call.answer(400, { error: 'git_target_required' });
    expect(JSON.parse(call.res.getHeader(OPERATION_REFUSAL_HEADER)!)).toEqual({
      ...body[OPERATION_RECEIPT_FIELD], notDispatched: true, intentHash: operationIntentHash(route + 'commit', body),
    });
    expect(git.commit).not.toHaveBeenCalled();
    expect(changes.size).toBe(0);
  });

  it.each(['valid', 'epoch', 'intentId', 'version', 'owner'])('bounds refusal proof fields and rechecks ownership (%s)', kind => {
    const call = request();
    const owner = operationOwner(call.ctx);
    const field = 'a'.repeat(64);
    const data = { version: 1, epoch: field, intentId: field };
    if (kind === 'epoch' || kind === 'intentId') data[kind] += 'x';
    if (kind === 'version') data.version++;
    if (kind === 'owner') auth.mockReturnValue({ ...authorized, peer: { ...peer, kind: 'phone' } });
    sendOperationRefusal(call.ctx, { [OPERATION_RECEIPT_FIELD]: data }, owner, 409, { error: 'refused' });
    call.answer(409, { error: 'refused' });
    expect(call.res.hasHeader(OPERATION_REFUSAL_HEADER)).toBe(kind === 'valid');
  });

  it.each(['abort', 'close', 'project', 'run', 'epoch', 'pairing', 'deadline', 'link'])(
    'withdraws pending work on %s and detaches listeners on settlement', async reason => {
      vi.useFakeTimers();
      const call = request();
      const operation = routes.replyToOperation(call.ctx, claim(), operationOwner(call.ctx), async current => {
        vi.setSystemTime(Date.now() + 299999);
        const before = current!();
        if (reason === 'abort') call.req.emit('aborted');
        if (reason === 'close') call.res.emit('close');
        if (reason === 'project') changes.forEach(listener => listener());
        if (reason === 'run') sameRun.mockReturnValue(false);
        if (reason === 'epoch') receipts.reset();
        if (reason === 'pairing') auth.mockReturnValue({ ...authorized, peer: { ...peer, pairingId: 'replacement' } });
        if (reason === 'deadline') vi.setSystemTime(Date.now() + 1);
        if (reason === 'link') live.mockReturnValue(false);
        return { status: 200, body: { before, after: current!() } };
      });
      await operation;
      await Promise.all(call.work);
      if (reason === 'pairing') call.answer(403, { error: 'authorization_revoked' });
      else call.answer(200, { before: true, after: false });
      expect(changes.size).toBe(0);
      expect(call.req.listenerCount('aborted')).toBe(0);
      expect(call.res.listenerCount('close')).toBe(0);
      expect(call.res.listenerCount('finish')).toBe(0);
    },
  );

  it.each(['direct', 'reverse'] as const)('hands off only after a finished 202 and preserves %s transport rules', async via => {
    vi.useFakeTimers();
    const call = request();
    call.ctx.principal.via = via;
    let finish!: (reply: OperationReply) => void;
    let current!: () => boolean;
    const pending = new Promise<OperationReply>(resolve => { finish = resolve; });
    const operation = routes.replyToOperation(call.ctx, claim(), operationOwner(call.ctx), async check => {
      current = check!;
      return pending;
    });
    await vi.advanceTimersByTimeAsync(250);
    await operation;
    expect(call.res.statusCode).toBe(202);
    expect(call.res.writableFinished).toBe(true);
    expect(current()).toBe(true);
    live.mockReturnValue(false);
    expect(current()).toBe(via === 'direct');
    finish({ status: 200, body: success });
    await Promise.all(call.work);
    live.mockReturnValue(true);
    expect(current()).toBe(false);
    expect(changes.size).toBe(0);
  });

  it('does not start or publish work when the owner is absent or the response already closed', async () => {
    const runEffect = vi.fn().mockResolvedValue({ status: 200, body: success });
    const call = request();
    auth.mockReturnValue(refuse(403, 'unauthorized'));
    await routes.replyToOperation(call.ctx, claim(), operationOwner(call.ctx), runEffect);
    call.answer(403, { error: 'authorization_revoked' });
    expect(runEffect).not.toHaveBeenCalled();
    auth.mockReturnValue(authorized);
    const closed = request();
    closed.res.destroy();
    await routes.replyToOperation(closed.ctx, claim(), operationOwner(closed.ctx), runEffect);
    expect(runEffect).not.toHaveBeenCalled();
    expect(closed.res.headersSent).toBe(false);
    expect(changes.size).toBe(0);
  });
});
