import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { RemoteDispatcherPresence } from '../../../shared/dispatcher-presence';
import { readAgentPage, remoteDispatcherPageName, writeAgentNotes } from './dispatcher-memory';
import { peerCardText, syncPeerPages, watchPeerPages } from './dispatcher-peer-pages';

interface WatcherIO {
  signal: AbortSignal;
  operations: Promise<unknown>[];
  writes: unknown[][];
}
const watcherIO = vi.hoisted(() => new Map<string, WatcherIO>());
// Observe the real operations unchanged; unrelated roots and the other cases pass straight through.
vi.mock('./dispatcher-memory', async (importOriginal) => {
  const real = await importOriginal<typeof import('./dispatcher-memory')>();
  const track = <T>(root: string | undefined, work: () => Promise<T>): Promise<T> => {
    const observed = root ? watcherIO.get(root) : undefined;
    if (!observed) return work();
    const operation = observed.signal.aborted ? Promise.reject<T>(observed.signal.reason) : work();
    observed.operations.push(operation);
    return operation;
  };
  return {
    ...real,
    readAgentPage: (...args: Parameters<typeof real.readAgentPage>) => track(args[1], () => real.readAgentPage(...args)),
    writeRemoteDispatcherCard: (...args: Parameters<typeof real.writeRemoteDispatcherCard>) => track(args[3], () => {
      watcherIO.get(args[3]!)?.writes.push(args);
      return real.writeRemoteDispatcherCard(...args);
    }),
  };
});

interface WatcherFinished { drained: boolean; failure?: { error: unknown } }
let base: string;
let root: string;
let finishPeerWatcher: (() => Promise<WatcherFinished>) | undefined;
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-pages-'));
  root = path.join(base, 'memory');
  fs.mkdirSync(root);
});
afterEach(async () => {
  const folder = base;
  const watchedRoot = root;
  const finish = finishPeerWatcher;
  finishPeerWatcher = undefined;
  if (finish) {
    const result = await finish();
    // Rejected operations may be fully drained; incomplete work must retain its folder.
    if (!result.drained) {
      if (result.failure) throw result.failure.error;
      throw new Error('Peer-page I/O did not finish before temporary-folder cleanup.');
    }
    watcherIO.delete(watchedRoot);
  }
  removeTestTempDirSync(folder);
});

const FP = 'ab:cd:ef:01:23';
const remote = (extra: Partial<RemoteDispatcherPresence> = {}): RemoteDispatcherPresence => ({
  machineId: FP, machineName: 'Desk', address: `controller@${FP}`, dispatcherName: 'Studio', label: 'Studio on Desk',
  state: 'online', link: { state: 'active' }, ...extra,
});

describe('memory pages for other computers\' Dispatchers (#3349)', () => {
  it('keys the page by a Windows-safe hash of the machine-qualified address and titles it by label', async () => {
    const name = remoteDispatcherPageName(`controller@${FP}`);
    expect(name).toMatch(/^peer-[0-9a-f]{16}$/);
    expect(remoteDispatcherPageName(`CONTROLLER@${FP.toUpperCase()}`)).toBe(name);
    expect(await syncPeerPages([remote()], root)).toBe(1);
    const text = fs.readFileSync(path.join(root, 'agents', `${name}.md`), 'utf8');
    expect(text.split('\n')[0]).toBe('# Studio on Desk');
    expect(text).toContain(`Address: controller@${FP}`);
    expect(fs.readdirSync(path.join(root, 'agents')).every((f) => !f.includes(':'))).toBe(true);
  });

  it('rewrites only when the stable facts change, keeping the Dispatcher\'s notes, and never for state alone', async () => {
    await syncPeerPages([remote()], root);
    const name = remoteDispatcherPageName(`controller@${FP}`);
    await writeAgentNotes(name, 'Prefers short requests.', root);
    expect(await syncPeerPages([remote({ state: 'working' }), remote({ machineId: 'x', address: null, label: 'Dispatcher on X' })], root)).toBe(0);
    expect(await syncPeerPages([remote({ dispatcherName: 'Atelier', label: 'Atelier on Desk' })], root)).toBe(1);
    const page = await readAgentPage(name, root);
    expect(page).toEqual({ card: peerCardText({ ...remote({ dispatcherName: 'Atelier' }), address: `controller@${FP}` }), notes: 'Prefers short requests.' });
    expect(fs.readFileSync(path.join(root, 'agents', `${name}.md`), 'utf8').split('\n')[0]).toBe('# Atelier on Desk');
    // The Dispatcher's own notes write keeps the label heading, never the hashed name.
    await writeAgentNotes(name, 'Prefers short requests. Mornings only.', root);
    expect(fs.readFileSync(path.join(root, 'agents', `${name}.md`), 'utf8').split('\n')[0]).toBe('# Atelier on Desk');
  });

  it('writes only while the Dispatcher is on, and follows presence changes', async ({ signal }) => {
    let enabled = false;
    let changed: (() => void) | undefined;
    let remotes = [remote()];
    const observed: WatcherIO = { signal, operations: [], writes: [] };
    const isEnabled = vi.fn(() => enabled && !signal.aborted);
    const peers = vi.fn(() => remotes);
    let stop = () => { changed = undefined; };
    let finishing: Promise<WatcherFinished> | undefined;
    const drain = async (): Promise<unknown[]> => {
      const failures: unknown[] = [];
      let joined = 0;
      while (joined < observed.operations.length) {
        const batch = observed.operations.slice(joined);
        joined += batch.length;
        for (const result of await Promise.allSettled(batch)) {
          if (result.status === 'rejected') failures.push(result.reason);
        }
      }
      return failures;
    };
    const finish = (): Promise<WatcherFinished> => {
      // A queued rerun must fail its enabled guard before it can touch the filesystem.
      enabled = false;
      finishing ??= (async () => {
        const failures: unknown[] = [];
        try { stop(); } catch (error) { failures.push(error); }
        try { signal.removeEventListener('abort', abort); } catch (error) { failures.push(error); }
        let drained = false;
        try {
          failures.push(...await drain());
          drained = true;
        } catch (error) { failures.push(error); }
        return { drained, ...(failures.length > 0 && { failure: { error: failures[0] } }) };
      })();
      return finishing;
    };
    const abort = () => { void finish(); };
    // Register before startup so afterEach can join even if the test deadline wins.
    watcherIO.set(root, observed);
    finishPeerWatcher = finish;
    const name = remoteDispatcherPageName(`controller@${FP}`);
    let result: WatcherFinished;
    try {
      signal.addEventListener('abort', abort, { once: true });
      signal.throwIfAborted();
      const detach = stop;
      stop = watchPeerPages({ remotes: peers, enabled: isEnabled, onChanged: (l) => { changed = l; return detach; }, root });
      expect(isEnabled).toHaveBeenCalled();
      expect(peers).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 20));
      signal.throwIfAborted();
      const disabledFailures = await drain();
      signal.throwIfAborted();
      if (disabledFailures.length > 0) throw disabledFailures[0];
      expect(observed.writes).toEqual([]);
      expect(await readAgentPage(name, root)).toBeNull();
      signal.throwIfAborted();
      enabled = true;
      remotes = [remote({ dispatcherName: 'Atelier', label: 'Atelier on Desk' })];
      expect(changed).toBeTypeOf('function');
      changed!();
      // Start the original visibility budget before joining background I/O.
      await vi.waitFor(async () => {
        signal.throwIfAborted();
        expect((await readAgentPage(name, root))?.card).toContain('Atelier is the Dispatcher on Desk');
      });
      signal.throwIfAborted();
      expect(peers).toHaveBeenCalledTimes(1);
      const failures = await drain();
      signal.throwIfAborted();
      if (failures.length > 0) throw failures[0];
      expect(observed.writes).toEqual([[`controller@${FP}`, 'Atelier on Desk', peerCardText({ ...remotes[0], address: `controller@${FP}` }), root]]);
      expect((await readAgentPage(name, root))?.card).toContain('Atelier is the Dispatcher on Desk');
      signal.throwIfAborted();
    } finally { result = await finish(); }
    // Body exceptions propagate unchanged; cleanup-only diagnostics are thrown outside finally.
    if (result.failure) throw result.failure.error;
    expect(changed).toBeUndefined();
  });
});
