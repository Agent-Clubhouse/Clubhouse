import { describe, expect, it, vi } from 'vitest';
import { MANAGED_SETUP_MAX_PARTS } from '../../shared/remote-managed-reads';
import { AgentNotFoundError, ManagedAgentClubhouseFeaturesError } from './agent-errors';
import { createAnnexManagedWritesHost, MANAGED_PARITY_COMMITTED_ERROR, type AnnexManagedWritesDeps } from './annex-managed-writes';

/**
 * What each route of managed writes (#4662) answers around its service: who may ask, what is refused
 * before anything is asked for, what is passed on, and what a caller hears whose access ends on the way.
 */
type Host = ReturnType<typeof createAnnexManagedWritesHost>;
type Route = keyof Host;
type Json = Record<string, unknown>;

const REVOKED = { status: 403, body: { error: 'authorization_revoked' } };
const COMMITTED = { status: 409, body: { error: MANAGED_PARITY_COMMITTED_ERROR, committed: true } };
const INVALID = { status: 400, body: { error: 'invalid_body' } };
const INVALID_ID = { status: 400, body: { error: 'invalid_id' } };
const noSuch = (what: string) => ({ status: 404, body: { error: `${what}_not_found` } });
const yes = () => true;
const long = (length: number) => 'x'.repeat(length);
const many = (count: number, item: (index: number) => unknown = () => 'a') => Array.from({ length: count }, (_, index) => item(index));

const PROJECTS = [{ id: 'p1', name: 'One', path: '/w/one' }, { id: 'p2', name: 'Two', path: '/w/two/' }];
const part = {
  id: 'part-1', name: 'Part',
  usedBy: [
    { projectPath: '/w/one/', projectName: 'One', agentId: 'a1', agentName: 'A', color: 'red', running: true },
    { projectPath: '/w/gone', projectName: 'Gone', agentId: 'a9', agentName: 'Z', color: 'red', running: false },
  ],
};
const shownPart = { ...part, usedBy: [{ projectId: 'p1', projectName: 'One', agentId: 'a1', agentName: 'A', color: 'red', running: true }] };

const RESULTS: Record<string, unknown> = {
  createPart: part, updatePart: part, forkPart: part, restorePartRevision: part, addProjectPart: part, updateProjectPart: part,
  templateFromAgent: { id: 't1' }, addProjectTemplate: { id: 't1' }, removePersonaCopies: { removed: 1 }, convertToManaged: { blocks: [] },
  createManagedAgent: { id: 'n1', name: 'New', worktreePath: '/w/one/secret' }, prepareManagedAgentCreation: { ready: true },
  reviewProjectPart: { key: 'k' }, updateProjectTemplate: { failed: [] },
  reviewProjectTemplate: { key: 'k', push: { changes: ['c'], targets: [{ projectPath: '/w/two', agentId: 'a2', name: 'B' }, { projectPath: '/w/gone', agentId: 'a9', name: 'Z' }] } },
};

/** Deps and service in one, each answering with its result. The service calls count as calls of their own. */
function fakes(overrides: Record<string, unknown> = {}, now?: () => number) {
  const calls: Array<[name: string, ...args: unknown[]]> = [];
  const service: Record<string, unknown> = {};
  const all: Record<string, (...args: unknown[]) => unknown> = {
    listProjects: async () => PROJECTS,
    getDurableConfig: async (_path, id) => ({ id }),
    withSwitchLock: async (_id, work) => (work as () => unknown)(),
    getService: async () => service,
    ...overrides as Record<string, () => unknown>,
  };
  const named = [...Object.keys(RESULTS), 'deletePart', 'deleteTemplate', 'switchPlain', 'applyManagedSettings', 'setClubhouseFeatures', 'broadcastManagedChanged', 'keepProjectPart', 'keepProjectTemplate'];
  for (const name of named) all[name] ??= async () => RESULTS[name];
  const recorded = Object.fromEntries(Object.entries(all).map(([name, answer]) => [name, async (...args: unknown[]) => {
    calls.push([name, ...args]);
    return answer(...args);
  }]));
  Object.assign(service, recorded);
  const host = createAnnexManagedWritesHost({ ...recorded as unknown as Partial<AnnexManagedWritesDeps>, now });
  const did = (name: string) => calls.filter(([called]) => called === name).map(([, ...args]) => args);
  return { host, calls, did, service };
}

const ask = (host: Host, route: Route, args: unknown[], authorized = yes) => (
  (host[route] as (...all: unknown[]) => Promise<{ status: number; body: unknown }>)(...args, authorized)
);

/** Every function in what a service is given to check and report with. */
function hooks(from: unknown, name: RegExp): Array<(value?: unknown) => unknown> {
  if (!from || typeof from !== 'object') return [];
  return Object.entries(from).flatMap(([key, value]) => {
    if (typeof value === 'function') return name.test(key) ? [value as () => unknown] : [];
    return hooks(value, name);
  });
}
const checksIn = (args: unknown[]) => hooks(args, /^(check|assertBeforeWrite)$/);
const preparesIn = (args: unknown[]) => hooks(args, /^prepare$/);
const madeIn = (args: unknown[]) => hooks(args, /^(committed|atomicCommitted|accepted|onCommitted)$/);

const block = { kind: 'block', content: 'Hi' };
const choice = { mode: 'copy', name: 'n' };
const target = { projectId: 'p2', agentId: 'a2' };
/** Each change: its service, the ids in its address, a body it takes, and what it answers. */
const CHANGES: Array<[route: Route, service: string, ids: string[], body: Json | undefined, answer: unknown]> = [
  ['createPart', 'createPart', [], { name: 'n', content: block }, { part: shownPart }],
  ['updatePart', 'updatePart', ['part-1'], { expectedRevision: 1 }, { part: shownPart }],
  ['forkPart', 'forkPart', ['part-1'], { agent: { projectId: 'p1', agentId: 'a1' } }, { part: shownPart }],
  ['deletePart', 'deletePart', ['part-1'], { expectedRevision: 1, mode: 'copy' }, { deleted: true }],
  ['restorePartRevision', 'restorePartRevision', ['part-1'], { revision: 1, expectedRevision: 2 }, { part: shownPart }],
  ['deleteTemplate', 'deleteTemplate', ['part-1'], undefined, { deleted: true }],
  ['templateFromAgent', 'templateFromAgent', ['p1', 'a1'], { name: 'n' }, { template: { id: 't1' } }],
  ['createAgent', 'createManagedAgent', ['p1'], { name: 'n', color: 'red' }, { agent: { id: 'n1', name: 'New' } }],
  ['convertAgent', 'convertToManaged', ['p1', 'a1'], { keep: true }, { setup: { blocks: [] } }],
  ['unmanageAgent', 'switchPlain', ['p1', 'a1'], { token: 't' }, { unmanaged: true }],
  ['applySettings', 'applyManagedSettings', ['p1', 'a1'], { settings: { model: null } }, { applied: true }],
  ['setClubhouseFeatures', 'setClubhouseFeatures', ['p1', 'a1'], { on: true }, { on: true }],
  ['removePersonaCopies', 'removePersonaCopies', ['p1', 'a1'], { id: 'part-1', expectedRevision: 1, expectedRemoved: 1 }, { removal: { removed: 1 } }],
  ['addProjectPart', 'addProjectPart', ['p1'], { key: 'k', hash: 'h', choice }, { part: shownPart }],
  ['updateProjectPart', 'updateProjectPart', ['p1', 'part-1'], { expectedRevision: 0, hash: 'h' }, { part: shownPart }],
  ['keepProjectPart', 'keepProjectPart', ['p1', 'part-1'], { hash: 'h' }, { kept: true }],
  ['addProjectTemplate', 'addProjectTemplate', ['p1'], { key: 'k', hash: 'h', choice: { name: 'n', approvePermissions: true } }, { template: { id: 't1' } }],
  ['updateProjectTemplate', 'updateProjectTemplate', ['p1', 'part-1'], { hash: 'h', choice: { approvePermissions: true, targets: [target] } }, { failed: [] }],
  ['keepProjectTemplate', 'keepProjectTemplate', ['p1', 'part-1'], { hash: 'h' }, { kept: true }],
];
const REVIEWS: typeof CHANGES = [
  ['reviewProjectPart', 'reviewProjectPart', ['p1'], { key: 'k' }, { review: { key: 'k' } }],
  ['reviewProjectTemplate', 'reviewProjectTemplate', ['p1'], { key: 'k', approvePermissions: true }, { review: { key: 'k', push: { changes: ['c'], targets: [{ projectId: 'p2', agentId: 'a2', name: 'B' }] } } }],
];
const ROUTES = [...CHANGES, ...REVIEWS];

describe('annex-managed-writes routes', () => {
  it.each(ROUTES)('%s answers with what came of it, and nobody whose access ended', async (route, service, ids, body, answer) => {
    const { host, calls, did } = fakes();
    expect(await ask(host, route, [...ids, body], () => false)).toEqual(REVOKED);
    expect(calls).toEqual([]);
    expect(await ask(host, route, [...ids, body])).toEqual({ status: 200, body: answer });
    expect(did(service)).toHaveLength(1);
  });

  it.each(ROUTES)('%s stops once access ends while it looks things up', async (route, service, ids, body) => {
    const lookups = ['getService', 'listProjects', 'getDurableConfig', 'prepareManagedAgentCreation'];
    for (const lookup of lookups) {
      let still = true;
      const { host, did } = fakes({
        [lookup]: async () => { still = false; return null; },
        [service]: async (...args: unknown[]) => { for (const check of checksIn(args)) check(); throw new Error('went on'); },
      });
      const reply = await ask(host, route, [...ids, body], () => still).catch(() => undefined);
      if (still) expect(did(lookup)).toEqual([]);
      else expect(reply).toEqual(REVOKED);
    }
  });

  it.each(CHANGES)('%s saves nothing once access has ended, at whatever point the service checks', async (route, service, ids, body) => {
    let count = 1;
    for (let at = 0; at < count; at += 1) {
      let still = true;
      const saves = vi.fn();
      const { host } = fakes({ [service]: async (...args: unknown[]) => {
        still = false;
        const checks = [...checksIn(args), ...preparesIn(args)];
        count = checks.length;
        await checks[at]();
        saves();
      } });
      expect(await ask(host, route, [...ids, body], () => still)).toEqual(REVOKED);
      expect(saves).not.toHaveBeenCalled();
    }
  });

  it.each(CHANGES)('%s goes on after the first save, and says it was changed when access ended', async (route, service, ids, body) => {
    let count = 1;
    for (let at = 0; at < count; at += 1) {
      for (const fails of [false, true]) {
        let still = true;
        const { host } = fakes({ [service]: async (...args: unknown[]) => {
          const made = madeIn(args);
          count = made.length;
          made[at]('');
          still = false;
          for (const check of checksIn(args)) check();
          await Promise.all(preparesIn(args).map((prepare) => prepare()));
          if (fails) throw new Error('EIO');
          return RESULTS[service];
        } });
        expect(await ask(host, route, [...ids, body], () => still)).toEqual(COMMITTED);
      }
    }
  });

  it.each(CHANGES)('%s says it was changed when access ends with it', async (route, service, ids, body) => {
    let still = true;
    const { host } = fakes({ [service]: async () => { still = false; return RESULTS[service]; } });
    expect(await ask(host, route, [...ids, body], () => still)).toEqual(COMMITTED);
  });

  it.each(ROUTES)('%s names a refusal without paths or secrets, and throws what it does not know', async (route, service, ids, body) => {
    const fails = (error: unknown) => ask(fakes({ [service]: async () => { throw error; } }).host, route, [...ids, body]);
    const stale = Object.assign(new Error('Changed in /Users/someone/repo'), { isManagedError: true, code: 'stale' });
    const reply = await fails(stale);
    expect(reply).toEqual({ status: 409, body: { error: 'stale', message: expect.stringMatching(/^Changed in /) } });
    expect(JSON.stringify(reply)).not.toContain('/Users/someone');
    expect(await fails(Object.assign(new Error('No room'), { code: 'validation' }))).toEqual({ status: 400, body: { error: 'invalid', message: 'No room' } });
    await expect(fails(new Error('EIO'))).rejects.toThrow('EIO');
    await expect(fails(Object.assign(new Error('odd'), { isManagedError: true, code: 'toString' }))).rejects.toThrow('odd');
    await expect(fails(Object.assign(new Error('plain'), { code: 'stale' }))).rejects.toThrow('plain');
  });

  it.each(ROUTES.filter(([, , [first]]) => first === 'p1'))('%s looks for its project, and its agent', async (route, _service, ids, body) => {
    const { host, calls } = fakes();
    expect(await ask(host, route, ['../x', ...ids.slice(1), body])).toEqual(INVALID_ID);
    expect(calls).toEqual([]);
    expect(await ask(host, route, ['p9', ...ids.slice(1), body])).toEqual(noSuch('project'));
    if (ids[1] !== 'a1') return;
    expect(await ask(host, route, ['p1', '../x', body])).toEqual(INVALID_ID);
    for (const agent of [null, { id: 'a1', disposedAt: '2026-01-01' }]) {
      const gone = fakes({ getDurableConfig: async () => agent });
      expect(await ask(gone.host, route, [...ids, body])).toEqual(noSuch('agent'));
      expect(gone.calls.map(([name]) => name)).toEqual(['listProjects', 'getDurableConfig']);
      expect(gone.did('getDurableConfig')).toEqual([['/w/one', 'a1']]);
    }
  });

  it.each(ROUTES.filter(([, , ids]) => ids.includes('part-1')))('%s refuses an id no part has', async (route, _service, ids, body) => {
    const { host, calls } = fakes();
    for (const id of ['../x', 'a..b', 'constructor']) expect(await ask(host, route, [...ids.slice(0, -1), id, body])).toEqual(INVALID_ID);
    expect(calls).toEqual([]);
  });

  it.each(CHANGES)('%s gives its service every check and report it takes', async (route, service, ids, body) => {
    const [metadata, setup, catalog] = ['atomicCommitted', 'accepted', 'committed'];
    const reports: Record<string, string[]> = {
      deleteTemplate: [metadata], templateFromAgent: [metadata], keepProjectPart: [metadata], addProjectTemplate: [metadata], keepProjectTemplate: [metadata],
      switchPlain: [setup], setClubhouseFeatures: [setup], applyManagedSettings: [metadata, setup], updateProjectTemplate: [setup, metadata],
      createManagedAgent: [catalog, setup, 'onCommitted'], convertToManaged: [catalog, setup, 'onCommitted'],
    };
    const { host, did } = fakes();
    await ask(host, route, [...ids, body]);
    expect(madeIn(did(service)[0])).toHaveLength(did(service).length * (reports[service] ?? [catalog, metadata]).length);
    const given = JSON.stringify(did(service)[0], (key, value: unknown) => (typeof value === 'function' ? key : value));
    for (const report of reports[service] ?? [catalog, metadata]) expect(given).toContain(`"${report}"`);
  });

  it('answers what is wrong with a request in a fixed order', async () => {
    const { host } = fakes();
    for (const route of ['updatePart', 'forkPart', 'deletePart', 'restorePartRevision'] as const) expect(await ask(host, route, ['../x', null])).toEqual(INVALID_ID);
    for (const route of ['updateProjectPart', 'keepProjectPart', 'updateProjectTemplate', 'keepProjectTemplate'] as const) {
      expect(await ask(host, route, ['../x', '../x', null])).toEqual(INVALID_ID);
      expect(await ask(host, route, ['../x', 'part-1', null])).toEqual(INVALID);
    }
    for (const [route, , ids] of ROUTES.filter(([, , [first, second]]) => first !== 'part-1' && second !== 'part-1')) {
      expect(await ask(host, route, [...ids.map(() => '../x'), null])).toEqual(INVALID);
    }
    expect(await ask(host, 'deleteTemplate', ['../x', { a: 1 }])).toEqual(INVALID);
  });

  describe('a body', () => {
    /** For a route: bodies it refuses, as changes to the one it takes. `undefined` takes a field out. */
    const REFUSED: Array<[Route, Json[]]> = [
      ['createPart', [
        { name: undefined }, { name: '' }, { name: long(201) }, { description: long(2001) }, { description: null }, { content: undefined }, { content: 'Hi' }, { content: { kind: 'other', content: '' } },
        { content: { ...block, content: 5 } }, { content: { ...block, name: 'x' } },
      ]],
      ['updatePart', [{ expectedRevision: undefined }, { expectedRevision: 0 }, { expectedRevision: 1.5 }, { expectedName: long(201) }, { expectedDescription: long(2001) }, { name: long(201) }, { name: null }, { description: long(2001) }, { content: {} }]],
      ['forkPart', [{ agent: null }, { agent: { projectId: 'p1' } }, { agent: { projectId: '../x', agentId: 'a1' } }, { agent: { projectId: 'p1', agentId: '../x' } }, { agent: { projectId: 'p1', agentId: 'a1', projectPath: '/x' } }, { name: '' }, { name: long(201) }]],
      ['deletePart', [{ expectedRevision: 0 }, { mode: 'keep' }, { mode: undefined }]],
      ['restorePartRevision', [{ revision: 0 }, { revision: undefined }, { expectedRevision: 0 }, { expectedRevision: '1' }]],
      ['templateFromAgent', [{ name: '' }, { name: long(201) }, { description: long(2001) }, { description: null }]],
      ['createAgent', [
        { name: '' }, { name: long(201) }, { color: '' }, { color: long(65) }, { templateId: '../x' }, { creationRequestId: '' }, { creationRequestId: long(129) }, { setup: null }, { setup: { blocks: [], skills: [] } },
        { setup: { blocks: ['../x'], skills: [], mcps: [] } }, { setup: { blocks: [], skills: [], mcps: [], templateId: '../x' } },
        { setup: { blocks: many(MANAGED_SETUP_MAX_PARTS + 1, (n) => `b${n}`), skills: [], mcps: [] } }, { setup: { blocks: many(MANAGED_SETUP_MAX_PARTS, (n) => `b${n}`), skills: ['s'], mcps: [] } },
        { setup: { blocks: many(MANAGED_SETUP_MAX_PARTS * 2 + 1, () => 'b1'), skills: [], mcps: [] } }, { settings: { model: null } }, { settings: { model: long(201) } }, { settings: { grants: [{ action: 'connection.read', target: { kind: 'connected' }, mode: null }] } },
      ]],
      ['convertAgent', [{ keep: 'yes' }, { keep: undefined }, { templateId: '../x' }]],
      ['unmanageAgent', [{ token: '' }, { token: long(129) }, { token: undefined }, { restoreInstructions: 1 }, { restoreMcp: 1 }]],
      ['setClubhouseFeatures', [{ on: 1 }, { on: undefined }]],
      ['removePersonaCopies', [{ id: '../x' }, { expectedRevision: 0 }, { expectedRemoved: 0 }]],
      ['reviewProjectPart', [{ key: '' }, { key: long(161) }]],
      ['addProjectPart', [{ key: long(161) }, { hash: '' }, { hash: long(129) }, { choice: null }, { choice: { mode: 'reuse' } }, { choice: { mode: 'reuse', partId: '../x' } }, { choice: { mode: 'reuse', partId: 'part-1', name: 'n' } }, { choice: { mode: 'copy' } }, { choice: { mode: 'copy', name: long(201) } }, { choice: { mode: 'other', name: 'n' } }]],
      ['updateProjectPart', [{ expectedRevision: -1 }, { hash: '' }]],
      ['keepProjectPart', [{ hash: undefined }, { hash: '' }, { hash: long(129) }]],
      ['reviewProjectTemplate', [{ key: '' }, { approvePermissions: 1 }, { approvePermissions: undefined }]],
      ['addProjectTemplate', [{ key: '' }, { hash: '' }, { choice: { name: 'n' } }, { choice: { name: long(201), approvePermissions: true } }, { choice: { approvePermissions: true } }]],
      ['updateProjectTemplate', [{ hash: '' }, { choice: { targets: [] } }, { choice: { approvePermissions: true } }, { choice: { approvePermissions: true, targets: many(501, () => target) } }, { choice: { approvePermissions: true, targets: [{ ...target, projectId: '../x' }] } }, { choice: { approvePermissions: true, targets: [{ ...target, agentId: '../x' }] } }]],
      ['keepProjectTemplate', [{ hash: '' }]],
    ];
    it.each(REFUSED)('of %s is refused before anything is looked up', async (name, changes) => {
      const { host, calls } = fakes();
      const [route, , ids, body] = ROUTES.find(([known]) => known === name)!;
      const refuses = async (wrong: unknown) => expect(await ask(host, route, [...ids, wrong]), JSON.stringify(wrong)?.slice(0, 200)).toEqual(INVALID);
      const bodies: unknown[] = [null, 'text', [], { ...body, actor: 'user' }, ...changes.map((change) => ({ ...body, ...change }))];
      for (const wrong of bodies) await refuses(wrong);
      expect(calls).toEqual([]);
    });

    const skill = { kind: 'skill', skillName: 's', files: [{ path: 'SKILL.md', content: '' }] };
    const mcp = { kind: 'mcp', serverKey: 'k', transport: 'stdio' };
    it('of a skill or an MCP server is held to its limits', async () => {
      const { host, did } = fakes();
      const file = skill.files[0];
      const wrong: unknown[] = [
        { ...skill, skillName: '' }, { ...skill, skillName: long(129) }, { ...skill, files: 'x' }, { ...skill, files: many(501, () => file) }, { ...skill, content: '' },
        ...[{ path: '' }, { path: long(513) }, { content: null }, { encoding: 'hex' }, { executable: 1 }, { mode: 1 }].map((change) => ({ ...skill, files: [{ ...file, ...change }] })),
        ...[
          { serverKey: '' }, { serverKey: long(129) }, { transport: 'pipe' }, { command: long(2049) }, { args: many(201) }, { args: [long(4097)] }, { args: [1] }, { url: long(4097) }, { envVars: many(201) }, { envVars: [long(257)] },
          { env: [] }, { env: { A: 1 } }, { env: { A: long(4097) } }, { env: { constructor: 'x' } }, { env: JSON.parse('{"__proto__":"x"}') as object }, { env: Object.fromEntries(many(201, (n) => [`K${n}`, '']) as Array<[string, string]>) }, { headers: {} },
        ].map((change) => ({ ...mcp, ...change })),
      ];
      for (const content of wrong) expect(await ask(host, 'createPart', [{ name: 'n', content }]), JSON.stringify(content).slice(0, 200)).toEqual(INVALID);
      expect(did('createPart')).toEqual([]);
      const right = [
        block, skill, mcp, { ...skill, skillName: long(128), files: many(500, () => ({ path: long(512), content: 'x', encoding: 'base64', executable: false })) }, { ...skill, files: [{ ...file, encoding: 'utf8' }] },
        { kind: 'mcp', serverKey: long(128), transport: 'http', command: long(2048), args: many(200, () => long(4096)), url: long(4096), envVars: many(200, () => long(256)), env: Object.fromEntries(many(200, (n) => [`K${n}`, long(4096)]) as Array<[string, string]>) },
        { ...mcp, transport: 'sse' },
      ];
      for (const content of right) expect((await ask(host, 'createPart', [{ name: long(200), description: long(2000), content }])).status).toBe(200);
      expect(did('createPart').map(([input]) => (input as Json).content)).toEqual(right);
    });

    const apply = (host: Host, settings: unknown) => ask(host, 'applySettings', ['p1', 'a1', { settings }]);
    const grant = { action: 'agent.message', target: { kind: 'connected' }, mode: 'ask' };
    it('of settings is held to its limits, and passed on as it was sent', async () => {
      const { host, did } = fakes();
      const texts = ['orchestrator', 'model', 'effort', 'contextWindow', 'sandbox', 'approvalPolicy', 'access', 'helperTemplateId'];
      const limits = [64, 200, 64, 512, 64, 64, 64, 128];
      const wrong: unknown[] = [
        null, { other: 1 }, ...texts.flatMap((name, n) => [{ [name]: long(limits[n] + 1) }, { [name]: 5 }]), ...['orchestrator', 'effort', 'contextWindow', 'sandbox', 'approvalPolicy', 'access'].map((name) => ({ [name]: '' })),
        { orchestrator: null }, { access: null }, { freeAgentMode: null }, { orchestration: [] }, { orchestration: { prototype: 1 } }, { idleSleep: 'soon' }, { idleSleep: NaN },
        { grants: {} }, { grants: many(201, () => grant) }, { grants: [null] }, { grants: [{ ...grant, by: 'user' }] }, { grants: [{ ...grant, mode: 'yes' }] }, { grants: [{ ...grant, action: 'agent.fly' }] }, { grants: [{ ...grant, target: 'all' }] },
        { grants: [{ action: 'agent.message', target: { kind: 'parent' }, mode: 'yes' }] }, { grants: [{ action: 'agent.message', target: null, mode: 'ask' }] }, { grants: [{ target: { kind: 'parent' }, mode: 'ask' }] },
      ];
      for (const settings of wrong) expect(await apply(host, settings), JSON.stringify(settings).slice(0, 200)).toEqual(INVALID);
      expect(did('applyManagedSettings')).toEqual([]);
      const right: Json[] = [
        {}, Object.fromEntries(texts.map((name, n) => [name, long(limits[n])])), { model: null, effort: null, contextWindow: null, sandbox: null, approvalPolicy: null, idleSleep: null, helperTemplateId: null },
        { model: '', helperTemplateId: '', idleSleep: 'never', freeAgentMode: false, orchestration: { any: { thing: 1 } } }, { idleSleep: 5, grants: many(200, () => grant) },
        // These a template never sets itself. They're dropped from it later, without a refusal.
        { grants: [{ action: 'agent.message', target: { kind: 'parent' }, mode: 'off' }, { action: 'agent.dispose', target: { kind: 'my_helpers' }, mode: 'allow' }, { action: 'agent.create', target: { kind: 'project', project: 'own' }, mode: null }, { ...grant, mode: null }] },
      ];
      for (const settings of right) expect(await apply(host, settings)).toEqual({ status: 200, body: { applied: true } });
      expect(did('applyManagedSettings').map(([, , settings]) => settings)).toEqual(right);
      expect(did('applyManagedSettings')[0].slice(0, 2)).toEqual(['/w/one', 'a1']);
    });

    it('of settings cannot take away who may view connections', async () => {
      const { host, calls } = fakes();
      const view = { action: 'connection.read', target: { kind: 'connected' } };
      expect(await apply(host, { grants: [grant, { ...view, mode: null }] })).toEqual({ status: 400, body: { error: 'invalid_body', message: expect.stringContaining('Update Clubhouse on the other computer') } });
      expect(calls).toEqual([]);
      expect((await apply(host, { grants: [{ ...view, mode: 'off' }] })).status).toBe(200);
      const parent = { action: 'agent.message', target: { kind: 'parent' }, mode: null };
      expect(await ask(host, 'createAgent', ['p1', { name: 'n', color: 'c', settings: { grants: [parent] } }])).toEqual(INVALID);
    });
  });

  it('passes on only what was sent', async () => {
    const { host, did, service } = fakes();
    await ask(host, 'updatePart', ['part-1', { expectedRevision: 3, name: undefined, description: '' }]);
    expect((await ask(host, 'updatePart', ['part-1', { expectedRevision: 3, expectedName: '', name: '' }])).status).toBe(200);
    expect(Object.entries(did('updatePart')[0][0] as object)).toEqual([['id', 'part-1'], ['expectedRevision', 3], ['description', '']]);
    await ask(host, 'forkPart', ['part-1', undefined]);
    await ask(host, 'forkPart', ['part-1', { name: 'n' }]);
    await ask(host, 'forkPart', ['part-1', { agent: { projectId: 'p2', agentId: 'a2' }, name: 'n' }]);
    expect(did('forkPart').map(([input]) => Object.entries(input as object))).toEqual([
      [['id', 'part-1']], [['id', 'part-1'], ['name', 'n']], [['id', 'part-1'], ['agent', { projectPath: '/w/two/', agentId: 'a2' }], ['name', 'n']],
    ]);
    await ask(host, 'deletePart', ['part-1', { expectedRevision: 1, mode: 'remove' }]);
    expect(did('deletePart')[0][0]).toEqual({ id: 'part-1', expectedRevision: 1, mode: 'remove' });
    await ask(host, 'restorePartRevision', ['part-1', { revision: 1, expectedRevision: 2 }]);
    expect(did('restorePartRevision')[0][0]).toEqual({ id: 'part-1', revision: 1, expectedRevision: 2 });
    await ask(host, 'deleteTemplate', ['part-1', {}]);
    expect(did('deleteTemplate')[0][0]).toBe('part-1');
    await ask(host, 'templateFromAgent', ['p1', 'a1', { name: 'n' }]);
    await ask(host, 'templateFromAgent', ['p1', 'a1', { name: 'n', description: 'd' }]);
    expect(did('templateFromAgent').map((args) => args.slice(0, 4))).toEqual([['/w/one', 'a1', 'n', ''], ['/w/one', 'a1', 'n', 'd']]);
    await ask(host, 'convertAgent', ['p1', 'a1', { keep: false, templateId: 't-1' }]);
    expect(did('withSwitchLock')[0][0]).toBe('a1');
    expect(did('convertToManaged')[0].slice(0, 3)).toEqual(['/w/one', 'a1', { keep: false, templateId: 't-1' }]);
    await ask(host, 'unmanageAgent', ['p1', 'a1', { token: 't', restoreMcp: false }]);
    expect(did('switchPlain')[0].slice(0, 3)).toEqual(['/w/one', 'a1', { token: 't', restoreMcp: false }]);
    await ask(host, 'removePersonaCopies', ['p1', 'a1', { id: 'part-1', expectedRevision: 1, expectedRemoved: 2 }]);
    expect(did('removePersonaCopies')[0][0]).toEqual({ projectPath: '/w/one', agentId: 'a1', id: 'part-1', expectedRevision: 1, expectedRemoved: 2 });
    await ask(host, 'reviewProjectPart', ['p1', { key: 'k' }]);
    expect(did('reviewProjectPart')).toEqual([[service, '/w/one', 'k']]);
    await ask(host, 'addProjectPart', ['p1', { key: 'k', hash: 'h', choice: { mode: 'reuse', partId: 'part-1' } }]);
    await ask(host, 'addProjectPart', ['p1', { key: 'k', hash: 'h', choice: { mode: 'copy', name: '' } }]);
    expect(did('addProjectPart').map((args) => args.slice(0, 5))).toEqual([{ mode: 'reuse', partId: 'part-1' }, { mode: 'copy', name: '' }].map((picked) => [service, '/w/one', 'k', 'h', picked]));
    await ask(host, 'updateProjectPart', ['p1', 'part-1', { expectedRevision: 0, hash: 'h' }]);
    expect(did('updateProjectPart')[0].slice(0, 5)).toEqual([service, '/w/one', 'part-1', 0, 'h']);
    await ask(host, 'keepProjectPart', ['p1', 'part-1', { hash: 'h' }]);
    expect(did('keepProjectPart')[0].slice(0, 4)).toEqual([service, '/w/one', 'part-1', 'h']);
    await ask(host, 'reviewProjectTemplate', ['p1', { key: 'k', approvePermissions: false }]);
    expect(did('reviewProjectTemplate')).toEqual([[service, '/w/one', 'k', false]]);
    await ask(host, 'addProjectTemplate', ['p1', { key: 'k', hash: 'h', choice: { name: '', approvePermissions: false } }]);
    expect(did('addProjectTemplate')[0].slice(0, 5)).toEqual([service, '/w/one', 'k', 'h', { name: '', approvePermissions: false }]);
    await ask(host, 'keepProjectTemplate', ['p1', 'part-1', { hash: 'h' }]);
    expect(did('keepProjectTemplate')[0].slice(0, 4)).toEqual([service, '/w/one', 'part-1', 'h']);
  });

  it('updates the agents of a template by their projects, and says which it could not', async () => {
    const { host, did, service } = fakes({ updateProjectTemplate: async () => ({ failed: [{ agentId: 'a2', message: 'No room in /Users/someone/repo', path: '/w/two' }] }) });
    const update = (targets: unknown[]) => ask(host, 'updateProjectTemplate', ['p1', 'part-1', { hash: 'h', choice: { approvePermissions: false, targets } }]);
    const reply = await update([target, { projectId: 'p1', agentId: 'a1' }]);
    expect(reply).toEqual({ status: 200, body: { failed: [{ agentId: 'a2', message: expect.stringMatching(/^No room in /) }] } });
    expect(JSON.stringify(reply)).not.toContain('/Users/someone');
    expect(did('updateProjectTemplate')[0].slice(0, 5)).toEqual([service, '/w/one', 'part-1', 'h', { approvePermissions: false, targets: [{ projectPath: '/w/two/', agentId: 'a2' }, { projectPath: '/w/one', agentId: 'a1' }] }]);
    expect(await update([target, { projectId: 'p9', agentId: 'a1' }])).toEqual(noSuch('project'));
    expect(did('updateProjectTemplate')).toHaveLength(1);
    expect((await update(many(500, () => target))).status).toBe(200);
  });

  it('tells every window about Clubhouse features once they are set, also after access ended', async () => {
    let still = true;
    const set = fakes({ setClubhouseFeatures: async () => { still = false; } });
    expect(await ask(set.host, 'setClubhouseFeatures', ['p1', 'a1', { on: false }], () => still)).toEqual(COMMITTED);
    expect(set.calls.map(([name]) => name).slice(-2)).toEqual(['setClubhouseFeatures', 'broadcastManagedChanged']);
    expect(set.did('setClubhouseFeatures')[0].slice(0, 3)).toEqual(['/w/one', 'a1', false]);
    const fails = async (error: unknown) => {
      const { host, did } = fakes({ setClubhouseFeatures: async () => { throw error; } });
      const reply = await ask(host, 'setClubhouseFeatures', ['p1', 'a1', { on: false }]);
      expect(did('broadcastManagedChanged')).toEqual([]);
      return reply;
    };
    expect(await fails(new AgentNotFoundError())).toEqual(noSuch('agent'));
    const managed = await fails(Object.assign(new ManagedAgentClubhouseFeaturesError(), { message: 'Set by /Users/someone/repo' }));
    expect(managed).toEqual({ status: 400, body: { error: 'invalid', message: expect.stringMatching(/^Set by (?!.*someone)/) } });
  });

  it('refuses an answer that is too large, though it was made', async () => {
    const { host } = fakes({ createPart: async () => ({ ...part, name: long(2_200_000) }), reviewProjectPart: async () => ({ key: long(2_200_000) }) });
    for (const [route, args] of [['createPart', [{ name: 'n', content: block }]], ['reviewProjectPart', ['p1', { key: 'k' }]]] as const) {
      expect((await ask(host, route, [...args])).status).toBe(413);
    }
  });

  describe('a new agent', () => {
    const body = { name: 'n', color: 'red', creationRequestId: 'r1' };
    const agent = (id: string) => ({ status: 200, body: { agent: { id, name: 'New' } } });
    /** A host whose agents are numbered. `during` runs while one is being made. */
    const start = (during: (args: unknown[]) => unknown = () => {}, now?: () => number) => {
      let count = 0;
      const { host, did } = fakes({
        createManagedAgent: async (...args: unknown[]) => {
          const id = `n${count += 1}`;
          await during(args);
          return { id, name: 'New', worktreePath: '/secret' };
        },
      }, now);
      const create = (sent: Json = body, { authorized = yes, peer = 'peer', project = 'p1' } = {}) => host.createAgent(project, sent, authorized, peer);
      return { create, runs: () => did('createManagedAgent') };
    };

    it('is made once, however often one request arrives', async () => {
      let release = (): void => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const { create, runs } = start(() => gate);
      const both = [create(), create({ creationRequestId: 'r1', color: 'red', name: 'n' })];
      release();
      expect(await Promise.all(both)).toEqual([agent('n1'), agent('n1')]);
      expect(await create()).toEqual(agent('n1'));
      expect(await create({ ...body, name: 'other' })).toEqual({ status: 409, body: { error: 'creation_request_conflict' } });
      expect(runs()).toHaveLength(1);
      expect(runs()[0].slice(0, 3)).toEqual(['/w/one', body, { ready: true }]);
    });

    it('is not begun once access ended while it was prepared', async () => {
      let still = true;
      const { host, did } = fakes({ prepareManagedAgentCreation: async () => { still = false; } });
      expect(await host.createAgent('p1', body, () => still)).toEqual(REVOKED);
      expect(did('createManagedAgent')).toEqual([]);
    });

    it('can start with as many parts as an agent holds, each once', async () => {
      const { create, runs } = start();
      const blocks = many(MANAGED_SETUP_MAX_PARTS - 2, (n) => `b${n}`);
      expect(await create({ ...body, setup: { blocks: [...blocks, 'b0'], skills: ['s'], mcps: ['m'], templateId: 't-1' } })).toEqual(agent('n1'));
      expect(runs()[0][1]).toEqual({ ...body, setup: { blocks, skills: ['s'], mcps: ['m'], templateId: 't-1' } });
    });

    it('is another one for another request, computer or project, or without a request id', async () => {
      const { create, runs } = start();
      await create();
      expect(await create({ ...body, creationRequestId: 'r2' })).toEqual(agent('n2'));
      expect(await create(body, { peer: 'other' })).toEqual(agent('n3'));
      expect(await create(body, { project: 'p2' })).toEqual(agent('n4'));
      const { creationRequestId: _id, ...unnamed } = body;
      expect([await create(unnamed), await create(unnamed)]).toEqual([agent('n5'), agent('n6')]);
      expect(runs()).toHaveLength(6);
    });

    it('is remembered for ten minutes, among the last 64', async () => {
      let clock = 1_000;
      const { create } = start(undefined, () => clock);
      await create();
      clock += 10 * 60 * 1000 - 1;
      expect(await create()).toEqual(agent('n1'));
      clock += 1;
      expect(await create()).toEqual(agent('n2'));
      for (let n = 0; n < 63; n += 1) await create({ ...body, creationRequestId: `other-${n}` });
      expect(await create()).toEqual(agent('n2'));
      await create({ ...body, creationRequestId: 'one-more' });
      expect(await create()).toEqual(agent('n67'));
    });

    it('can be asked for again after it failed, and everyone who waited hears why', async () => {
      let fails = true;
      const { create, runs } = start(() => { if (fails) throw Object.assign(new Error('name_taken'), { isManagedError: true, code: 'name_taken' }); });
      const taken = { status: 409, body: { error: 'name_taken' } };
      expect(await Promise.all([create(), create()])).toEqual([taken, taken]);
      expect(runs()).toHaveLength(1);
      fails = false;
      expect(await create()).toEqual(agent('n2'));
    });

    it('tells one who waited and lost access whether it was made', async () => {
      const invalid = { status: 400, body: { error: 'invalid' } };
      for (const [saves, fails, replies] of [[true, false, [agent('n1'), COMMITTED]], [true, true, [invalid, COMMITTED]], [false, true, [invalid, REVOKED]]] as const) {
        let still = true;
        const { create } = start((args) => {
          if (saves) madeIn(args)[0]();
          still = false;
          if (fails) throw Object.assign(new Error('invalid'), { isManagedError: true, code: 'invalid' });
        });
        expect(await Promise.all([create(), create(body, { authorized: () => still })])).toEqual(replies);
      }
    });
  });
});
