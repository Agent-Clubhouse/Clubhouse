import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_INSTRUCTIONS } from '../../shared/remote-agent-instructions';
import { MANAGED_SKILL_CONTROL_BYTES } from '../../shared/remote-managed-payloads';
import type { AnnexRouteContext } from './annex-route';
import { createHostOperationRoutes, type HostOperationRouteDeps } from './annex-host-operation-routes';
import { HostOperationError } from './annex-host-operations';
import { MobileUploadError } from './mobile-attachments';
import { currentSettingsOrigin } from './settings-audit';

const host = vi.hoisted(() => {
  const adapter = () => ({ read: vi.fn(), operations: { admit: vi.fn(), submit: vi.fn(), status: vi.fn() } });
  const payload = () => ({ ...adapter(), chunk: vi.fn(), append: vi.fn(), assertStageCurrent: vi.fn() });
  return {
    instructions: adapter(), templates: adapter(), provider: { ...adapter(), inventory: vi.fn() },
    skill: payload(), mcp: payload(), group: adapter(), apply: adapter(), scope: adapter(),
    checkpoint: adapter(), folder: adapter(), icon: adapter(), catalog: adapter(), other: adapter(),
    readCappedBody: vi.fn(), findPeer: vi.fn(), surfaceOf: vi.fn(), outlive: vi.fn(), refreshSnapshot: vi.fn(),
    iconFactory: vi.fn(), boardFactory: vi.fn(), broadcast: vi.fn(), waiting: vi.fn(),
  };
});
vi.mock('./annex-agent-instructions-host', () => ({ createAnnexAgentInstructions: () => host.instructions }));
vi.mock('./annex-agent-helper-template-host', () => ({ annexAgentHelperTemplates: host.other }));
vi.mock('./annex-agent-icon-host', () => ({ createAnnexAgentIcons: host.iconFactory }));
vi.mock('./annex-agent-launch-catalog-host', () => ({ createAnnexAgentLaunchCatalog: () => host.catalog }));
vi.mock('./annex-agent-permissions-host', () => ({ createAnnexAgentPermissions: () => host.other }));
vi.mock('./annex-agent-provider-mcp-host', () => ({ createAnnexAgentProviderMcp: () => host.other }));
vi.mock('./annex-agent-provider-skills-host', () => ({ createAnnexAgentProviderSkills: () => host.provider }));
vi.mock('./annex-checkpoint-host', () => ({ createAnnexCheckpoints: () => host.checkpoint }));
vi.mock('./annex-folder-setting-host', () => ({ createAnnexFolderSettings: () => host.folder }));
vi.mock('./annex-group-board-host', () => ({ createAnnexGroupBoard: host.boardFactory }));
vi.mock('./annex-group-delete-host', () => ({ createAnnexGroupDelete: () => host.group }));
vi.mock('./annex-group-scope-apply-host', () => ({ createAnnexGroupScopeApply: () => host.apply }));
vi.mock('./annex-group-scope-host', () => ({ createAnnexGroupScope: () => host.scope }));
vi.mock('./annex-managed-parts-host', () => ({ createAnnexManagedParts: () => host.other }));
vi.mock('./annex-managed-setup-host', () => ({ createAnnexManagedSetup: () => host.other }));
vi.mock('./annex-managed-templates-host', () => ({ createAnnexManagedTemplates: () => host.templates }));
vi.mock('./annex-managed-payload-host', () => ({ createAnnexManagedSkills: () => host.skill, createAnnexManagedMcps: () => host.mcp }));
vi.mock('./managed-payload-staging', () => ({ ManagedPayloadStaging: class {} }));
vi.mock('./mobile-attachments', () => ({
  readCappedBody: host.readCappedBody, MobileUploadError: class extends Error { constructor(readonly code: string) { super(); } },
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: host.broadcast }));
vi.mock('../telemetry/facade', () => ({}));
vi.mock('./settings-store', () => ({}));

function request(url = '/', method = 'GET') {
  const headers: Record<string, string | number> = {};
  const res = {
    statusCode: 0, destroyed: false,
    setHeader(name: string, value: string) { headers[name] = value; },
    writeHead(status: number, values: typeof headers) { res.statusCode = status; Object.assign(headers, values); },
    write: vi.fn(), end: vi.fn(),
  };
  const req = { resume: vi.fn(), readableEnded: true, headers: {} };
  const ctx = {
    req, res, url, method, requireMtls: vi.fn(() => false),
    principal: { fingerprint: 'peer', via: 'direct' }, mobilePrincipal: 'peer',
    reauthorize: vi.fn(() => ({ ok: true })), trackOperation: vi.fn(),
  } as unknown as AnnexRouteContext;
  function reply(status: number, body: unknown) {
    expect(res.statusCode).toBe(status);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(res.write.mock.calls[0]?.[0] ?? res.end.mock.calls[0][0]))).toEqual(body);
  }
  return { ctx, res, req, headers, reply };
}

let routes: ReturnType<typeof createHostOperationRoutes>;
const match: RegExpMatchArray = ['', 'p%31', 'a%32'];
const target = { projectId: 'p1', agentId: 'a2' };
const peer = { kind: 'desktop' };
const owner = 'paired-human';
const retired = () => { throw new Error('/secret'); };
const approved = { revision: 'r', content: 'text' };
const submit = { operation: 'op', admission: 'token' };
const receipt = { state: 'pending' };
const operations = host.instructions.operations;
const live = expect.any(Function);
const privateAnswer = (data: unknown) => ({ data, assertRecoveryCurrent: vi.fn() });
const body = (value: unknown) => host.readCappedBody.mockResolvedValue(Buffer.from(JSON.stringify(value)));
const whileWaiting = (refuse: () => Error) => () => { if (!host.waiting()) throw refuse(); };

beforeEach(() => {
  host.iconFactory.mockReturnValue(host.icon);
  host.boardFactory.mockReturnValue(host.other);
  host.waiting.mockReturnValue(true);
  host.findPeer.mockReturnValue(peer);
  host.surfaceOf.mockReturnValue('annex_desktop');
  host.instructions.read.mockResolvedValue(approved);
  operations.admit.mockResolvedValue(submit);
  operations.submit.mockResolvedValue(receipt);
  operations.status.mockReturnValue(receipt);
  body(approved);
  const callerOf: HostOperationRouteDeps['callerOf'] = ctx => ({
    principal: ctx.principal, owner, whileWaiting, outliveAnswer: host.outlive,
    pairingKey: 'pair', waiting: host.waiting, trusted: host.waiting, whileTrusted: whileWaiting,
  });
  routes = createHostOperationRoutes({ callerOf, findPeer: host.findPeer, surfaceOf: host.surfaceOf, refreshSnapshot: host.refreshSnapshot });
});
afterEach(() => { vi.restoreAllMocks(); });

type Route = ReturnType<typeof createHostOperationRoutes>['hostOperationRoute'];
type Kind = Parameters<Route>[0];
type Action = Parameters<Route>[1];
async function run(action: Action, kind: Kind = 'agent-instructions', captures = match, privateRead = false) {
  const r = request('/', action === 'view' || action === 'status' ? 'GET' : 'POST');
  await routes.hostOperationRoute(kind, action, privateRead ? { privateRead: true } : {})(r.ctx, captures);
  expect(r.headers['Cache-Control']).toBe('no-store');
  return r;
}

describe('host operation dispatch and ownership', () => {
  it('loads the adapters once across simultaneous stage and operation requests, rechecking both callers', async () => {
    const stage = request('/', 'POST');
    const sendStage = routes.managedSkillStageRoute('begin');
    expect(host.iconFactory).not.toHaveBeenCalled();
    const pending = run('submit');
    const staged = sendStage(stage.ctx, match);
    host.waiting.mockReturnValue(false);
    (await pending).reply(403, { error: 'agent_instructions_authorization_revoked' });
    await staged;
    stage.reply(403, { error: 'managed_skills_authorization_revoked' });
    expect(host.readCappedBody).not.toHaveBeenCalled();
    expect(operations.submit).not.toHaveBeenCalled();
    host.waiting.mockReturnValue(true);
    (await run('view')).reply(200, approved);
    expect(host.iconFactory).toHaveBeenCalledTimes(1);
    expect(host.boardFactory).toHaveBeenCalledTimes(1);
  });

  it('bounds a failed load per route and retries on the next request without replaying submit', async () => {
    host.iconFactory.mockImplementationOnce(() => { throw new Error('/private/path'); });
    const pending = run('submit');
    const stage = request('/', 'POST');
    await routes.managedMcpStageRoute('begin')(stage.ctx, match);
    (await pending).reply(503, { error: 'agent_instructions_unavailable' });
    stage.reply(503, { error: 'managed_mcps_unavailable' });
    expect(host.readCappedBody).not.toHaveBeenCalled();
    expect(host.iconFactory).toHaveBeenCalledTimes(1);
    (await run('view')).reply(200, approved);
    expect(host.iconFactory).toHaveBeenCalledTimes(2);
    expect(operations.submit).not.toHaveBeenCalled();
  });

  it('marks only views and reviews private and never interprets a captured operations id as submit', async () => {
    const rows = routes.hostOperationRows('agent-instructions', ['/projects/{project}/agents/{agent}'], { privateRead: true });
    expect(rows.map(row => [row.method, !!row.handler.privateRead])).toEqual([['GET', true], ['POST', true], ['POST', false], ['GET', false]]);
    const r = request('/projects/operations/agents/a%32/reviews', 'POST');
    const captures = r.ctx.url.match(rows[1].pattern)!;
    operations.admit.mockResolvedValue(privateAnswer(submit));
    await rows[1].handler(r.ctx, captures);
    expect(operations.admit).toHaveBeenCalledWith(owner, { ...approved, target: { ...target, projectId: 'operations' } }, live);
    expect(operations.submit).not.toHaveBeenCalled();
    r.reply(200, submit);
  });

  it.each(['view', 'review', 'submit', 'status'] as const)('refuses %s before body or host access without mTLS', async action => {
    const r = request();
    r.ctx.requireMtls = () => true;
    await routes.hostOperationRoute('agent-instructions', action)(r.ctx, match);
    expect(r.req.resume).toHaveBeenCalledOnce();
    expect(host.waiting).not.toHaveBeenCalled();
    expect(host.iconFactory).not.toHaveBeenCalled();
    expect(host.readCappedBody).not.toHaveBeenCalled();
    expect(r.res.end).not.toHaveBeenCalled();
  });
  it.each([['unknown', 'view'], ['agent-instructions', 'delete']])('drains unknown %s / %s', async (kind, action) => {
    const r = await run(action as Action, kind as Kind);
    r.reply(404, { error: 'not_found' });
    expect(r.req.resume).toHaveBeenCalledOnce();
    expect(host.readCappedBody).not.toHaveBeenCalled();
  });

  it.each([null, [], 123, { target }, { owner: 'spoof' }, { ...approved, readProof: 'local' }])('rejects invalid review %j before admission', async raw => {
    body(raw);
    const r = await run('review');
    r.reply(400, { error: 'agent_instructions_invalid' });
    expect(r.headers.Connection).toBe('close');
    expect(operations.admit).not.toHaveBeenCalled();
  });

  it('binds only URL target and owner on review, preserving a live authorization check', async () => {
    const r = await run('review');
    expect(host.readCappedBody).toHaveBeenCalledWith(r.req, AGENT_INSTRUCTIONS.bytes);
    expect(operations.admit).toHaveBeenCalledWith(owner, { ...approved, target }, live);
    expect(host.findPeer).not.toHaveBeenCalled();
    expect(host.outlive).not.toHaveBeenCalled();
    r.reply(200, submit);
    host.waiting.mockReturnValue(false);
    expect(operations.admit.mock.calls[0][2]).toThrow('agent_instructions_authorization_revoked');
  });

  it('submits in the resolved peer audit context and tracks the operation beyond the answer', async () => {
    body(submit);
    const origin = vi.fn();
    operations.submit.mockImplementation(() => { origin(currentSettingsOrigin()); return receipt; });
    const r = await run('submit');
    expect(host.readCappedBody).toHaveBeenCalledWith(r.req, 4096);
    expect(host.findPeer).toHaveBeenCalledWith('peer');
    expect(host.surfaceOf).toHaveBeenCalledWith(peer);
    expect(origin).toHaveBeenCalledWith({ surface: 'annex_desktop', actorId: 'peer' });
    expect(operations.submit).toHaveBeenCalledWith(owner, submit, live, r.ctx.trackOperation);
    expect(host.outlive).toHaveBeenCalledOnce();
    expect(operations.admit).not.toHaveBeenCalled();
    r.reply(202, receipt);
  });

  it('uses owner and decoded operation for GET-only recovery', async () => {
    const r = await run('status', 'agent-instructions', ['', 'op%31']);
    r.reply(200, receipt);
    expect(operations.status).toHaveBeenCalledWith(owner, 'op1', live);
    expect(operations.submit).not.toHaveBeenCalled();
    expect(host.readCappedBody).not.toHaveBeenCalled();
    expect(host.outlive).not.toHaveBeenCalled();
  });

  it.each(['before', 'body', 'unpaired', 'after'])('honors revocation %s submit', async stage => {
    if (stage === 'before') host.waiting.mockReturnValue(false);
    if (stage === 'body') host.readCappedBody.mockImplementation(() => { host.waiting.mockReturnValue(false); return Buffer.from('{}'); });
    if (stage === 'unpaired') host.findPeer.mockReturnValue(undefined);
    if (stage === 'after') operations.submit.mockImplementation(() => { host.waiting.mockReturnValue(false); return receipt; });
    const r = await run('submit');
    r.reply(403, { error: 'agent_instructions_authorization_revoked' });
    if (stage === 'before') expect(host.readCappedBody).not.toHaveBeenCalled();
    expect(operations.submit).toHaveBeenCalledTimes(stage === 'after' ? 1 : 0);
    expect(host.outlive).toHaveBeenCalledTimes(stage === 'after' ? 1 : 0);
  });

  it.each(['oversize', 'syntax'])('distinguishes %s upload refusal from host failure', async reason => {
    if (reason === 'oversize') host.readCappedBody.mockRejectedValue(new MobileUploadError('too_large', 413));
    else host.readCappedBody.mockResolvedValue(Buffer.from('{'));
    const r = await run('review');
    if (reason === 'oversize') {
      r.reply(413, { error: 'agent_instructions_too_large' });
      expect(r.headers.Connection).toBe('close');
    } else r.reply(400, { error: 'agent_instructions_invalid' });
    expect(operations.admit).not.toHaveBeenCalled();
  });
});

describe('private responses and bounded refusals', () => {
  it.each(['missing', 'nonfunction', 'file', 'recovery'])('withholds private data on %s witness', async reason => {
    const r = request();
    if (reason === 'recovery') r.ctx.assertRecoveryCurrent = retired;
    const assertion = reason === 'file' ? retired : reason === 'nonfunction' ? 'yes' : vi.fn();
    host.instructions.read.mockResolvedValue(reason === 'missing' ? null : { data: 'secret', assertRecoveryCurrent: assertion });
    await routes.hostOperationRoute('agent-instructions', 'view', { privateRead: true })(r.ctx, match);
    r.reply(403, { error: ['file', 'recovery'].includes(reason) ? 'authorization_revoked' : 'agent_instructions_authorization_revoked' });
  });

  it('sends only private data and retains file and caller checks for recovery', async () => {
    const answer = privateAnswer(approved);
    host.instructions.read.mockResolvedValue(answer);
    const r = await run('view', 'agent-instructions', match, true);
    r.reply(200, approved);
    expect(host.instructions.read).toHaveBeenCalledWith(target, owner, live);
    answer.assertRecoveryCurrent.mockImplementation(retired);
    expect(r.ctx.assertRecoveryCurrent).toThrow();
    answer.assertRecoveryCurrent.mockReset();
    host.waiting.mockReturnValue(false);
    expect(r.ctx.assertRecoveryCurrent).toThrow();
  });

  it.each([0, 1])('checks serialized bytes at response cap + %i', async extra => {
    const content = 'é' + 'x'.repeat(AGENT_INSTRUCTIONS.bytes + extra - 4);
    host.instructions.read.mockResolvedValue(content);
    const r = await run('view');
    if (extra) r.reply(503, { error: 'agent_instructions_unavailable' });
    else r.reply(200, content);
  });

  it.each(Object.entries({
    authorization_revoked: 403, outcome_unknown: 404, target_unavailable: 404, busy: 429, too_large: 413, invalid: 400,
    invalid_image: 400, unsupported_image: 400, storage_unavailable: 503, stale_revision: 409,
  }))('translates %s without repeating the prefix or draining a GET', async (code, status) => {
    host.instructions.read.mockRejectedValue(new HostOperationError(code === 'busy' ? 'agent_instructions_busy' : code));
    const r = await run('view');
    r.reply(status, { error: 'agent_instructions_' + code });
    expect(r.headers.Connection).toBeUndefined();
  });

  it('redacts native errors even when they carry a code', async () => {
    operations.submit.mockRejectedValue(Object.assign(new Error('/secret'), { code: 'busy' }));
    const r = await run('submit');
    r.reply(503, { error: 'agent_instructions_unavailable' });
    expect(r.headers.Connection).toBe('close');
    expect(host.outlive).not.toHaveBeenCalled();
  });

  it('provides the explicit update guidance for outdated connection controls', async () => {
    body({ revision: 'r' });
    host.templates.operations.admit.mockRejectedValue(new HostOperationError('connection_read_update_required'));
    const r = await run('review', 'managed-templates');
    r.reply(400, { error: 'managed_templates_connection_read_update_required', message: 'Update Clubhouse on the other computer to change who can view connections.' });
    expect(r.headers.Connection).toBe('close');
  });
});

describe('feature-specific targets', () => {
  it.each([
    ['agent-provider-skills', host.provider, ['', match[1], match[2], 'name%31'], { ...target, name: 'name1' }, approved],
    ['managed-skills', host.skill, [...match, 'part%31'], { ...target, partId: 'part1' }, { revision: 'r', stage: 'stage', action: 'update' }],
    ['managed-templates', host.templates, ['', 't%31'], { templateId: 't1' }, { revision: 'r', draft: {}, consumers: [] }],
    ['managed-templates', host.templates, [''], {}, { action: 'create' }],
    ['group-delete', host.group, ['', 'g%31'], { groupProjectId: 'g1' }, { revision: 'r' }],
    ['checkpoint', host.checkpoint, match, target, { revision: 'r', action: 'undo', force: true }],
  ] as const)('uses decoded captures for %s review', async (kind, adapter, captures, expected, raw) => {
    body(raw);
    adapter.operations.admit.mockResolvedValue(submit);
    (await run('review', kind, ['', ...captures.slice(1)])).reply(200, submit);
    expect(adapter.operations.admit).toHaveBeenCalledWith(owner, { ...raw, target: expected }, live);
  });

  it('accepts a folder target in the review itself', async () => {
    const raw = { target: { key: 'x' }, revision: 'r', expected: 0, value: 1 };
    body(raw);
    host.folder.operations.admit.mockResolvedValue(submit);
    (await run('review', 'folder-settings')).reply(200, submit);
    expect(host.folder.operations.admit).toHaveBeenCalledWith(owner, raw, live);
  });

  it('distinguishes a provider inventory from a single named file', async () => {
    host.provider.inventory.mockResolvedValue(['name']);
    host.provider.read.mockResolvedValue(approved);
    (await run('view', 'agent-provider-skills')).reply(200, ['name']);
    (await run('view', 'agent-provider-skills', ['', match[1], match[2], 'name%31'])).reply(200, approved);
    expect(host.provider.inventory).toHaveBeenCalledWith(target, owner, live);
    expect(host.provider.read).toHaveBeenCalledWith({ ...target, name: 'name1' }, owner, live);
  });

  it.each(['group-scope', 'group-scope-apply'] as const)('passes caller and scope to %s', async kind => {
    const adapter = kind === 'group-scope' ? host.scope : host.apply;
    adapter.read.mockResolvedValue({ ok: true });
    const r = await run('view', kind, ['', 'g%31', '?level=project&reach=local&projectId=p%31']);
    expect(adapter.read).toHaveBeenCalledWith({ groupProjectId: 'g1' }, { level: 'project', reach: 'local', projectId: 'p1' }, owner, 'peer', live);
    r.reply(200, { ok: true });
  });

  it('refuses a scope preview with no query capture', async () => {
    (await run('view', 'group-scope', ['', 'g'])).reply(400, { error: 'group_scope_invalid' });
    expect(host.scope.read).not.toHaveBeenCalled();
  });

  it.each([['%', '?level=app&reach=local'], ['g', 'level=app&reach=local'], ['g', '?level=app&reach=local&reach=network']])(
    'refuses malformed group scope %s %s', async (id, query) => {
      (await run('view', 'group-scope', ['', id, query])).reply(400, { error: 'group_scope_invalid' });
      expect(host.scope.read).not.toHaveBeenCalled();
    });
  it('scopes group deletion to both the pairing owner and asker', async () => {
    host.group.read.mockResolvedValue({ count: 1 });
    (await run('view', 'group-delete', ['', 'g%31'])).reply(200, { count: 1 });
    expect(host.group.read).toHaveBeenCalledWith({ groupProjectId: 'g1' }, owner, 'peer', live);
  });
  it.each(['review', 'submit', 'status'] as const)('never performs %s on a view-only launch catalog', async action => {
    (await run(action, 'agent-launch-catalog')).reply(409, { error: 'agent_launch_catalog_not_supported' });
    expect(host.catalog.read).not.toHaveBeenCalled();
    expect(host.outlive).not.toHaveBeenCalled();
  });

  it('refreshes phone snapshots only on applied or indeterminate board changes', async () => {
    await run('view');
    const { onSettled } = host.boardFactory.mock.calls[0][1];
    onSettled({ applied: false });
    expect(host.refreshSnapshot).not.toHaveBeenCalled();
    onSettled({ applied: true });
    onSettled({ applied: null });
    expect(host.refreshSnapshot).toHaveBeenCalledTimes(2);
  });

  it('refreshes phones and invalidates the specific icon in local windows', async () => {
    await run('view');
    host.iconFactory.mock.calls[0][0](target);
    expect(host.refreshSnapshot).toHaveBeenCalledOnce();
    expect(host.broadcast).toHaveBeenCalledWith(expect.any(String), 'a2');
  });
});

describe('private managed payload staging', () => {
  const session = 'a'.repeat(36);
  const captures: RegExpMatchArray = ['', match[1], match[2], 'part%31', '%61' + session.slice(1), '12'];
  const part = { ...target, partId: 'part1' };

  it('uses decoded target, session, offset and original human owner and retains the publication witness', async () => {
    const r = request();
    const handler = routes.managedSkillStageRoute('chunk');
    expect(handler.privateRead).toBe(true);
    const answer = privateAnswer({ data: 'abc' });
    host.skill.chunk.mockResolvedValue(answer);
    await handler(r.ctx, captures);
    expect(host.skill.chunk).toHaveBeenCalledWith(part, owner, session, 12, live);
    expect(host.skill.operations.submit).not.toHaveBeenCalled();
    r.reply(200, answer.data);
    answer.assertRecoveryCurrent.mockImplementation(retired);
    expect(r.ctx.assertRecoveryCurrent).toThrow();
    answer.assertRecoveryCurrent.mockReset();
    host.waiting.mockReturnValue(false);
    expect(r.ctx.assertRecoveryCurrent).toThrow();
  });

  it('stages an MCP chunk without a part id or a native submission', async () => {
    const r = request('/', 'POST');
    body({ offset: 0, data: 'YQ==' });
    host.mcp.append.mockReturnValue({ next: 1 });
    await routes.managedMcpStageRoute('append')(r.ctx, ['', match[1], match[2], '', session]);
    expect(host.readCappedBody).toHaveBeenCalledWith(r.req, MANAGED_SKILL_CONTROL_BYTES);
    expect(host.mcp.append).toHaveBeenCalledWith(target, owner, session, 0, 'YQ==', live);
    expect(host.mcp.assertStageCurrent).toHaveBeenCalledWith(target, owner, session, live);
    expect(host.mcp.operations.submit).not.toHaveBeenCalled();
    r.reply(200, { next: 1 });
  });

  it('drains a refused staging POST without reading bytes', async () => {
    const r = request('/', 'POST');
    r.ctx.requireMtls = () => true;
    await routes.managedSkillStageRoute('append')(r.ctx, captures);
    expect(r.req.resume).toHaveBeenCalledOnce();
    expect(host.readCappedBody).not.toHaveBeenCalled();
    expect(r.res.end).not.toHaveBeenCalled();
  });

  it.each(['skill', 'mcp'])('maps oversized %s uploads and drains them', async kind => {
    const r = request('/', 'POST');
    host.readCappedBody.mockRejectedValue(new MobileUploadError('too_large', 413));
    const handler = kind === 'skill' ? routes.managedSkillStageRoute : routes.managedMcpStageRoute;
    await handler('append')(r.ctx, captures);
    if (kind === 'skill') r.reply(413, { error: 'managed_skills_too_large' });
    else r.reply(429, { error: 'managed_mcps_staging_busy' });
    expect(r.headers.Connection).toBe('close');
  });

  it.each([0, 1])('checks staged response bytes at the control limit + %i', async extra => {
    const r = request();
    const data = 'é' + 'a'.repeat(MANAGED_SKILL_CONTROL_BYTES + extra - 4);
    host.skill.chunk.mockResolvedValue(privateAnswer(data));
    await routes.managedSkillStageRoute('chunk')(r.ctx, captures);
    if (extra) r.reply(503, { error: 'managed_skills_unavailable' });
    else r.reply(200, data);
  });

  it.each(['native', 'foreign', 'typed', 'revoked', 'recovery'])('bounds %s failures without sending staged bytes', async reason => {
    const r = request();
    if (reason === 'recovery') r.ctx.assertRecoveryCurrent = retired;
    host.skill.chunk.mockImplementation(() => {
      if (reason === 'native') throw new Error('/secret');
      if (reason === 'foreign') throw new HostOperationError('managed_mcps_busy');
      if (reason === 'typed') throw new HostOperationError('managed_skills_busy');
      if (reason === 'revoked') host.waiting.mockReturnValue(false);
      return privateAnswer('secret');
    });
    await routes.managedSkillStageRoute('chunk')(r.ctx, captures);
    if (reason === 'typed') r.reply(429, { error: 'managed_skills_busy' });
    else if (reason === 'revoked') r.reply(403, { error: 'managed_skills_authorization_revoked' });
    else if (reason === 'recovery') r.reply(403, { error: 'authorization_revoked' });
    else r.reply(503, { error: 'managed_skills_unavailable' });
    expect(r.headers.Connection).toBeUndefined();
  });
});
