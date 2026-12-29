import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../../shared/types';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));
const stopping = vi.hoisted(() => new Set<string>());
vi.mock('../pty-manager', () => ({ isStopping: (id: string) => stopping.has(id) }));

const agents = new Map<string, DurableAgentConfig>();
vi.mock('../agent-config-queries', () => ({ getDurableConfig: vi.fn(async (_p: string, id: string) => agents.get(id) ?? null) }));
vi.mock('../helper-index', () => ({
  findParent: vi.fn(async (helperPath: string, helper: DurableAgentConfig) => {
    const config = helper.parentAgentId ? agents.get(helper.parentAgentId) : undefined;
    return config ? { projectPath: helperPath, config } : null;
  }),
}));
vi.mock('../app-event-sources', () => ({ knownAgent: (id: string) => (agents.has(id) ? { projectPath: '/p' } : undefined) }));
vi.mock('../agent-registry', () => ({ agentRegistry: { get: (id: string) => (running.has(id) ? { projectPath: '/p' } : undefined) } }));
vi.mock('../clubhouse-mcp/mcp-call-gate', () => ({ mcpCallAccess: () => 'open' }));
vi.mock('../clubhouse-mcp/grant-check', () => ({ holdsGrant: () => true }));

const running = new Set<string>();
const sent = vi.hoisted(() => ({ updates: [] as Array<{ to: string; text: string }>, dispatcher: [] as Array<{ text: string; toolName: string }> }));
vi.mock('../agent-runtime/registry', () => ({
  getAgentRuntime: (id: string) => (running.has(id) ? { kind: 'pty', isRunning: () => running.has(id), hasPendingQuestion: () => true } : undefined),
}));
vi.mock('../clubhouse-mcp/tools/helper-delivery', () => ({
  deliverHelperUpdate: vi.fn(async (to: string, text: string) => {
    if (!running.has(to)) return 'not_running';
    sent.updates.push({ to, text });
    return 'delivered';
  }),
}));
vi.mock('../clubhouse-mcp/tools/dispatcher-delivery', () => ({
  deliverToDispatcher: vi.fn(async (req: { text: string; toolName: string }) => {
    sent.dispatcher.push(req);
    return { delivered: true, woke: true };
  }),
}));
const disp = vi.hoisted(() => ({ id: 'disp' as string | null }));
vi.mock('../clubhouse-mcp/dispatcher-gate', () => ({ isDispatcherCoordinatorId: (id: string) => !!id && id === disp.id }));
vi.mock('../dispatcher/dispatcher-settings', () => ({ isDispatcherEnabled: () => !!disp.id }));
vi.mock('../dispatcher/dispatcher-service', () => ({
  getDispatcherAgentId: () => disp.id,
  isDispatcherAgentId: (id: string | null | undefined) => !!id && id === disp.id,
  isDispatcherEnabled: () => !!disp.id,
  dispatcherDisplayName: () => 'Dispatcher',
}));

import { publishAppEvent } from '../app-event-bus';
import { terminalPromptState } from '../terminal-prompt-state';
import { appLog } from '../log-service';
import { deliverHelperUpdate } from '../clubhouse-mcp/tools/helper-delivery';
import { deliverToDispatcher } from '../clubhouse-mcp/tools/dispatcher-delivery';
import { AgentStoppingError } from '../agent-runtime/agent-stopping';
import { SubmitUnconfirmedError } from '../agent-runtime/submit-unconfirmed';
import { AgentWaitingError, TypedNotSubmittedError } from '../agent-runtime/terminal-input-guard';
import {
  MAX_UNCONFIRMED_SENDS, OWNER_ASLEEP_REPORT_MS, deliverToOwner, resolveHelperOwner, startOwnerDelivery, stopOwnerDelivery,
} from './owner-delivery';
import {
  flushOwnerInbox, listPending, wasReported, _reloadOwnerInboxForTesting, _setOwnerInboxDepsForTesting,
} from './owner-inbox';

function add(config: Partial<DurableAgentConfig> & { id: string }): void {
  agents.set(config.id, { name: config.id, color: 'indigo', createdAt: '2026-12-01T00:00:00.000Z', ...config });
}

let dir: string;

beforeEach(() => {
  vi.useFakeTimers();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-delivery-'));
  _setOwnerInboxDepsForTesting({ file: () => path.join(dir, 'inbox.json'), now: () => Date.now() });
  agents.clear();
  running.clear();
  stopping.clear();
  sent.updates = [];
  sent.dispatcher = [];
  disp.id = 'disp';
  add({ id: 'lead', name: 'Lead' });
  add({ id: 'orch', name: 'Orch', parentAgentId: 'lead' });
  add({ id: 'h1', name: 'Fixer', parentAgentId: 'orch' });
  running.add('h1');
});

afterEach(async () => {
  stopOwnerDelivery();
  vi.useRealTimers();
  await flushOwnerInbox();
  _setOwnerInboxDepsForTesting(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('resolveHelperOwner', () => {
  it('is the parent, even asleep', async () => {
    expect(await resolveHelperOwner('h1')).toEqual({ ownerId: 'orch', ownerName: 'Orch' });
  });

  it('skips a disposed or skipped owner for the one above, then the Dispatcher', async () => {
    add({ id: 'orch', name: 'Orch', parentAgentId: 'lead', disposedAt: '2026-12-02T00:00:00.000Z' });
    expect(await resolveHelperOwner('h1')).toEqual({ ownerId: 'lead', ownerName: 'Lead' });
    expect(await resolveHelperOwner('h1', new Set(['lead']))).toEqual({ ownerId: 'disp', ownerName: 'Dispatcher', fallback: 'dispatcher' });
    disp.id = null;
    expect(await resolveHelperOwner('h1', new Set(['lead']))).toBeNull();
  });

  it('is nobody for an agent with no parent: project agents and the Dispatcher are unchanged', async () => {
    add({ id: 'proj' });
    expect(await resolveHelperOwner('proj')).toBeNull();
  });
});

describe('deliverToOwner', () => {
  it('delivers to a running owner now', async () => {
    running.add('orch');
    expect(await deliverToOwner('orch', { kind: 'tap', text: 'tap!', helperId: 'h1' })).toBe('delivered');
    expect(sent.updates).toEqual([{ to: 'orch', text: 'tap!' }]);
    expect(listPending()).toEqual([]);
  });

  it('keeps it for a sleeping owner without waking it, and delivers it when it wakes', async () => {
    startOwnerDelivery();
    expect(await deliverToOwner('orch', { kind: 'tap', text: 'tap!', helperId: 'h1', helperName: 'Fixer' })).toBe('queued');
    expect(await deliverToOwner('orch', { kind: 'message', text: 'report', helperId: 'h1' })).toBe('queued');
    expect(sent.updates).toEqual([]);
    expect(sent.dispatcher).toEqual([]);
    expect(listPending().map((i) => i.kind)).toEqual(['tap', 'message']);

    running.add('orch');
    publishAppEvent({ type: 'agent.awake', agentId: 'orch' });
    await vi.waitFor(() => expect(sent.updates).toHaveLength(1));
    expect(sent.updates[0].text).toContain('These 2 things were kept until you could take them, about your helpers:');
    expect(sent.updates[0].text).toContain('tap!');
    expect(sent.updates[0].text).toContain('report');
    expect(listPending()).toEqual([]);
  });

  it('keeps one tap per helper waiting: a newer tap replaces the older', async () => {
    await deliverToOwner('orch', { kind: 'tap', text: 'old', helperId: 'h1' });
    await deliverToOwner('orch', { kind: 'tap', text: 'new', helperId: 'h1' });
    expect(listPending().map((i) => i.text)).toEqual(['new']);
  });

  it('wakes the Dispatcher for its own items, as the Dispatcher', async () => {
    expect(await deliverToOwner('disp', { kind: 'tap', text: 'tap!', helperId: 'h1' })).toBe('delivered');
    expect(sent.dispatcher).toEqual([expect.objectContaining({ text: 'tap!', toolName: 'helper_owner_tap', senderId: 'disp', fromAction: true })]);
  });

  it('survives a restart: what waited is still there, and goes out on the wake', async () => {
    await deliverToOwner('orch', { kind: 'message', text: 'report', helperId: 'h1' });
    await flushOwnerInbox();
    _reloadOwnerInboxForTesting();
    expect(listPending()).toEqual([expect.objectContaining({ ownerId: 'orch', text: 'report' })]);
    startOwnerDelivery();
    running.add('orch');
    publishAppEvent({ type: 'agent.awake', agentId: 'orch' });
    await vi.waitFor(() => expect(sent.updates).toHaveLength(1));
    expect(listPending()).toEqual([]);
  });
});

describe('an item its owner may already have', () => {
  const REPEAT = 'This may repeat a message you already have.';
  const report = (text = 'report') => deliverToOwner('orch', { kind: 'message', text, helperId: 'h1' });
  const turnEnds = async () => {
    publishAppEvent({ type: 'turn.ended', agentId: 'orch', via: 'hook', outcome: 'completed' });
    await vi.advanceTimersByTimeAsync(0);
  };
  /** Sends that end with `error` instead of 'delivered', while `failing.on`. */
  const failing = { on: true, error: (): Error => new SubmitUnconfirmedError('orch'), sends: [] as string[] };
  let restore = () => {};

  beforeEach(() => {
    Object.assign(failing, { on: true, error: () => new SubmitUnconfirmedError('orch'), sends: [] });
    vi.mocked(appLog).mockClear();
    const real = vi.mocked(deliverHelperUpdate).getMockImplementation()!;
    restore = () => { vi.mocked(deliverHelperUpdate).mockImplementation(real); };
    vi.mocked(deliverHelperUpdate).mockImplementation(async (...args) => {
      failing.sends.push(args[1]);
      if (failing.on) throw failing.error();
      return real(...args);
    });
    running.add('orch');
    startOwnerDelivery();
  });
  afterEach(() => restore());

  it.each([
    ['unconfirmed', () => new SubmitUnconfirmedError('orch')],
    ['typed but not submitted', () => new TypedNotSubmittedError('orch')],
    ['cut off by a Restart', () => Object.assign(new Error('unknown'), { code: 'chat_input_outcome_unknown' })],
  ] as const)('is sent again as a possible repeat after a send that was %s, even after a restart', async (_name, error) => {
    failing.error = error;
    expect(await report()).toBe('unconfirmed');
    await flushOwnerInbox();
    _reloadOwnerInboxForTesting();
    failing.on = false;
    await turnEnds();
    expect(sent.updates).toEqual([{ to: 'orch', text: expect.stringContaining(`${REPEAT}\nreport`) }]);
    expect(listPending()).toEqual([]);
    await turnEnds();
    expect(sent.updates).toHaveLength(1);
  });

  it('carries no such line, and no limit, when nothing was typed', async () => {
    failing.error = () => new AgentWaitingError('orch');
    await report();
    for (let i = 0; i < MAX_UNCONFIRMED_SENDS + 2; i++) await turnEnds();
    failing.on = false;
    await turnEnds();
    expect(sent.updates).toHaveLength(1);
    expect(sent.updates[0].text).toContain('report');
    expect(sent.updates[0].text).not.toContain(REPEAT);
  });

  it('says why it was kept: the owner is shutting down or waits for an answer, or sending went wrong', async () => {
    vi.mocked(deliverHelperUpdate).mockResolvedValueOnce('stopping');
    expect(await report()).toBe('queued');
    vi.mocked(deliverHelperUpdate).mockRejectedValueOnce(new AgentWaitingError('orch'));
    expect(await report()).toBe('queued');
    vi.mocked(deliverHelperUpdate).mockRejectedValueOnce(new AgentStoppingError('orch'));
    expect(await report()).toBe('queued');
    vi.mocked(deliverHelperUpdate).mockRejectedValueOnce(new Error('write failed'));
    expect(await report()).toBe('failed');
    expect(listPending()).toHaveLength(4);
    expect(listPending().some((item) => item.unconfirmed)).toBe(false);
  });

  it('goes when the owner\'s prompt is dismissed, with no turn or wake', async () => {
    terminalPromptState.hookTimedOut('orch');
    failing.error = () => new AgentWaitingError('orch');
    await report();
    failing.on = false;
    terminalPromptState.clear('orch');
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.updates).toHaveLength(1);
    expect(sent.updates[0].text).not.toContain(REPEAT);
    expect(listPending()).toEqual([]);
  });

  it('marks every item of a combined send that ended unconfirmed, and not one added since', async () => {
    failing.error = () => new AgentWaitingError('orch');
    await report('one');
    await report('two');
    failing.error = () => new SubmitUnconfirmedError('orch');
    await turnEnds();
    failing.error = () => new AgentWaitingError('orch');
    await report('three');
    failing.on = false;
    await turnEnds();
    expect(sent.updates).toHaveLength(1);
    expect(sent.updates[0].text).toContain(`${REPEAT}\none\n\n${REPEAT}\ntwo\n\nthree`);
  });

  it('stops after the limit, keeps the item and logs it, then tries once per wake', async () => {
    await report();
    for (let i = 0; i < 10; i++) await turnEnds();
    expect(failing.sends).toHaveLength(MAX_UNCONFIRMED_SENDS);
    expect(listPending()).toEqual([expect.objectContaining({ text: 'report', unconfirmed: MAX_UNCONFIRMED_SENDS })]);
    expect(vi.mocked(appLog).mock.calls.filter((c) => c[2].includes('several times without confirmation'))).toHaveLength(1);

    // A newer item still goes, without the held one.
    failing.error = () => new AgentWaitingError('orch');
    await report('newer');
    failing.on = false;
    await turnEnds();
    expect(sent.updates).toHaveLength(1);
    expect(sent.updates[0].text).toContain('newer');
    expect(sent.updates[0].text).not.toContain('report');

    publishAppEvent({ type: 'agent.awake', agentId: 'orch' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.updates).toHaveLength(2);
    expect(sent.updates[1].text).toContain(`${REPEAT}\nreport`);
    expect(listPending()).toEqual([]);
  });

  it('loads and sends an item saved without the count', async () => {
    fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ version: 1, routed: [], reported: [],
      pending: [{ id: 'oi_old', ownerId: 'orch', kind: 'message', text: 'saved before', at: Date.now() }] }));
    _reloadOwnerInboxForTesting();
    failing.on = false;
    await turnEnds();
    expect(sent.updates).toHaveLength(1);
    expect(sent.updates[0].text).toContain('saved before');
    expect(sent.updates[0].text).not.toContain(REPEAT);
  });

  it('goes right after a drain that was running when its turn came, without repeating what may have landed', async () => {
    failing.error = () => new AgentWaitingError('orch');
    await report('first');
    let finish!: (error: Error) => void;
    vi.mocked(deliverHelperUpdate).mockImplementationOnce((_to, text) => { failing.sends.push(text); return new Promise((_resolve, reject) => { finish = reject; }); });
    failing.sends = [];
    await turnEnds();
    expect(failing.sends).toHaveLength(1);
    await report('second');
    failing.on = false;
    await turnEnds();
    await turnEnds();
    finish(new SubmitUnconfirmedError('orch'));
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.updates).toEqual([{ to: 'orch', text: expect.stringContaining('second') }]);
    expect(sent.updates[0].text).not.toContain('first');
    expect(listPending()).toEqual([expect.objectContaining({ text: 'first', unconfirmed: 1 })]);
  });

  it('goes without another turn when it is asked again during the second run', async () => {
    failing.error = () => new AgentWaitingError('orch');
    await report();
    failing.sends = [];
    // It takes the third: both runs before were refused, and each was asked again meanwhile.
    for (let i = 0; i < 2; i += 1) {
      vi.mocked(deliverHelperUpdate).mockImplementationOnce(async (_to, text) => {
        failing.sends.push(text);
        publishAppEvent({ type: 'turn.started', agentId: 'orch', via: 'hook' });
        throw new AgentWaitingError('orch');
      });
    }
    failing.on = false;
    await turnEnds();
    expect(failing.sends).toHaveLength(3);
    expect(sent.updates).toEqual([{ to: 'orch', text: expect.stringContaining('report') }]);
    expect(listPending()).toEqual([]);
  });

  it('stops after three tries, however often it is asked meanwhile', async () => {
    failing.error = () => new AgentWaitingError('orch');
    await report();
    failing.sends = [];
    vi.mocked(deliverHelperUpdate).mockImplementation(async (_to, text) => {
      failing.sends.push(text);
      publishAppEvent({ type: 'turn.started', agentId: 'orch', via: 'hook' });
      throw new AgentWaitingError('orch');
    });
    await turnEnds();
    expect(failing.sends).toHaveLength(3);
    expect(listPending()).toHaveLength(1);
  });

  it.each([
    ['asleep', () => { running.delete('disp'); }],
    ['being stopped', () => { stopping.add('disp'); }],
  ] as const)('does not wake a Dispatcher that was %s at its prompt', async (_name, stop) => {
    running.add('disp');
    vi.mocked(deliverHelperUpdate).mockRejectedValueOnce(new AgentWaitingError('disp'));
    terminalPromptState.hookTimedOut('disp');
    expect(await deliverToOwner('disp', { kind: 'message', text: 'report', helperId: 'h1' })).toBe('queued');
    stop();
    terminalPromptState.clear('disp');
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.dispatcher).toEqual([]);
    expect(listPending()).toHaveLength(1);

    running.add('disp');
    stopping.clear();
    publishAppEvent({ type: 'agent.awake', agentId: 'disp' });
    await vi.waitFor(() => expect(sent.dispatcher).toHaveLength(1));
    // It is checked again right before the delivery.
    const { admission } = sent.dispatcher[0] as unknown as { admission: () => boolean };
    expect(admission()).toBe(true);
    running.delete('disp');
    expect(admission()).toBe(false);
  });

  it('is marked for the Dispatcher too', async () => {
    vi.mocked(deliverToDispatcher).mockRejectedValueOnce(new SubmitUnconfirmedError('disp'));
    expect(await deliverToOwner('disp', { kind: 'message', text: 'report', helperId: 'h1' })).toBe('unconfirmed');
    running.add('disp');
    publishAppEvent({ type: 'agent.awake', agentId: 'disp' });
    await vi.waitFor(() => expect(sent.dispatcher).toHaveLength(1));
    expect(sent.dispatcher[0]).toMatchObject({ text: expect.stringContaining(`${REPEAT}\nreport`), routed: [{ fromClubhouse: true, text: REPEAT }, { fromClubhouse: true, text: 'report' }] });
  });
});

describe('an owner asleep too long', () => {
  it('tells the Dispatcher once, after 2 h, naming the owner; it never wakes the owner itself', async () => {
    startOwnerDelivery();
    await deliverToOwner('orch', { kind: 'tap', text: 'tap!', helperId: 'h1', helperName: 'Fixer' });
    await vi.advanceTimersByTimeAsync(OWNER_ASLEEP_REPORT_MS - 1);
    expect(sent.dispatcher).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(sent.dispatcher).toHaveLength(1));
    expect(sent.dispatcher[0].text).toContain('Orch (orch) has been asleep for over 2 h with 1 item waiting about its helpers (Fixer)');
    expect(sent.dispatcher[0].text).toContain('Wake it if you hold the permission, or tell the person');
    expect(wasReported('orch')).toBe(true);
    // More items and more time: still one.
    await deliverToOwner('orch', { kind: 'tap', text: 'again', helperId: 'h2', helperName: 'Other' });
    await vi.advanceTimersByTimeAsync(OWNER_ASLEEP_REPORT_MS * 3);
    expect(sent.dispatcher).toHaveLength(1);
    expect(sent.updates).toEqual([]);
  });

  it('says nothing when the owner wakes first', async () => {
    startOwnerDelivery();
    await deliverToOwner('orch', { kind: 'tap', text: 'tap!', helperId: 'h1' });
    running.add('orch');
    publishAppEvent({ type: 'agent.awake', agentId: 'orch' });
    await vi.waitFor(() => expect(sent.updates).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(OWNER_ASLEEP_REPORT_MS * 2);
    expect(sent.dispatcher).toEqual([]);
  });
});
