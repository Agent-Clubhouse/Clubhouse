import { beforeEach, describe, expect, it, vi } from 'vitest';
const host = vi.hoisted(() => ({ calls: [] as unknown[][], fail: null as unknown, during: () => { /* set by a test */ } }));
const answer = vi.hoisted(() => (name: string) => vi.fn(async (_deps: unknown, ...args: unknown[]) => { host.calls.push([name, ...args]); host.during(); if (host.fail) throw host.fail; return { from: name }; }));
vi.mock('./annex-durable-config', async original => ({ ...await original<object>(), readDurableConfigForRemote: answer('readDurable'), updateDurableConfigForRemote: answer('updateDurable') }));
vi.mock('./annex-agent-config-parity', async original => ({ ...await original<object>(), readMcpServersForRemote: answer('readMcp'), deleteSkillForRemote: answer('deleteSkill'), readProjectConfigBreakdownForRemote: answer('breakdown'), removePluginInjectionItemForRemote: answer('removeItem') }));
vi.mock('./annex-plugin-agent-config', async original => ({ ...await original<object>(), readPluginManagedPartsForRemote: answer('readParts'), setPluginManagedPartsForRemote: answer('setParts'), updatePluginAgentDefaultsForRemote: answer('defaults'),
  writeSourceSkillForRemote: answer('writeSkill'), deleteSourceSkillForRemote: answer('dropSkill'), writeSourceAgentTemplateForRemote: answer('writeTemplate'), deleteSourceAgentTemplateForRemote: answer('dropTemplate') }));
import { createAgentConfigRoutes, type AgentConfigRouteDeps } from './annex-agent-config-routes';
import { AgentConfigParityError } from './annex-agent-config-parity';
import { DurableConfigRouteError } from './annex-durable-config';
import type { createParityRoutes, ParityContext, ParityReads, ParityReply, ParityWrites } from './annex-parity-routes';
import { PluginAgentConfigError } from './annex-plugin-agent-config';

type Route = (url: string, params: string[], body?: unknown) => Promise<ParityReply>;
const families: (ParityReads | ParityWrites)[] = [], live = { authorized: true };
/** Stands in for the shared entry point, which has its own tests: it hands over the body and answers refusals. */
const entry = (family: ParityReads, run: (ctx: ParityContext, match: RegExpMatchArray, body: unknown) => Promise<ParityReply>): Route => async (url, params, body) => {
  try { return await run({ url } as ParityContext, ['', ...params] as unknown as RegExpMatchArray, body); }
  catch (error) { const known = family.refusal?.(error); if (!known) throw error; return { status: known.status, body: { error: known.code } }; }
};
const project = { id: 'p1', path: '/work/p1', secret: 'not passed on' };
const deps = { findProject: vi.fn(async (id: string) => id === 'p1' ? project : undefined), findAgentProject: vi.fn(async (id: string) => id === 'p1' ? project : undefined), agentChanged: vi.fn() } satisfies AgentConfigRouteDeps;
const routes = createAgentConfigRoutes({
  reads: (family: ParityReads) => { families.push(family); return (run: (ctx: ParityContext, match: RegExpMatchArray, authorized: () => boolean) => Promise<ParityReply>) => entry(family, (ctx, match) => run(ctx, match, () => live.authorized)); },
  writes: (family: ParityWrites) => { families.push(family); return (run: (ctx: ParityContext, match: RegExpMatchArray, body: unknown, authorized: () => boolean) => Promise<ParityReply>) => entry(family, (ctx, match, body) => run(ctx, match, body, () => live.authorized)); },
} as unknown as ReturnType<typeof createParityRoutes<ParityContext>>, deps) as unknown as Record<string, Route>;
const P = { id: 'p1', path: '/work/p1' };
const error = (status: number, code: string) => ({ status, body: { error: code } });

beforeEach(() => { vi.clearAllMocks(); host.calls = []; host.fail = null; host.during = () => { /* set by a test */ }; live.authorized = true; });

const EVERY: [string, string[], unknown, unknown[]][] = [
  ['readDurable', ['p1', 'a1'], undefined, ['readDurable', P, 'a1', false]], ['updateDurable', ['p1', 'a1'], { mission: 'x' }, ['updateDurable', P, 'a1', { mission: 'x' }]],
  ['readMcpServers', ['p1', 'a1'], undefined, ['readMcp', P, 'a1']], ['deleteSkill', ['p1', 'a1', 'my%20skill'], undefined, ['deleteSkill', P, 'a1', 'my skill']],
  ['readBreakdown', ['p1'], undefined, ['breakdown', P, []]], ['removeInjectedItem', ['p1'], { itemId: 'i', expectedValue: 1 }, ['removeItem', P, 'i', 1]],
  ['readPluginParts', ['p1', 'plug%2Fin'], undefined, ['readParts', P, 'plug/in']], ['setPluginParts', ['p1', 'plugin'], [1], ['setParts', P, 'plugin', [1]]], ['updatePluginDefaults', ['p1', 'plugin'], { a: 1 }, ['defaults', P, 'plugin', { a: 1 }]],
  ['writeSourceSkill', ['p1', 's'], { content: 'text' }, ['writeSkill', P, 's', 'text']], ['deleteSourceSkill', ['p1', 's'], undefined, ['dropSkill', P, 's']],
  ['writeSourceTemplate', ['p1', 't'], { content: 'text' }, ['writeTemplate', P, 't', 'text']], ['deleteSourceTemplate', ['p1', 't'], undefined, ['dropTemplate', P, 't']],
];
it('lists every route', () => { expect(EVERY.map(([name]) => name).sort()).toEqual(Object.keys(routes).sort()); });

describe.each(EVERY)('%s', (name, params, body, call) => {
  const send = (over = params, sent = body) => routes[name]('/x', over, sent);
  it('hands over the project, the names and the body it was sent', async () => {
    expect(await send()).toEqual({ status: 200, body: { from: call[0] } }); expect(host.calls).toEqual([call]);
  });
  it('touches nothing for a bad or unknown project, or once access ended', async () => {
    for (const bad of ['%E0%A4%A', '../p1', '']) expect(await send([bad, ...params.slice(1)])).toEqual(error(400, 'invalid_id'));
    expect(await send(['p2', ...params.slice(1)])).toEqual(error(404, 'project_not_found'));
    live.authorized = false; expect(await send()).toEqual(error(403, 'authorization_revoked')); expect(host.calls).toEqual([]); expect(deps.agentChanged).not.toHaveBeenCalled();
  });
  it('passes on the refusals of the modules it calls, and nothing else', async () => {
    for (const Known of [AgentConfigParityError, DurableConfigRouteError, PluginAgentConfigError]) { host.fail = new Known('not_allowed_here', 409); expect(await send()).toEqual(error(409, 'not_allowed_here')); }
    host.fail = new Error('/private/path'); await expect(send()).rejects.toBe(host.fail); expect(deps.agentChanged).not.toHaveBeenCalled();
  });
});

it('says which name was wrong', async () => {
  const bad = '%E0%A4%A';
  for (const [name, code] of [['readPluginParts', 'invalid_plugin_id'], ['setPluginParts', 'invalid_plugin_id'], ['updatePluginDefaults', 'invalid_plugin_id'], ['writeSourceSkill', 'invalid_skill_name'], ['deleteSourceSkill', 'invalid_skill_name'],
    ['writeSourceTemplate', 'invalid_template_name'], ['deleteSourceTemplate', 'invalid_template_name'], ['readDurable', 'invalid_id'], ['updateDurable', 'invalid_id'], ['readMcpServers', 'invalid_id'], ['deleteSkill', 'invalid_id']]) expect(await routes[name]('/x', ['p1', bad, 's'], { content: '' }), name).toEqual(error(400, code));
  expect(await routes.deleteSkill('/x', ['p1', 'a1', bad])).toEqual(error(400, 'invalid_skill_name')); expect(host.calls).toEqual([]);
});
it.each([['', false], ['?forLaunch=0', false], ['?forLaunch=false', false], ['?forLaunch=1', true], ['?forLaunch=true', true]])('reads a record %s for launch: %s', async (query, launch) => {
  await routes.readDurable(`/x${query}`, ['p1', 'a1']); expect(host.calls).toEqual([['readDurable', P, 'a1', launch]]);
});
it('refuses a query it does not know', async () => {
  for (const query of ['?forLaunch=yes', '?forLaunch=', '?forLaunch=1&forLaunch=1', '?other=1']) expect(await routes.readDurable(`/x${query}`, ['p1', 'a1']), query).toEqual(error(400, 'invalid_query'));
  expect(await routes.readBreakdown('/x?other=1', ['p1'])).toEqual(error(400, 'invalid_query'));
  await routes.readBreakdown('/x?knownPluginId=a&knownPluginId=b', ['p1']); expect(host.calls).toEqual([['breakdown', P, ['a', 'b']]]);
});
it('refuses a body with anything it did not ask for', async () => {
  for (const sent of [null, [], 'text', { content: 'x', path: '/etc' }] as unknown[]) for (const name of ['writeSourceSkill', 'writeSourceTemplate']) expect(await routes[name]('/x', ['p1', 's'], sent)).toEqual(error(400, 'invalid_content'));
  for (const sent of [null, [], 'text', { itemId: 'i', force: true }] as unknown[]) expect(await routes.removeInjectedItem('/x', ['p1'], sent)).toEqual(error(400, 'invalid_body')); expect(host.calls).toEqual([]);
});
it('refreshes the windows here after a saved change, even when the caller has just lost access', async () => {
  host.during = () => { live.authorized = false; }; await routes.updateDurable('/x', ['p1', 'a1'], {}); expect(deps.agentChanged).toHaveBeenCalledWith(P, 'a1'); expect(deps.findAgentProject).toHaveBeenCalledWith('p1', 'a1');
});
it('has every body required, and its own limit and codes', () => {
  expect(families.filter((family): family is ParityWrites => 'maxBytes' in family).map(({ name, body, tooLarge, malformed, guarded }) => [name, body, tooLarge, malformed, guarded])).toEqual([
    ['agent config write', 'required', 'durable_config_too_large', 'invalid_update', false], ['project config write', 'required', 'invalid_body', undefined, false], ['plugin agent config write', 'required', 'plugin_agent_config_too_large', 'invalid_plugin_agent_config', false]]);
  expect(families.every(family => family.asCaller === false)).toBe(true);
});
