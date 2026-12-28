import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { Grant } from '../../shared/agent-grants';
import { CHAT_CONTRACT_VERSION, type ChatEventDraft } from '../../shared/chat';
import { localDirectionTools } from '../../shared/connection-grants';
import { assertInternalHandoffLinks } from '../../shared/handoff-links';
import type { Handoff } from '../../shared/handoffs';
import type { DurableAgentConfig } from '../../shared/types';
import {
  _resetDispatcherRequestsForTesting, beginRequest, checkRequestTimeouts, getRequest, getRequests,
  noteAgentReached, noteHandedOff, noteRequestDone, noteWorkEvent, settleRequest, workTurnMark,
} from '../services/dispatcher/dispatcher-requests';
import { HandoffService, type HandoffAuthorization } from '../services/handoff-service';
import { HandoffStore } from '../services/handoff-store';
import { addScribeNote, existingScribeNotes } from '../services/scribe/scribe-notes';
import { scribeBindings } from '../services/scribe/scribe-watch';

const host = vi.hoisted(() => ({
  directory: '',
  rows: [] as DurableAgentConfig[],
  agents: new Map<string, { projectPath: string }>(),
  grants: [] as Grant[],
}));
vi.mock('electron', () => ({ app: { getPath: () => host.directory } }));
vi.mock('../services/base-dir', () => ({ getBaseDirPath: () => host.directory }));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/agent-config', () => ({ listDurable: async () => host.rows }));
vi.mock('../services/agent-grants-service', () => ({ grantsFromFacts: () => host.grants }));
vi.mock('../services/app-event-sources', () => ({ knownAgents: () => host.agents }));
vi.mock('../services/dispatcher/dispatcher-paths', () => ({ getDispatcherHelpersPath: () => host.directory }));
vi.mock('../services/dispatcher/dispatcher-service', () => ({ getDispatcherAgentId: () => 'dispatcher', isDispatcherEnabled: () => true }));
vi.mock('../services/project-store', () => ({ list: async () => [{ id: 'checkout', path: '/checkout', name: 'Checkout' }] }));

interface Fixture<Input, Expected> {
  scenario: string;
  inputs: Input;
  expected: Expected;
}

const fixtures = JSON.parse(readFileSync('specs/fixtures/dispatcher-handoffs-and-scribe.json', 'utf8')) as {
  duplicate: Fixture<{ request: string }, { result: string }>[];
  question: Fixture<{ request: string; reply: string }, { waiting: string; complete: string }>[];
  retry: Fixture<{ request: string; steps: string[] }, { result: string; steps: string[] }>[];
  timeout: Fixture<
    { delegated: string; quiet: string; turnMinutes: number; quietMinutes: number; delegatedMinutes: number },
    { beforeQuietDeadline: string[]; early: string[]; late: string[] }
  >[];
  decisions: Fixture<{ offerAllowed: boolean; response: 'accept' | 'decline'; respondAllowed: boolean }, { state: Handoff['state'] | null }>[];
  revocation: Fixture<{ withdraw: HandoffAuthorization['action'] }, { state: string; step: string; code: string }>[];
  links: Fixture<{ links: Record<string, string> }, { error: string }>[];
  watch: Fixture<{ targets: string[]; agents: string[]; revoke: string[] }, { before: string[]; after: string[]; tools: string[] }>[];
  notes: Fixture<{ notes: string[]; credential: string }, { text: string[] }>[];
};

const time = Date.parse('2026-12-28T12:00:00.000Z');

beforeEach(() => {
  host.directory = mkdtempSync(join(tmpdir(), 'dispatcher-specs-'));
  host.agents.clear();
  host.rows = [];
  host.grants = [];
});

afterEach(async () => {
  await _resetDispatcherRequestsForTesting();
  removeTestTempDirSync(host.directory);
});

it('matches every fixture to its Dispatcher, handoff, or Scribe scenario', () => {
  for (const [file, cases] of [
    ['dispatcher-delegation', [...fixtures.duplicate, ...fixtures.question, ...fixtures.retry, ...fixtures.timeout]],
    ['handoffs-and-transfers', [...fixtures.decisions, ...fixtures.links, ...fixtures.revocation]],
    ['scribe-watch-and-reporting', [...fixtures.watch, ...fixtures.notes]],
  ] as const) {
    const titles = new Set(Array.from(readFileSync(`specs/${file}.feature`, 'utf8').matchAll(/^ {2}Scenario: (.+)$/gm), ([, title]) => title));
    for (const { scenario } of cases) expect(titles.has(scenario), scenario).toBe(true);
  }
});

function assign(request: string, delivery: 'prompt' | 'steer' = 'prompt') {
  const started = beginRequest(request, time);
  if (started.kind !== 'new') throw new Error(`Expected a new request, got ${started.kind}`);
  noteHandedOff(started.request.id, delivery, workTurnMark(), time);
  return started.request.id;
}

function recordTurn(event: Extract<ChatEventDraft, { type: 'turn_started' | 'turn_ended' }>, at = time) {
  noteWorkEvent({
    ...event, v: CHAT_CONTRACT_VERSION, agentId: 'dispatcher', sessionId: 'work-session',
    seq: event.type === 'turn_started' ? 1 : 2, ts: at,
  }, at);
}

it.each(fixtures.duplicate)('$scenario', ({ inputs, expected }) => {
  const id = assign(inputs.request);
  expect(beginRequest(inputs.request, time + 1)).toMatchObject({ kind: expected.result, request: { id } });
  expect(getRequests().map(request => request.id)).toEqual([id]);
});

it.each(fixtures.question)('$scenario', ({ inputs, expected }) => {
  const id = assign(inputs.request);
  settleRequest(id, 'needs_user', time + 1);
  expect(getRequest(id)?.status).toBe(expected.waiting);
  const continued = beginRequest(inputs.reply, time + 2, id);
  expect(continued).toMatchObject({ kind: 'again', request: { id } });
  noteHandedOff(id, 'prompt', workTurnMark(), time + 2);
  settleRequest(id, 'answer', time + 3);
  expect(getRequests()).toMatchObject([{ id, status: expected.complete }]);
});

it.each(fixtures.retry)('$scenario', ({ inputs, expected }) => {
  const id = assign(inputs.request);
  recordTurn({ type: 'turn_started', data: { trigger: 'prompt' } });
  noteRequestDone(id, inputs.steps, time);
  recordTurn({ type: 'turn_ended', data: { stopReason: 'error' } });
  expect(getRequest(id)?.status).toBe('failed');
  expect(beginRequest(inputs.request, time + 1, id)).toMatchObject({
    kind: expected.result, request: { id, done: expected.steps },
  });
});

it.each(fixtures.timeout)('$scenario', ({ inputs, expected }) => {
  const delegated = assign(inputs.delegated);
  recordTurn({ type: 'turn_started', data: { trigger: 'prompt' } });
  noteAgentReached('reviewer', time);
  const quiet = assign(inputs.quiet, 'steer');
  const turnEndedAt = time + inputs.turnMinutes * 60_000;
  recordTurn({ type: 'turn_ended', data: { stopReason: 'end_turn' } }, turnEndedAt);
  const statuses = () => [getRequest(delegated)?.status, getRequest(quiet)?.status];
  const quietDeadline = turnEndedAt + inputs.quietMinutes * 60_000;
  checkRequestTimeouts(quietDeadline - 1);
  expect(statuses()).toEqual(expected.beforeQuietDeadline);
  checkRequestTimeouts(quietDeadline);
  expect(statuses()).toEqual(expected.early);
  checkRequestTimeouts(time + inputs.delegatedMinutes * 60_000);
  expect(statuses()).toEqual(expected.late);
});

function handoff(allowed: (action: HandoffAuthorization['action']) => boolean) {
  const machine = Array(16).fill('aa').join(':');
  const sender = { machine, agentId: 'author' };
  const receiver = { machine, agentId: 'reviewer' };
  const reopen = () => new HandoffService({
    machine, store: new HandoffStore(), isDispatcher: () => false,
    authorize: async ({ action }) => allowed(action),
  });
  const service = reopen();
  return {
    service, sender, receiver, reopen,
    offer: () => service.offer({
      to: receiver, task: { title: 'Checkout review', brief: 'Review the proposed checkout change.' },
      mode: 'worktree', manifest: { fileCount: 1, totalBytes: 48, sha256: 'a'.repeat(64) },
    }, sender),
  };
}

it.each(fixtures.decisions)('$scenario', async ({ inputs, expected }) => {
  const { service, sender, receiver, reopen, offer: makeOffer } = handoff(action =>
    action === 'handoff.offer' ? inputs.offerAllowed : inputs.respondAllowed);
  const offer = makeOffer();

  if (!inputs.offerAllowed) {
    await expect(offer).rejects.toThrow('not authorized');
    expect(service.list(receiver, 'received')).toEqual([]);
    expect(expected.state).toBeNull();
    return;
  }

  const { id, version } = await offer;
  const accept = inputs.response === 'accept';
  const response = service.respond(id, receiver, accept, version, undefined, accept ? undefined : 'No room for another review.');
  if (inputs.respondAllowed) await expect(response).resolves.toMatchObject({ state: expected.state });
  else await expect(response).rejects.toThrow('not authorized');

  const reopened = reopen();
  const record = reopened.get(id, receiver);
  expect(record.state).toBe(expected.state);
  expect(record.progress).toBeUndefined();
  expect(reopened.get(id, sender)).toEqual(record);
  if (record.state === 'accepted') expect(record.acceptance?.target).toEqual(receiver);
  if (record.state === 'declined') {
    await expect(reopened.respond(id, receiver, true, record.version)).rejects.toThrow('Invalid handoff');
  }
});

it.each(fixtures.revocation)('$scenario', async ({ inputs, expected }) => {
  const authorize = vi.fn<(action: HandoffAuthorization['action']) => boolean>(() => true);
  const { service, receiver, offer } = handoff(authorize);
  const offered = await offer();
  const accepted = await service.respond(offered.id, receiver, true, offered.version);
  authorize.mockImplementation(action => action !== inputs.withdraw);

  await expect(service.advance(accepted.id, { state: 'transferring', bytesDone: 0 }, accepted.version))
    .rejects.toThrow('authorization changed');
  const record = service.get(accepted.id, receiver);
  expect(record).toMatchObject({ state: expected.state, failure: { step: expected.step, code: expected.code } });
  expect(record.result).toBeUndefined();
});

it.each(fixtures.links)('$scenario', ({ inputs, expected }) => {
  expect(() => assertInternalHandoffLinks(new Map(Object.entries(inputs.links)))).toThrow(expected.error);
});

it.each(fixtures.watch)('$scenario', async ({ inputs, expected }) => {
  const startedAt = Date.now();
  host.rows = [{
    id: 'scribe-review', name: 'Review Scribe', color: 'indigo', createdAt: new Date(startedAt).toISOString(),
    parentAgentId: 'dispatcher', controllerHelper: true, scribe: true,
    scribeRun: {
      title: 'Checkout review', brief: 'Observe review progress', startedAt, endsAt: startedAt + 60 * 60_000,
      agentIds: inputs.targets, projectIds: [], remoteAgents: [], wakeMinutes: 30,
    },
  }];
  for (const agent of inputs.agents) host.agents.set(agent, { projectPath: `/${agent}` });
  host.grants = [{ action: 'agent.read', mode: 'allow', target: { kind: 'any' } }];

  const readWatch = async () => {
    const bindings = await scribeBindings();
    for (const binding of bindings) {
      expect(binding.agentId).toBe('scribe-review');
      expect(localDirectionTools(undefined, binding.disabledTools, binding.enabledTools).allowed).toEqual(expected.tools);
    }
    return bindings.map(binding => binding.targetId).sort();
  };
  expect(await readWatch()).toEqual(expected.before);
  host.grants = inputs.agents.filter(agent => !inputs.revoke.includes(agent)).map((agent): Grant => ({
    action: 'agent.read', mode: 'allow', target: { kind: 'project', project: { path: `/${agent}` } },
  }));
  expect(await readWatch()).toEqual(expected.after);
});

it.each(fixtures.notes)('$scenario', async ({ inputs, expected }) => {
  const root = join(host.directory, 'scribe');
  for (const note of inputs.notes) await addScribeNote('scribe-review', 'Checkout review', note, root);
  const file = await existingScribeNotes('scribe-review', root);
  expect(file).not.toBeNull();
  const contents = readFileSync(file!, 'utf8');
  const entries = contents.split(/^## \d{4}-\d{2}-\d{2}T[^\n]+\n/m).slice(1);
  expect(entries).toHaveLength(expected.text.length);
  for (const [index, text] of expected.text.entries()) expect(entries[index]).toContain(text);
  expect(contents).not.toContain(inputs.credential);
});
