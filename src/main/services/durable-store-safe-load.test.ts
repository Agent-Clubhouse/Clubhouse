import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';
import { removeTestTempDirSync } from '../../../test/temp-dir';

// #6132: a store that can't read its file must not save over it, and a damaged
// file is set aside before the store starts clean.
const h = vi.hoisted(() => ({ base: '', unreadable: new Set<string>() }));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const busy = (file: unknown) => {
    if (h.unreadable.has(String(file))) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
  };
  const readFileSync = ((file: string, encoding: BufferEncoding) => {
    busy(file);
    return actual.readFileSync(file, encoding);
  }) as unknown as typeof actual.readFileSync;
  const readFile = (async (file: string, encoding: BufferEncoding) => {
    busy(file);
    return actual.promises.readFile(file, encoding);
  }) as unknown as typeof actual.promises.readFile;
  const mocked = { ...actual, readFileSync, promises: { ...actual.promises, readFile } };
  return { ...mocked, default: mocked };
});
vi.mock('./base-dir', () => ({ getBaseDirPath: () => h.base }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getAllBindings: () => [] } }));
vi.mock('./dispatcher/dispatcher-service', () => ({ isDispatcherIdentityAgentId: () => false }));
vi.mock('./dispatcher/dispatcher-channel', () => ({ CHAT_UPDATE_TAG: '[FROM:Clubhouse]', setChatDelivery: () => {} }));

import type { ChatEvent } from '../../shared/chat';
import { publishChatEvent } from './agent-runtime/chat-event-bus';
import { addCustomMarketplace, listCustomMarketplaces } from './custom-marketplace-service';
import { AgentCards, type AgentCardDeps } from './dispatcher/dispatcher-agent-cards';
import { _resetDispatcherNewsForTesting, _whenNewsSavedForTesting, createGroupChatDelivery, heldNews } from './dispatcher/dispatcher-news';
import { _resetDispatcherRequestsForTesting, _whenRequestsSavedForTesting, beginRequest, getRequests } from './dispatcher/dispatcher-requests';
import {
  _flushDispatcherUsageForTesting,
  _resetDispatcherUsageForTesting,
  _setDispatcherUsageDepsForTesting,
  getDispatcherUsageSplit,
  startDispatcherUsage,
} from './dispatcher/dispatcher-usage';
import { _setOwnerInboxDepsForTesting, enqueueForOwner, flushOwnerInbox, listPending } from './helper-ownership/owner-inbox';

h.base = fs.mkdtempSync(path.join(os.tmpdir(), 'durable-store-safe-load-'));
afterAll(() => removeTestTempDirSync(h.base));

const NOW = new Date(2026, 10, 9, 10, 0).getTime();
const DAY = '2026-11-09';

function cardDeps(file: string): AgentCardDeps {
  return {
    memoryRoot: path.join(h.base, 'memory'),
    storePath: () => file,
    activeDispatcherId: () => 'dispatcher',
    dispatcherName: () => 'Dispatcher',
    isDispatcherPath: () => false,
    listProjects: async () => [{ path: '/p' }],
    listAgents: async () => [{ id: 'durable_new', name: 'new', color: 'blue', createdAt: '2026-11-01T00:00:00.000Z' }],
    connectedIds: async () => new Set(['durable_new']),
    isWiredToDispatcher: () => false,
    send: async () => 'not_running',
    log: () => {},
  };
}

interface Store {
  name: string;
  file(): string;
  /** A valid file holding one entry called `old`. */
  saved(): string;
  /** Forget what is in memory, as a restart would. */
  restart(): Promise<void>;
  /** Add an entry called `new` and wait for any save. */
  change(): Promise<unknown>;
  /** What the file holds once the saved entry and the new one are both in it. */
  kept?: string[];
}

let cards: AgentCards;
const inBase = (name: string) => path.join(h.base, name);
const marketplaceFile = () => path.join(app.getPath('home'), '.clubhouse', 'plugin-data', '_system', 'kv', 'custom-marketplaces.json');

const stores: Store[] = [
  {
    name: 'helper owner inbox',
    file: () => inBase('helper-owner-inbox.json'),
    saved: () => JSON.stringify({ version: 1, routed: [], reported: [], pending: [{ id: 'old', ownerId: 'o', kind: 'message', text: 'old', at: NOW }] }),
    restart: async () => { await flushOwnerInbox(); _setOwnerInboxDepsForTesting(null); },
    change: async () => {
      enqueueForOwner({ id: 'new', ownerId: 'o', kind: 'message', text: 'new' });
      await flushOwnerInbox();
      expect(listPending().map((i) => i.id)).toContain('new');
    },
  },
  {
    name: 'Dispatcher requests',
    file: () => inBase('dispatcher-requests.json'),
    saved: () => JSON.stringify({ requests: [{ id: 'old', text: 'old', at: Date.now(), handedOffAt: Date.now(), status: 'done', turn: 'past', agents: [] }] }),
    restart: _resetDispatcherRequestsForTesting,
    change: async () => {
      beginRequest('new');
      await _whenRequestsSavedForTesting();
      expect(getRequests().map((r) => r.text)).toContain('new');
    },
  },
  {
    name: 'Dispatcher news',
    file: () => inBase('dispatcher-news.json'),
    saved: () => JSON.stringify({ held: [{ text: 'old', at: Date.now() }], shown: [] }),
    restart: _resetDispatcherNewsForTesting,
    change: async () => {
      await createGroupChatDelivery()({ message: 'new', kind: 'routine' });
      await _whenNewsSavedForTesting();
      expect(heldNews().map((n) => n.text)).toContain('new');
    },
  },
  {
    name: 'Dispatcher usage',
    // The saved 5, and 7 for each of the two turns.
    kept: ['"input": 19'],
    file: () => inBase('dispatcher-usage.json'),
    saved: () => JSON.stringify({ days: { [DAY]: { day: DAY, conversations: { turns: 1, input: 5 } } } }),
    restart: async () => {
      await _flushDispatcherUsageForTesting();
      _resetDispatcherUsageForTesting();
      _setDispatcherUsageDepsForTesting({ isDispatcherAgent: () => true, file: () => inBase('dispatcher-usage.json'), now: () => NOW });
    },
    change: async () => {
      startDispatcherUsage();
      // A new session each time, so the second turn isn't a repeat of the first.
      for (const [type, data] of [['session_started', { driver: 'codex_app_server', provider: 'codex-cli' }], ['turn_started', {}], ['turn_ended', { stopReason: 'end_turn', usage: { input: 7 } }]] as const) {
        publishChatEvent({ v: 1, agentId: 'a', sessionId: 's', seq: 1, ts: NOW, turnId: 't', type, data } as unknown as ChatEvent);
      }
      await _flushDispatcherUsageForTesting();
      expect(getDispatcherUsageSplit(DAY).conversations.input).toBeGreaterThanOrEqual(7);
    },
  },
  {
    name: 'agent cards',
    file: () => inBase('dispatcher-agent-cards.json'),
    saved: () => JSON.stringify({ version: 1, agents: { old: { projectPath: '/gone', page: 'old', setup: 'x', connected: false } } }),
    restart: async () => { cards = new AgentCards(cardDeps(inBase('dispatcher-agent-cards.json'))); },
    change: () => cards.sync(),
  },
  {
    name: 'custom marketplaces',
    file: marketplaceFile,
    saved: () => JSON.stringify([{ id: 'old', name: 'old', url: 'https://old.example.com/registry.json', enabled: true }]),
    restart: async () => {},
    change: () => addCustomMarketplace({ name: 'new', url: 'https://new.example.com/registry.json' })
      .catch((err: Error) => { expect(err.message).toContain('nothing was changed'); }),
  },
];

const copiesOf = (file: string) => fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(`${path.basename(file)}.corrupt-`));

describe.each(stores)('$name', (store) => {
  beforeEach(async () => {
    h.unreadable.clear();
    await store.restart();
    fs.mkdirSync(path.dirname(store.file()), { recursive: true });
    for (const copy of copiesOf(store.file())) fs.rmSync(path.join(path.dirname(store.file()), copy));
    fs.rmSync(store.file(), { force: true });
  });
  // The usage store listens for chat events once it starts; the others have nothing to stop.
  afterAll(() => {
    _resetDispatcherUsageForTesting();
    _setDispatcherUsageDepsForTesting(null);
  });

  it('leaves a file it can\'t read untouched, and keeps both once it can', async () => {
    const saved = store.saved();
    fs.writeFileSync(store.file(), saved);
    h.unreadable.add(store.file());
    await store.change();
    h.unreadable.clear();
    expect(fs.readFileSync(store.file(), 'utf-8')).toBe(saved);
    expect(copiesOf(store.file())).toEqual([]);

    await store.change();
    const after = fs.readFileSync(store.file(), 'utf-8');
    for (const text of store.kept ?? ['old', 'new']) expect(after).toContain(text);
  });

  it('sets a damaged file aside, bytes and all, before starting clean', async () => {
    fs.writeFileSync(store.file(), '{not json');
    await store.change();

    const copies = copiesOf(store.file());
    expect(copies).toHaveLength(1);
    expect(fs.readFileSync(path.join(path.dirname(store.file()), copies[0]), 'utf-8')).toBe('{not json');
    expect(() => JSON.parse(fs.readFileSync(store.file(), 'utf-8'))).not.toThrow();
  });
});

describe('custom marketplaces that can\'t be read', () => {
  it('lists none rather than failing', async () => {
    fs.mkdirSync(path.dirname(marketplaceFile()), { recursive: true });
    fs.writeFileSync(marketplaceFile(), '[]');
    h.unreadable.add(marketplaceFile());
    await expect(listCustomMarketplaces()).resolves.toEqual([]);
    h.unreadable.clear();
  });
});
