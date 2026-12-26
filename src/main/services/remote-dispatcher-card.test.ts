import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { resolveAgentConfigTarget, type AgentConfigTarget } from './agent-config-reader';
import { readAgentReachForDisplay } from './agent-grants-service';
import { readAgentCardViewForDisplay } from './dispatcher/dispatcher-agent-card-source';
import { getDispatcherPath } from './dispatcher/dispatcher-paths';
import { getDispatcherAgentId } from './dispatcher/dispatcher-service';
import { readDispatcherEnablementForDisplay } from './dispatcher/dispatcher-settings';
import type { DisplayReceipt, DisplayValue } from './display-settings';
import { captureReadOnlyConfigTargetWitness } from './read-only-config-target';
import { card } from './remote-details-presentation';
import { dispatcherControllerForDisplay, readDispatcherCard } from './remote-dispatcher-card';

vi.mock('./agent-config-reader', () => ({ resolveAgentConfigTarget: vi.fn() }));
vi.mock('./agent-grants-service', () => ({ readAgentReachForDisplay: vi.fn() }));
vi.mock('./dispatcher/dispatcher-agent-card-source', () => ({ readAgentCardViewForDisplay: vi.fn() }));
vi.mock('./dispatcher/dispatcher-paths', () => ({ getDispatcherPath: vi.fn() }));
vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherAgentId: vi.fn() }));
vi.mock('./dispatcher/dispatcher-settings', () => ({ readDispatcherEnablementForDisplay: vi.fn() }));
vi.mock('./read-only-config-target', () => ({ captureReadOnlyConfigTargetWitness: vi.fn() }));

const controller: AgentConfigTarget = {
  agent: { id: 'controller', name: '  Atlas  ', color: 'blue', createdAt: '2026-01-01' },
  project: { id: DISPATCHER_PROJECT_ID, path: '/dispatcher', name: 'Dispatcher' },
};
const selected: AgentConfigTarget = {
  agent: { ...controller.agent, id: 'selected', name: 'Engineer' },
  project: { id: 'project', path: '/project', name: 'Project' },
};

describe('dispatcherControllerForDisplay', () => {
  function setup() {
    const receipts: DisplayReceipt[] = [];
    const authorized = vi.fn(() => true);
    const witness = { current: vi.fn(() => true) };
    vi.mocked(getDispatcherAgentId).mockReturnValue(controller.agent.id);
    vi.mocked(getDispatcherPath).mockReturnValue(controller.project.path);
    vi.mocked(resolveAgentConfigTarget).mockResolvedValue(controller);
    vi.mocked(captureReadOnlyConfigTargetWitness).mockReturnValue(witness);
    return { receipts, authorized, witness, read: dispatcherControllerForDisplay({ receipts, authorized }) };
  }

  it('shares one strict lookup and both receipts, including at the id length limit', async () => {
    const { receipts, read, witness } = setup();
    const id = 'a'.repeat(2048);
    const target = { ...controller, agent: { ...controller.agent, id } };
    vi.mocked(getDispatcherAgentId).mockReturnValue(id);
    vi.mocked(resolveAgentConfigTarget).mockResolvedValue(target);
    const pending = read();
    expect(read()).toBe(pending);
    await expect(pending).resolves.toBe(target);
    expect(read()).toBe(pending);
    expect(resolveAgentConfigTarget).toHaveBeenCalledExactlyOnceWith(id, undefined, { strict: true });
    expect(captureReadOnlyConfigTargetWitness).toHaveBeenCalledExactlyOnceWith(target);
    expect(receipts).toHaveLength(2);
    expect(receipts[1]).toBe(witness);
    expect(witness.current).toHaveBeenCalledOnce();
    expect(receipts[0].current()).toBe(true);
    vi.mocked(getDispatcherPath).mockReturnValue('/changed');
    expect(receipts[0].current()).toBe(false);
  });

  it.each([
    ['unauthorized', false, 'controller'], ['missing', true, null], ['empty', true, ''], ['oversized', true, 'a'.repeat(2049)],
  ] as const)('records even an %s role, without looking up an agent', async (_, allowed, id) => {
    const { receipts, authorized, read } = setup();
    authorized.mockReturnValue(allowed);
    vi.mocked(getDispatcherAgentId).mockReturnValue(id);
    await expect(read()).resolves.toBeUndefined();
    expect(resolveAgentConfigTarget).not.toHaveBeenCalled();
    expect(receipts).toHaveLength(1);
    expect(receipts[0].current()).toBe(true);
    vi.mocked(getDispatcherAgentId).mockReturnValue('replacement');
    expect(receipts[0].current()).toBe(false);
  });

  it.each(['authorization', 'id', 'folder'])('rechecks %s after resolving', async (field) => {
    const { authorized, read } = setup();
    const pending = read();
    if (field === 'authorization') authorized.mockReturnValue(false);
    if (field === 'id') vi.mocked(getDispatcherAgentId).mockReturnValue('replacement');
    if (field === 'folder') vi.mocked(getDispatcherPath).mockReturnValue('/changed');
    await expect(pending).resolves.toBeUndefined();
    expect(captureReadOnlyConfigTargetWitness).not.toHaveBeenCalled();
  });

  it.each([
    ['id', { agent: { ...controller.agent, id: 'alias' } }],
    ['project', { project: { ...controller.project, id: 'dispatcher' } }],
    ['folder', { project: { ...controller.project, path: '/dispatcher-chat' } }],
    ['disposed agent', { agent: { ...controller.agent, disposedAt: '2026-02-01' } }],
  ] as const)('does not admit a noncanonical %s', async (_, fields) => {
    const { read } = setup();
    vi.mocked(resolveAgentConfigTarget).mockResolvedValue({ ...controller, ...fields });
    await expect(read()).resolves.toBeUndefined();
    expect(captureReadOnlyConfigTargetWitness).not.toHaveBeenCalled();
  });

  it('keeps a stale witness in the receipts but withholds the target', async () => {
    const { receipts, read, witness } = setup();
    witness.current.mockReturnValue(false);
    await expect(read()).resolves.toBeUndefined();
    expect(receipts[1]).toBe(witness);
  });

  it.each(['lookup', 'witness'])('contains %s failures and memoizes the refusal', async stage => {
    const { read } = setup();
    const failure = new Error('private inventory');
    if (stage === 'lookup') vi.mocked(resolveAgentConfigTarget).mockRejectedValue(failure);
    else vi.mocked(captureReadOnlyConfigTargetWitness).mockImplementation(() => { throw failure; });
    await expect(read()).resolves.toBeUndefined();
    await expect(read()).resolves.toBeUndefined();
    expect(resolveAgentConfigTarget).toHaveBeenCalledOnce();
  });
});

const ok = <T>(value: T): DisplayValue<T> => ({ state: 'ok', inputs: [], value });
const unavailable: DisplayValue<never> = { state: 'unavailable', inputs: [] };
const metadata = 'Description fields are recorded host metadata, not evidence of provider loading or use.';
const grants = 'Permissions summarize recorded Clubhouse grants; no runtime application is inferred.';
const unknown = 'Unavailable from host metadata';
const on = { label: 'Connected', value: 'On' };

describe('readDispatcherCard', () => {
  beforeEach(() => {
    vi.mocked(readDispatcherEnablementForDisplay).mockReturnValue({ enabled: ok(true), reason: ok(null) });
    vi.mocked(readAgentCardViewForDisplay).mockResolvedValue(ok(null));
    vi.mocked(readAgentReachForDisplay).mockReturnValue(ok([]));
  });

  function setup() {
    const c = card('dispatcher', 'Initial');
    const receipts: DisplayReceipt[] = [];
    const options = { receipts, authorized: vi.fn(() => true), controller: vi.fn(async (): Promise<AgentConfigTarget | undefined> => controller) };
    const read = (connected = ok(true)) => readDispatcherCard(c, selected, connected, options);
    return { c, options, read };
  }

  it('stops at a disabled switch', async () => {
    const { c, options, read } = setup();
    vi.mocked(readDispatcherEnablementForDisplay).mockReturnValue({ enabled: ok(false), reason: ok('switch_off') });
    await read();
    expect(c).toMatchObject({ state: 'not-applicable', rows: [], notes: [] });
    expect(options.controller).not.toHaveBeenCalled();
  });

  it('retains known fields with a warning when enablement cannot be read', async () => {
    const { c, read, options } = setup();
    options.controller.mockResolvedValue({ ...controller, agent: { ...controller.agent, name: 'North\nStar' } });
    vi.mocked(readDispatcherEnablementForDisplay).mockReturnValue({ enabled: unavailable, reason: unavailable });
    await read(ok(false));
    expect(c).toMatchObject({
      title: 'North Star', state: 'error', summary: 'not connected', rows: [{ label: 'Connected', value: 'Off' }],
      notes: ['Dispatcher availability is unavailable from host metadata. Known relationship fields are shown.'],
    });
  });

  it('stops before showing the controller when authorization lapses', async () => {
    const { c, options, read } = setup();
    const pending = read();
    options.authorized.mockReturnValue(false);
    await pending;
    expect(c).toMatchObject({ title: 'Initial', summary: '', rows: [], notes: [] });
    expect(readAgentCardViewForDisplay).not.toHaveBeenCalled();
  });

  it.each([
    [ok(false), 'ok', 'not connected', 'Off'],
    [unavailable, 'error', 'Connection policy unavailable', unknown],
  ] as const)('stops before description and grants for %s', async (connected, state, summary, value) => {
    const { c, read } = setup();
    await read(connected);
    expect(c).toMatchObject({ state, title: 'Atlas', summary, rows: [{ label: 'Connected', value }] });
    expect(readAgentCardViewForDisplay).not.toHaveBeenCalled();
    expect(readAgentReachForDisplay).not.toHaveBeenCalled();
  });

  it('stops after a description read if authorization changed', async () => {
    const { c, options, read } = setup();
    vi.mocked(readAgentCardViewForDisplay).mockImplementation(async () => {
      options.authorized.mockReturnValue(false);
      return ok(null);
    });
    await read();
    expect(c.rows).toEqual([on]);
    expect(c.notes).toEqual([]);
    expect(readAgentReachForDisplay).not.toHaveBeenCalled();
  });

  it('reads the selected description and the controller grants and presents only their display fields', async () => {
    const { c, options, read } = setup();
    const initial = { ...c };
    vi.mocked(readAgentCardViewForDisplay).mockResolvedValue(ok({
      view: { state: 'ready', card: { contactWhen: 'Ask about\nbuilds', owns: 'Build tools', purpose: 'private' } },
      withheld: [], truncated: [],
    }));
    vi.mocked(readAgentReachForDisplay).mockReturnValue(ok([
      { action: 'agent.message', label: 'Message', verb: 'message it', mode: 'allow', everyAgent: true },
      { action: 'agent.wake', label: 'Wake', verb: 'wake it', mode: 'ask', everyAgent: false },
      { action: 'agent.sleep', label: 'Put to sleep', verb: 'put it to sleep', mode: 'off', everyAgent: false },
    ]));
    await read();
    expect(readDispatcherEnablementForDisplay).toHaveBeenCalledExactlyOnceWith(options);
    expect(readAgentCardViewForDisplay).toHaveBeenCalledExactlyOnceWith('selected', '/project', options);
    expect(readAgentReachForDisplay).toHaveBeenCalledExactlyOnceWith('controller', controller.agent, options);
    expect(c).toStrictEqual({
      ...initial, title: 'Atlas', summary: 'Atlas, your dispatcher', state: 'ok', notes: [metadata, grants],
      rows: [
        on, { label: 'Description', value: 'Ready' }, { label: 'When to reach it', value: 'Ask about builds' },
        { label: 'Owns', value: 'Build tools' }, { label: 'Atlas can', value: 'Message it. Asks you first to wake it.' },
        { label: 'Message', value: 'Allow · set for every agent' }, { label: 'Wake', value: 'Ask first' },
        { label: 'Put to sleep', value: 'Off' },
      ],
    });
  });

  it('falls back to Dispatcher without inferring permissions from a missing identity', async () => {
    const { c, read, options } = setup();
    options.controller.mockResolvedValue(undefined);
    await read();
    expect(c).toMatchObject({
      title: 'Dispatcher', state: 'error', summary: 'No description yet',
      notes: ['The host Dispatcher’s current identity, name and permissions are unavailable.', metadata],
      rows: [on, { label: 'Description', value: 'No description yet' }, { label: 'When to reach it', value: 'Not given' },
        { label: 'Owns', value: 'Not given' }, { label: 'Dispatcher permissions', value: unknown }],
    });
    expect(readAgentReachForDisplay).not.toHaveBeenCalled();
  });

  it.each([
    ['none', 'No description yet', true],
    ['asking', 'Asking what it does…', false],
  ] as const)('describes a %s request without inventing a card', async (state, summary, waitingToAsk) => {
    const { c, read } = setup();
    vi.mocked(readAgentCardViewForDisplay).mockResolvedValue(ok({
      view: { state, waitingToAsk, card: null }, withheld: [], truncated: [],
    }));
    await read();
    expect(c.summary).toBe(summary);
    expect(c.rows[1]).toEqual({ label: 'Description', value: summary });
    const waiting = 'The description request is recorded as waiting to be sent.';
    expect(c.notes).toEqual(waitingToAsk ? [waiting, metadata, grants] : [metadata, grants]);
  });

  it('uses field fallbacks for empty text and reports unavailable grants separately', async () => {
    const { c, read } = setup();
    vi.mocked(readAgentCardViewForDisplay).mockResolvedValue(ok({
      view: { state: 'ready', card: { contactWhen: '', owns: '' } }, withheld: [], truncated: [],
    }));
    vi.mocked(readAgentReachForDisplay).mockReturnValue(unavailable);
    await read();
    expect(c.state).toBe('error');
    expect(c.notes).toEqual([metadata]);
    expect(c.rows.slice(2)).toEqual([
      { label: 'When to reach it', value: 'Not given' }, { label: 'Owns', value: 'Not given' },
      { label: 'Dispatcher permissions', value: unknown },
    ]);
  });

  it.each([
    ['contactWhen', 'When to reach it', 'owns', 'Owns'],
    ['owns', 'Owns', 'contactWhen', 'When to reach it'],
  ] as const)('identifies %s as withheld and the other field as truncated', async (hidden, hiddenLabel, cut, cutLabel) => {
    const { c, read } = setup();
    vi.mocked(readAgentCardViewForDisplay).mockResolvedValue(ok({
      view: { state: 'ready', card: { [hidden]: 'Text withheld', [cut]: 'Partial…' } },
      withheld: [hidden], truncated: [cut],
    }));
    await read();
    expect(c.notes).toEqual([
      `Description text withheld by the conservative host display policy: ${hiddenLabel}.`,
      `Description fields truncated to the host display limit: ${cutLabel}.`, metadata, grants,
    ]);
  });

  it.each(['limit', 'unreadable'] as const)('keeps grants when description fails with %s', async reason => {
    const { c, read } = setup();
    vi.mocked(readAgentCardViewForDisplay).mockResolvedValue({ ...unavailable, reason });
    await read();
    const warning = 'The selected description exceeded the bounded host read. No complete description is inferred.';
    expect(c).toMatchObject({
      state: 'error', summary: 'connected · description unavailable', notes: reason === 'limit' ? [warning, grants] : [grants],
      rows: [on, { label: 'Description', value: unknown }, { label: 'When to reach it', value: unknown },
        { label: 'Owns', value: unknown }, { label: 'Atlas can', value: 'Nothing on this agent.' }],
    });
  });
});
