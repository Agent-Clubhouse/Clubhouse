import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';

const SELF = Array(16).fill('aa').join(':');
const FAR = Array(16).fill('bb').join(':');
const W = vi.hoisted(() => ({
  base: '', rows: {} as Record<string, unknown[]>, cleanup: undefined as undefined | ((id: string) => Promise<void>),
}));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => W.base } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./app-event-bus', () => ({ onAppEvent: () => () => {}, publishAppEvent: () => {} }));
vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherState: () => ({ config: null }), getDispatcherChatConfig: () => null }));
vi.mock('./project-store', () => {
  const list = async () => Object.keys(W.rows).map((p) => ({ path: p }));
  return { list, peekProjects: list, onProjectsChanged: () => () => {} };
});
vi.mock('./dispatcher/dispatcher-paths', () => ({ getDispatcherHelpersPath: () => '/no-dispatcher-helpers', isDispatcherPath: () => false, getDispatcherPath: () => '/no-dispatcher', getDispatcherChatPath: () => '/no-chat' }));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: SELF }) }));
vi.mock('./annex-peers', async (original) => ({
  ...await original<typeof import('./annex-peers')>(), listPeers: () => [{ fingerprint: FAR, alias: 'Far', role: 'member', kind: 'desktop' }],
}));
vi.mock('./agent-config', () => ({
  projectKey: async (p: string) => p,
  peekDurableConfigs: async (p: string) => W.rows[p] ?? [],
  peekDurableConfigsChecked: async (p: string) => ({ agents: W.rows[p] ?? [], readable: true }),
  setDeletionCleanup: (cleanup: (id: string) => Promise<void>) => { W.cleanup = cleanup; return () => { W.cleanup = undefined; }; },
  onAgentConfigChanged: () => () => {},
}));
W.base = fs.mkdtempSync(path.join(os.tmpdir(), 'disposed-connections-'));

import { activeAgentLinks } from '../../shared/connection-grants';
import { connectAcrossMachines } from './connection-grants';
import {
  getConnectionDirection, listAllConnectionDirections, removeConnectionDirections, setConnectionLink, setConnectionTools, updateAgentNetworkLinks,
} from './connection-grants-store';
import { endDisposedHelperConnections, startDisposedHelperCleanup } from './disposed-helper-cleanup';
import { setSettingsStoreAuditor } from './settings-store';

const here = (agentId: string) => ({ agentId });
const far = (agentId: string) => ({ agentId, machineId: FAR });
const maker = { agentId: 'maker', machineId: SELF };
const row = (id: string, extra: Partial<DurableAgentConfig> = {}) => ({ id, name: id, color: 'teal', ...extra });
const DISPOSED = { parentAgentId: 'lead', disposedAt: '2026-12-01T00:00:00.000Z' };
const on = (from: { agentId: string }, to: { agentId: string }) => {
  const d = getConnectionDirection(from, to);
  return !!d && (!!d.link || !!d.cardLink || activeAgentLinks(d).length > 0);
};
const saved = () => fs.readFileSync(path.join(W.base, 'connection-grants.json'), 'utf-8');

beforeEach(async () => {
  for (const d of [...listAllConnectionDirections()]) { await removeConnectionDirections(d.from.agentId); await removeConnectionDirections(d.to.agentId); }
  W.rows = { '/p': [row('lead'), row('helper'), row('other')] };
});
let stop = () => {};
afterEach(() => { stop(); stop = () => {}; });

/** `helper` linked every way there is, and `other` linked the same way beside it. */
async function connectBoth(): Promise<void> {
  for (const id of ['helper', 'other']) {
    await updateAgentNetworkLinks([{ from: here(id), to: far('made') }, { from: far('made'), to: here(id) }], maker, 'add');
    await connectAcrossMachines(id, `linked@${FAR}`, { twoWay: true });
    await setConnectionLink(here(id), here('lead'), true);
    await setConnectionTools(here('lead'), here(id), ['send_file']);
  }
}
const remoteEnds = (id: string) => ['made', 'linked'].flatMap((name) => [on(here(id), far(name)), on(far(name), here(id))]);

describe('a disposed helper’s connections (#4598)', () => {
  it('end with the disposal, in both directions, and are kept as ended for the other computer; no other agent’s change', async () => {
    stop = startDisposedHelperCleanup();
    await connectBoth();
    expect(remoteEnds('helper')).toEqual([true, true, true, true]);
    W.rows = { '/p': [row('lead'), row('helper', DISPOSED), row('other')] };
    await W.cleanup!('helper');
    expect(remoteEnds('helper')).toEqual([false, false, false, false]);
    // Saved, with when it ended: that is what tells the other computer.
    for (const [from, to] of [[here('helper'), far('made')], [far('made'), here('helper')]]) {
      expect(getConnectionDirection(from, to)?.agentLinks).toEqual([expect.objectContaining({ removedAt: expect.any(String) })]);
    }
    expect(getConnectionDirection(here('helper'), here('lead'))).toBeUndefined();
    expect(getConnectionDirection(here('lead'), here('helper'))).toBeUndefined();
    expect(remoteEnds('other')).toEqual([true, true, true, true]);
    expect(on(here('other'), here('lead'))).toBe(true);
    expect(getConnectionDirection(here('lead'), here('other'))?.disabledTools).toEqual(['send_file']);
  });

  it('are ended after a start when an earlier version left them on, once, and only for helpers that are deleted', async () => {
    await connectBoth();
    expect(await endDisposedHelperConnections()).toBe(0);
    expect(remoteEnds('helper')).toEqual([true, true, true, true]);
    W.rows = { '/p': [row('lead'), row('other')], '/q': [row('helper', DISPOSED), row('unconnected', DISPOSED)] };
    expect(await endDisposedHelperConnections()).toBe(1);
    expect(remoteEnds('helper')).toEqual([false, false, false, false]);
    expect(remoteEnds('other')).toEqual([true, true, true, true]);
    const after = saved();
    expect(await endDisposedHelperConnections()).toBe(0);
    expect(saved()).toBe(after);
  });

  it('are not touched while another project lists the same helper and it isn’t deleted there', async () => {
    await setConnectionLink(here('helper'), far('linked'), true);
    W.rows = { '/p': [row('helper', DISPOSED)], '/copy-of-p': [row('helper')] };
    expect(await endDisposedHelperConnections()).toBe(0);
    stop = startDisposedHelperCleanup();
    await W.cleanup!('helper');
    expect(on(here('helper'), far('linked'))).toBe(true);
    W.rows = { '/copy-of-p': [] };
    await W.cleanup!('helper');
    expect(on(here('helper'), far('linked'))).toBe(false);
  });

  it('between agents here go in one write, however many helpers there are', async () => {
    const helpers = Array.from({ length: 40 }, (_, i) => `gone-${i}`);
    for (const id of helpers) await setConnectionTools(here('lead'), here(id), ['send_file']);
    await setConnectionTools(here('lead'), here('other'), ['send_file']);
    W.rows = { '/p': [row('lead'), row('other'), ...helpers.map((id) => row(id, DISPOSED))] };
    const writes = vi.fn();
    setSettingsStoreAuditor(writes);
    try { expect(await endDisposedHelperConnections()).toBe(40); } finally { setSettingsStoreAuditor(null); }
    expect(writes).toHaveBeenCalledTimes(1);
    expect(listAllConnectionDirections().map((d) => d.to.agentId)).toEqual(['other']);
  });

  it('are not touched for an agent that has the same id on another computer', async () => {
    await setConnectionLink(here('other'), far('helper'), true);
    W.rows = { '/p': [row('other'), row('helper', DISPOSED)] };
    expect(await endDisposedHelperConnections()).toBe(0);
    expect(on(here('other'), far('helper'))).toBe(true);
  });

  it('are looked at two minutes after the start, unless Clubhouse stops first', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const reads = vi.spyOn(await import('./project-store'), 'list');
      await setConnectionLink(here('helper'), far('linked'), true);
      startDisposedHelperCleanup()();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(reads).not.toHaveBeenCalled();
      W.rows = { '/p': [row('helper', DISPOSED)] };
      stop = startDisposedHelperCleanup();
      await vi.advanceTimersByTimeAsync(119_000);
      expect(on(here('helper'), far('linked'))).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
    } finally { vi.useRealTimers(); }
    await vi.waitFor(() => expect(on(here('helper'), far('linked'))).toBe(false));
  });
});
