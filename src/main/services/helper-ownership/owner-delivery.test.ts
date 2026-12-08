import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../../shared/types';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));

const agents = new Map<string, DurableAgentConfig>();
vi.mock('../agent-config', () => ({ getDurableConfig: vi.fn(async (_p: string, id: string) => agents.get(id) ?? null) }));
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
vi.mock('../agent-runtime', () => ({
  getAgentRuntime: (id: string) => (running.has(id) ? { isRunning: () => true, hasPendingQuestion: () => true } : undefined),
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
import {
  OWNER_ASLEEP_REPORT_MS, deliverToOwner, resolveHelperOwner, startOwnerDelivery, stopOwnerDelivery,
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
    expect(await resolveHelperOwner('h1')).toEqual({ ownerId: 'lead', ownerName: 'Lead', viaChain: true });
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
    expect(sent.updates[0].text).toContain('While you were asleep, 2 things came in');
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
