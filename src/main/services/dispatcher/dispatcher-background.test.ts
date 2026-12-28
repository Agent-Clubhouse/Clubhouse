import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../base-dir', () => ({ getBaseDirPath: () => '/nonexistent-base-dir' }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../actions', () => ({
  actionsReady: () => false,
  ensureAppAction: vi.fn(),
  ensureAppSubscription: vi.fn(),
  removeAppAction: vi.fn(),
  setAppActionGate: vi.fn(),
}));
vi.mock('../clubhouse-mcp/binding-manager', () => ({ bindingManager: { getBindingsForAgent: () => [] } }));
vi.mock('./dispatcher-service', () => ({
  getDispatcherAgentId: () => null,
  getDispatcherState: () => ({ enabled: false }),
  onDispatcherChanged: () => () => undefined,
}));
vi.mock('./dispatcher-behavior', () => ({
  getDispatcherBehaviorPlan: vi.fn(),
  onDispatcherBehaviorChanged: () => () => undefined,
}));
vi.mock('./dispatcher-usage', () => ({ startDispatcherUsage: vi.fn() }));

import type { AppActionGate } from '../actions';
import { DISPATCHER_BEHAVIOR_PLANS, type DispatcherBehavior } from '../../../shared/dispatcher-behavior';
import { CHECK_IN_ACTION, CHECK_IN_TEXT, UPKEEP_IDLE_ACTION, UPKEEP_NIGHTLY_ACTION } from './dispatcher-background-plan';
import {
  _resetDispatcherBackgroundForTesting,
  _setBackgroundDepsForTesting,
  runDispatcherUpkeep,
  startDispatcherBackground,
  syncDispatcherBackground,
  upkeepReviewText,
} from './dispatcher-background';
import { MEMORY_INDEX_CAP_BYTES, renderTopicPage } from './dispatcher-memory';
import * as memoryFiles from './dispatcher-memory';
import { withMemoryReset } from './dispatcher-memory-gate';
import { captureEvents, type EventCapture } from '../../telemetry/__test-utils__/event-capture';

const DISPATCHER = 'disp-1';

interface World {
  ready: boolean;
  enabled: boolean;
  agentId: string | null;
  level: DispatcherBehavior;
  connected: number;
  /** Hidden actions that exist, by name, with what they were last set to. */
  actions: Map<string, { kind: 'action' | 'subscription'; input: unknown }>;
  writes: number;
  gates: Map<string, AppActionGate>;
  behaviorListeners: Set<() => void>;
  dispatcherListeners: Set<() => void>;
  now: number;
}

let world: World;
let tmp: string;
let memory: string;

function install(over: Parameters<typeof _setBackgroundDepsForTesting>[0] = {}): void {
  _setBackgroundDepsForTesting({
    ready: () => world.ready,
    ensureAction: (name, input) => { world.writes++; world.actions.set(name, { kind: 'action', input }); },
    ensureSubscription: (name, input) => { world.writes++; world.actions.set(name, { kind: 'subscription', input }); },
    remove: (name) => { if (world.actions.delete(name)) world.writes++; },
    setGate: (name, gate) => { if (gate) world.gates.set(name, gate); else world.gates.delete(name); },
    enabled: () => world.enabled,
    dispatcherAgentId: () => world.agentId,
    connectedAgents: () => world.connected,
    plan: () => DISPATCHER_BEHAVIOR_PLANS[world.level],
    onBehaviorChanged: (fn) => { world.behaviorListeners.add(fn); return () => world.behaviorListeners.delete(fn); },
    onDispatcherChanged: (fn) => { world.dispatcherListeners.add(fn); return () => world.dispatcherListeners.delete(fn); },
    memoryRoot: () => memory,
    stateFile: () => path.join(tmp, 'dispatcher-upkeep.json'),
    now: () => world.now,
    ...over,
  });
}

const names = () => [...world.actions.keys()].sort();
const setLevel = (level: DispatcherBehavior) => { world.level = level; for (const fn of world.behaviorListeners) fn(); };
const dispatcherChanged = () => { for (const fn of world.dispatcherListeners) fn(); };

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-background-'));
  memory = path.join(tmp, 'memory');
  world = {
    ready: true, enabled: true, agentId: DISPATCHER, level: 'standard', connected: 2,
    actions: new Map(), writes: 0, gates: new Map(), behaviorListeners: new Set(), dispatcherListeners: new Set(),
    now: new Date(2026, 10, 9, 12, 0).getTime(),
  };
  install();
});
afterEach(() => {
  vi.restoreAllMocks();
  _resetDispatcherBackgroundForTesting();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('syncing the hidden Actions with Behavior', () => {
  it('sets up the current level’s Actions at start, always turned on', () => {
    startDispatcherBackground();
    expect(names()).toEqual([CHECK_IN_ACTION, UPKEEP_IDLE_ACTION, UPKEEP_NIGHTLY_ACTION].sort());
    expect(world.actions.get(UPKEEP_IDLE_ACTION)?.kind).toBe('subscription');
    for (const a of world.actions.values()) expect(a.input).toMatchObject({ enabled: true });
  });

  it('re-syncs when the Behavior changes: Light removes the check-ins and idle upkeep', () => {
    startDispatcherBackground();
    setLevel('light');
    expect(names()).toEqual([UPKEEP_NIGHTLY_ACTION]);
    setLevel('thorough');
    expect(names()).toEqual([CHECK_IN_ACTION, UPKEEP_IDLE_ACTION, UPKEEP_NIGHTLY_ACTION].sort());
    expect(world.actions.get(UPKEEP_IDLE_ACTION)?.input).toMatchObject({ trigger: { delayMinutes: 20 } });
  });

  it('removes everything when the Dispatcher is turned off, and brings it back when it is on', () => {
    startDispatcherBackground();
    world.enabled = false;
    dispatcherChanged();
    expect(names()).toEqual([]);
    world.enabled = true;
    dispatcherChanged();
    expect(names()).toHaveLength(3);
  });

  it('a Dispatcher change that isn’t on, off or a new agent (it starting, say) changes nothing', () => {
    startDispatcherBackground();
    const writes = world.writes;
    dispatcherChanged();
    dispatcherChanged();
    expect(world.writes).toBe(writes);
  });

  it('makes nothing before Actions start or before the Dispatcher has an agent', () => {
    world.ready = false;
    expect(syncDispatcherBackground()).toEqual([]);
    world.ready = true;
    world.agentId = null;
    expect(syncDispatcherBackground()).toEqual([]);
    expect(names()).toEqual([]);
  });

  it('installs a gate for every hidden Action and removes them on stop', () => {
    const stop = startDispatcherBackground();
    expect([...world.gates.keys()].sort()).toEqual([CHECK_IN_ACTION, UPKEEP_IDLE_ACTION, UPKEEP_NIGHTLY_ACTION].sort());
    stop();
    expect(world.gates.size).toBe(0);
    setLevel('light');
    expect(names()).toHaveLength(3);
  });
});

describe('the check-in gate', () => {
  it('sends the check-in only while an agent is connected', async () => {
    startDispatcherBackground();
    const gate = world.gates.get(CHECK_IN_ACTION)!;
    expect(await gate({ actionId: 'a', name: CHECK_IN_ACTION })).toEqual({ send: CHECK_IN_TEXT });
    world.connected = 0;
    expect(await gate({ actionId: 'a', name: CHECK_IN_ACTION })).toHaveProperty('skip');
  });
});

describe('the upkeep gate', () => {
  function topic(rel: string, status: 'confirmed' | 'unconfirmed', ageMs = 0): void {
    const file = path.join(memory, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, renderTopicPage({ status, source: 'pm', body: 'x\n' }));
    const t = new Date(world.now - ageMs);
    fs.utimesSync(file, t, t);
  }

  it('asks the Dispatcher to check changed notes once, then sends nothing while nothing changes', async () => {
    fs.mkdirSync(memory, { recursive: true });
    fs.writeFileSync(path.join(memory, 'index.md'), 'Short.\n');
    topic('topics/checkout.md', 'unconfirmed', 60_000);
    topic('topics/release.md', 'confirmed', 120_000);

    const first = await runDispatcherUpkeep();
    expect('send' in first && first.send).toContain('topics/checkout.md (unconfirmed)');
    expect('send' in first && first.send).toContain('topics/release.md (confirmed)');
    expect('send' in first && first.send.indexOf('checkout')).toBeLessThan('send' in first ? first.send.indexOf('release') : 0);

    world.now += 60 * 60 * 1000;
    expect(await runDispatcherUpkeep()).toHaveProperty('skip');

    // A page edited after the last upkeep is checked at the next.
    world.now += 1000;
    topic('topics/checkout.md', 'confirmed', 0);
    const third = await runDispatcherUpkeep();
    expect('send' in third && third.send).toContain('topics/checkout.md (confirmed)');
    expect('send' in third && third.send).not.toContain('release.md');
  });

  it('sends nothing for an empty memory', async () => {
    expect(await runDispatcherUpkeep()).toHaveProperty('skip');
  });

  it('a run held by a memory reset is skipped, not failed (#6754)', async () => {
    topic('topics/checkout.md', 'unconfirmed', 60_000);
    let release!: () => void;
    const reset = withMemoryReset(() => new Promise<void>((resolve) => { release = resolve; }));
    // It reads its own state file first, then waits for the reset.
    const read = vi.spyOn(memoryFiles, 'readIfExists');
    const upkeep = runDispatcherUpkeep();
    await vi.waitFor(() => expect(read.mock.settledResults[0]?.type).toBe('fulfilled'));
    await new Promise((resolve) => { setImmediate(resolve); });
    release();
    await reset;
    expect(await upkeep).toEqual({ skip: 'Memory was just reset; nothing needed checking.' });
    expect(fs.existsSync(path.join(tmp, 'dispatcher-upkeep.json'))).toBe(false);
  });

  it('uses Updated rather than mtime to select topic reviews', async () => {
    topic('topics/old-facts.md', 'confirmed');
    topic('topics/new-facts.md', 'confirmed', 120_000);
    for (const [name, updated] of [['old-facts', world.now - 120_000], ['new-facts', world.now - 1_000]] as const) {
      const file = path.join(memory, 'topics', `${name}.md`);
      const stat = fs.statSync(file);
      fs.writeFileSync(file, renderTopicPage({ status: 'confirmed', source: 'pm', updated: new Date(updated).toISOString(), body: 'x\n' }));
      fs.utimesSync(file, stat.atime, stat.mtime);
    }
    fs.writeFileSync(path.join(tmp, 'dispatcher-upkeep.json'), JSON.stringify({ lastCheckedAt: world.now - 60_000 }));
    const result = await runDispatcherUpkeep();
    expect('send' in result && result.send).toContain('topics/new-facts.md');
    expect('send' in result && result.send).not.toContain('topics/old-facts.md');
  });

  it.each(['2099-01-01T00:00:00Z', 'garbage 1'])('reviews an unsafe Updated value once using mtime: %s', async (updated) => {
    topic('topics/unsafe-date.md', 'confirmed', 1_000);
    const file = path.join(memory, 'topics', 'unsafe-date.md');
    const stat = fs.statSync(file);
    fs.writeFileSync(file, renderTopicPage({ status: 'confirmed', source: 'pm', updated, body: 'Fact\n' }));
    fs.utimesSync(file, stat.atime, stat.mtime);
    fs.writeFileSync(path.join(tmp, 'dispatcher-upkeep.json'), JSON.stringify({ lastCheckedAt: world.now - 60_000 }));
    const result = await runDispatcherUpkeep();
    expect('send' in result && result.send).toContain('topics/unsafe-date.md');
    world.now += 60_000;
    expect(await runDispatcherUpkeep()).toHaveProperty('skip');
  });

  it('does not review a card update made through Clubhouse', async () => {
    await memoryFiles.writeAgentCard('lead', 'Owns work', memory);
    const result = await runDispatcherUpkeep();
    expect(result).toHaveProperty('skip');
    expect((await memoryFiles.readMemoryAccess(memory))['agents/lead.md'].lastWriter).toBe('clubhouse:card');
  });

  it('does not lose an unreviewed direct notes edit when a card is updated', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(world.now - 120_000));
      await memoryFiles.writeAgentCard('lead', 'Owns work', memory);
      fs.writeFileSync(path.join(tmp, 'dispatcher-upkeep.json'), JSON.stringify({ lastCheckedAt: world.now - 60_000 }));
      const file = path.join(memory, 'agents', 'lead.md');
      fs.appendFileSync(file, 'New direct notes.\n');
      vi.setSystemTime(new Date(world.now - 1_000));
      await memoryFiles.writeAgentCard('lead', 'Owns more work', memory);
      const result = await runDispatcherUpkeep();
      expect('send' in result && result.send).toContain('agents/lead.md');
      expect(fs.readFileSync(file, 'utf8')).toContain('New direct notes.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not review upkeep-only link repairs again and checkpoints completion (part of #3218)', async () => {
    topic('topics/checkout-fix.md', 'confirmed', 120_000);
    const notes = path.join(memory, 'topics', 'notes.md');
    fs.writeFileSync(notes, renderTopicPage({ status: 'unconfirmed', source: 'pm', body: 'See [fix](Checkout%20Fix.md).\n' }));
    const old = new Date(world.now - 24 * 60 * 60 * 1000);
    fs.utimesSync(notes, old, old);
    fs.writeFileSync(path.join(tmp, 'dispatcher-upkeep.json'), JSON.stringify({ lastCheckedAt: world.now - 60_000 }));
    const completedAt = world.now + 10_000;
    install({ now: vi.fn().mockReturnValueOnce(world.now).mockReturnValue(completedAt) });

    expect(await runDispatcherUpkeep()).toHaveProperty('skip');
    expect(fs.readFileSync(notes, 'utf-8')).toContain('](checkout-fix.md)');
    expect(JSON.parse(fs.readFileSync(path.join(tmp, 'dispatcher-upkeep.json'), 'utf-8'))).toEqual({ lastCheckedAt: completedAt });

    world.now = completedAt + 60_000;
    install();
    expect(await runDispatcherUpkeep()).toHaveProperty('skip');

    // An actual agent edit after the checkpoint must still be reviewed.
    world.now += 60_000;
    topic('topics/notes.md', 'confirmed');
    const next = await runDispatcherUpkeep();
    expect('send' in next && next.send).toContain('topics/notes.md (confirmed)');
    expect('send' in next && next.send).not.toContain('checkout-fix.md');
  });

  it('reviews agent edits made during upkeep before saving its completion checkpoint (part of #3218)', async () => {
    topic('topics/notes.md', 'confirmed', 120_000);
    fs.writeFileSync(path.join(tmp, 'dispatcher-upkeep.json'), JSON.stringify({ lastCheckedAt: world.now - 60_000 }));
    const startedAt = world.now;
    const now = vi.fn().mockReturnValueOnce(startedAt).mockImplementation(() => {
      world.now = startedAt + 10_000;
      topic('topics/notes.md', 'confirmed', 5_000);
      return world.now;
    });
    install({ now });
    const result = await runDispatcherUpkeep();
    expect('send' in result && result.send).toContain('topics/notes.md (confirmed)');
    install();
    expect(await runDispatcherUpkeep()).toHaveProperty('skip');
  });

  it('reviews a real agent edit made just after upkeep replaces a repaired page (part of #3218)', async () => {
    topic('topics/checkout-fix.md', 'confirmed', 120_000);
    topic('topics/notes.md', 'confirmed', 120_000);
    const notes = path.join(memory, 'topics', 'notes.md');
    fs.appendFileSync(notes, 'See [fix](Checkout%20Fix.md).\n');
    const old = new Date(world.now - 120_000);
    fs.utimesSync(notes, old, old);
    fs.writeFileSync(path.join(tmp, 'dispatcher-upkeep.json'), JSON.stringify({ lastCheckedAt: world.now - 60_000 }));
    const write = memoryFiles.memoryWrite;
    vi.spyOn(memoryFiles, 'memoryWrite').mockImplementation(async (...args) => {
      const written = await write(...args);
      if (args[0] === 'topics/notes.md') {
        fs.appendFileSync(notes, 'An agent added a new fact.\n');
        const editedAt = new Date(world.now - 1_000);
        fs.utimesSync(notes, editedAt, editedAt);
      }
      return written;
    });

    const result = await runDispatcherUpkeep();
    expect(fs.readFileSync(notes, 'utf-8')).toContain('An agent added a new fact.');
    expect('send' in result && result.send).toContain('topics/notes.md (confirmed)');
  });
});

describe('upkeep telemetry (#3052)', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  let capture: EventCapture | null = null;
  afterEach(() => { capture?.stop(); capture = null; });

  function write(rel: string, text: string, ageMs = 0): void {
    const file = path.join(memory, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    const t = new Date(world.now - ageMs);
    fs.utimesSync(file, t, t);
  }

  /** A memory whose names and text are all things telemetry must never carry. */
  function secretMemory(): string {
    const index = 'Acme secret launch: see [release](topics/acme-release.md).\n';
    write('index.md', index);
    write('topics/acme-checkout.md', renderTopicPage({ status: 'unconfirmed', source: 'pm', body: 'Acme checkout is broken for alice@example.com\nConflicting: 2026-11-09 Acme says Ships, alice@example.com says Quiet.\n' }), 60_000);
    write('topics/acme-release.md', renderTopicPage({ status: 'confirmed', source: 'pm', body: 'Ships Friday. See [gone](acme-gone.md).\n' }), 40 * DAY_MS);
    write('agents/acme-lead.md', '## Card\nOwns /Users/alice/acme\n\n## Notes\nQuiet.\n', 60_000);
    write('timeline/2026-11-09.md', '- 10:00 acme-lead pushed\n', 60_000);
    return index;
  }

  it('records what upkeep did and memory health, with counts only', async () => {
    const index = secretMemory();
    capture = captureEvents();
    const result = await runDispatcherUpkeep();
    expect(result).toHaveProperty('send');

    expect(capture.named('clubhouse.dispatcher.memory_upkeep').map((e) => e.attrs)).toEqual([{
      'clubhouse.outcome': 'ok',
      'clubhouse.dispatcher.upkeep.rolled_days': 0,
      'clubhouse.dispatcher.upkeep.rolled_weeks': 0,
      'clubhouse.dispatcher.upkeep.links_fixed': 0,
      'clubhouse.dispatcher.upkeep.pruned': 0,
      'clubhouse.dispatcher.upkeep.to_check': 3,
      'clubhouse.dispatcher.upkeep.review': true,
    }]);
    const [health] = capture.named('clubhouse.dispatcher.memory_health');
    expect(health.attrs).toMatchObject({
      'clubhouse.dispatcher.memory.pages': 5,
      'clubhouse.dispatcher.memory.topics': 2,
      'clubhouse.dispatcher.memory.agent_pages': 1,
      'clubhouse.dispatcher.memory.timeline_pages': 1,
      'clubhouse.dispatcher.memory.index_bytes': Buffer.byteLength(index),
      'clubhouse.dispatcher.memory.index_cap_bytes': MEMORY_INDEX_CAP_BYTES,
      'clubhouse.dispatcher.memory.index_over_cap': false,
      'clubhouse.dispatcher.memory.unlinked_topics': 1,
      'clubhouse.dispatcher.memory.stale_topics': 1,
      'clubhouse.dispatcher.memory.unconfirmed_topics': 1,
      'clubhouse.dispatcher.memory.conflicting_pages': 1,
      'clubhouse.dispatcher.memory.broken_links': 1,
      'clubhouse.dispatcher.memory.missing_sources': 0,
    });
    expect(health.attrs['clubhouse.dispatcher.memory.bytes']).toBeGreaterThan(Buffer.byteLength(index));

    // No page names, text, people or paths.
    expect(JSON.stringify(capture.events)).not.toMatch(/acme|alice|example\.com|\/Users|Ships|Quiet/i);
  });

  it('reports an index over its cap', async () => {
    write('index.md', 'x'.repeat(MEMORY_INDEX_CAP_BYTES + 10));
    capture = captureEvents();
    await runDispatcherUpkeep();
    expect(capture.named('clubhouse.dispatcher.memory_health')[0].attrs).toMatchObject({
      'clubhouse.dispatcher.memory.index_bytes': MEMORY_INDEX_CAP_BYTES + 10,
      'clubhouse.dispatcher.memory.index_over_cap': true,
    });
  });

  it('records a failed run as an error and still throws', async () => {
    secretMemory();
    capture = captureEvents();
    install({ stateFile: () => path.join(tmp, 'missing-dir', 'file-as-dir', 'x.json') });
    fs.mkdirSync(path.join(tmp, 'missing-dir'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'missing-dir', 'file-as-dir'), 'not a folder');
    await expect(runDispatcherUpkeep()).rejects.toThrow();
    expect(capture.named('clubhouse.dispatcher.memory_upkeep').map((e) => e.attrs['clubhouse.outcome'])).toEqual(['error']);
    expect(capture.named('clubhouse.dispatcher.memory_health')).toEqual([]);
  });

  it('records and measures nothing while telemetry is off', async () => {
    secretMemory();
    await runDispatcherUpkeep();
    capture = captureEvents();
    expect(capture.events).toEqual([]);
  });
});

describe('upkeepReviewText', () => {
  const empty = { rolledUp: { days: [], weeks: [] }, linksFixed: [], archived: [], brokenLinks: [], missingSources: [], conflictingPages: [], directEdits: [], neglectedPages: [], changed: false };

  it('surfaces conflicts even when a page has not changed', () => {
    expect(upkeepReviewText([], { ...empty, conflictingPages: ['topics/conflict.md'] })).toContain('topics/conflict.md: dated Conflicting notes');
  });

  it('caps neglected-page reviews and sends nothing when there are none', () => {
    const neglectedPages = Array.from({ length: 20 }, (_, i) => `topics/old-${i}.md`);
    const text = upkeepReviewText([], { ...empty, neglectedPages })!;
    expect(text).toContain('topics/old-14.md');
    expect(text).not.toContain('topics/old-15.md');
    expect(text).toContain('5 more');
    expect(upkeepReviewText([], empty)).toBeNull();
  });
  it('is null when nothing changed and nothing is left to fix', () => {
    expect(upkeepReviewText([], { ...empty, rolledUp: { days: ['2026-11-01'], weeks: [] }, changed: true })).toBeNull();
  });

  it('lists what Clubhouse couldn’t fix, and says what it did, in plain words', () => {
    const text = upkeepReviewText([], {
      ...empty,
      rolledUp: { days: ['2026-11-01'], weeks: [] },
      archived: ['topics/old.md'],
      brokenLinks: [{ page: 'topics/a.md', target: 'nowhere.md' }],
      missingSources: [{ page: 'topics/b.md', source: '/t/x.jsonl#L2' }],
    })!;
    expect(text).toContain('Clubhouse rolled the timeline up, moved an unconfirmed topic nothing used into memory/archive/.');
    expect(text).toContain('- topics/a.md: the link to nowhere.md goes nowhere');
    expect(text).toContain('- topics/b.md: the file it cites is gone (/t/x.jsonl#L2)');
    expect(text).toContain('don’t call tell_user');
    expect(text).not.toMatch(/—/);
  });

  it('caps a long list and counts the rest', () => {
    const pages = Array.from({ length: 20 }, (_, i) => ({ page: `topics/p${i}.md`, mtimeMs: i }));
    const text = upkeepReviewText(pages, empty)!;
    expect(text).toContain('- and 5 more');
    expect(text.match(/^- topics\//gm)).toHaveLength(15);
  });
});
