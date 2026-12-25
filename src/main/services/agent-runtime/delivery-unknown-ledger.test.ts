/** The durable delivery-unknown ledger (#5187), on real files in a temp folder. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { publishDeliveryUnknown } from '../../../shared/chat';

const paths = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({ app: { getPath: () => paths.userData } }));

import {
  DELIVERY_UNKNOWN_LEDGER_MAX, DeliveryUnknownPersistError, deliveryUnknownReplayFor, persistDeliveryUnknown, readDeliveryUnknown,
  type LedgerIo, type LedgerOptions,
} from './delivery-unknown-ledger';
import * as openFile from '../../util/open-file';

vi.mock('../../util/open-file', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/open-file')>();
  return { ...actual, withOpenFile: vi.fn(actual.withOpenFile) };
});

let root = '';
let now = 100;
const AGENT = 'durable_1.agent';
const ledgerPath = () => path.join(root, 'durable_1%2Eagent.json');

/** The real file operations, with a log of each step and a way to fail one. */
function io(fail: Partial<Record<keyof LedgerIo, Error>> = {}, log: string[] = []): LedgerIo {
  const real: LedgerIo = {
    mkdir: async (dir) => { await fsp.mkdir(dir, { recursive: true }); },
    readFile: (file) => fsp.readFile(file, 'utf-8'),
    async writeDurable(file, content) {
      await fsp.writeFile(file, content.slice(0, Math.floor(content.length / 2)));
      if (fail.writeDurable) throw fail.writeDurable;
      await fsp.writeFile(file, content);
    },
    rename: (from, to) => fsp.rename(from, to),
    syncDirectory: async () => undefined,
    unlink: (file) => fsp.unlink(file),
  };
  return Object.fromEntries(Object.entries(real).map(([name, fn]) => [name, async (...args: unknown[]) => {
    log.push(name);
    if (fail[name as keyof LedgerIo] && name !== 'writeDurable') throw fail[name as keyof LedgerIo];
    return (fn as (...a: unknown[]) => Promise<unknown>)(...args);
  }])) as unknown as LedgerIo;
}
const opts = (extra: Partial<LedgerOptions> = {}): LedgerOptions => ({ root, now: () => now, io: io(), ...extra });
const mark = (messageIds: string[], extra: Partial<LedgerOptions> = {}, sessionId = 's1', attemptId?: string) =>
  persistDeliveryUnknown({ agentId: AGENT, sessionId, messageIds, ...(attemptId && { attemptId }) }, opts(extra));


beforeEach(() => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-unknown-')));
  paths.userData = path.join(base, 'userData');
  root = path.join(base, 'ledger');
  now = 100;
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(path.dirname(root), { recursive: true, force: true }); });

describe('persistDeliveryUnknown (#5187)', () => {
  it('resolves only after write, flush, rename and folder flush, with a commit naming every id', async () => {
    const log: string[] = [];
    const commit = await mark(['q1', 'q2', 'q1'], { io: io({}, log) });
    expect(commit).toEqual({ durable: true, messageIds: ['q1', 'q2'] });
    expect(log).toEqual(['mkdir', 'readFile', 'writeDurable', 'rename', 'syncDirectory']);
    expect(await readDeliveryUnknown(AGENT, opts())).toEqual([
      { messageId: 'q1', sessionId: 's1', at: 100 }, { messageId: 'q2', sessionId: 's1', at: 100 },
    ]);
    expect(fs.readdirSync(root)).toEqual(['durable_1%2Eagent.json']);
  });

  it('works with the real file operations, recursive directory creation, and folder fsync', async () => {
    const nestedRoot = path.join(root, 'nested', 'dir');
    const withOpenSpy = vi.mocked(openFile.withOpenFile);
    withOpenSpy.mockClear();
    await persistDeliveryUnknown({ agentId: AGENT, sessionId: 's1', messageIds: ['q1'], attemptId: 'att-1' }, { root: nestedRoot, now: () => 7 });
    await persistDeliveryUnknown({ agentId: AGENT, sessionId: 's1', messageIds: ['q2'], attemptId: '' }, { root: nestedRoot, now: () => 8 });
    const saved = JSON.parse(fs.readFileSync(path.join(nestedRoot, 'durable_1%2Eagent.json'), 'utf-8'));
    expect(saved).toEqual({
      version: 1,
      records: [
        { messageId: 'q1', sessionId: 's1', at: 7, attemptId: 'att-1' },
        { messageId: 'q2', sessionId: 's1', at: 8 },
      ],
    });
    expect('attemptId' in saved.records[1]).toBe(false);
    const dirSyncCalls = withOpenSpy.mock.calls.filter(([file, flags]) => file === nestedRoot && flags === 'r');
    if (process.platform !== 'win32') expect(dirSyncCalls).toHaveLength(2);
    expect(await readDeliveryUnknown(AGENT, { root: nestedRoot })).toEqual(saved.records);

    // On win32, directory fsync is skipped because folders cannot be opened for sync there.
    withOpenSpy.mockClear();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    await persistDeliveryUnknown({ agentId: AGENT, sessionId: 's1', messageIds: ['q3'] }, { root: nestedRoot, now: () => 9 });
    expect(withOpenSpy.mock.calls.filter(([file, flags]) => file === nestedRoot && flags === 'r')).toHaveLength(0);
  });

  it('uses default userData root, Date.now, and nodeIo when options are omitted', async () => {
    const before = Date.now();
    await persistDeliveryUnknown({ agentId: AGENT, sessionId: 's1', messageIds: ['q1'] });
    const after = Date.now();
    const expectedPath = path.join(paths.userData, 'agent-logs', 'chat-delivery-unknown', 'durable_1%2Eagent.json');
    expect(fs.existsSync(expectedPath)).toBe(true);
    const records = await readDeliveryUnknown(AGENT);
    expect(records).toHaveLength(1);
    expect(records[0].messageId).toBe('q1');
    expect(records[0].at).toBeGreaterThanOrEqual(before);
    expect(records[0].at).toBeLessThanOrEqual(after);
    await expect(readDeliveryUnknown(AGENT, { io: io({ readFile: Object.assign(new Error('EACCES'), { code: 'EACCES' }) }) })).rejects.toThrow('EACCES');
  });

  it('rejects when the write throws, leaving the ledger as it was and no temp file', async () => {
    await mark(['q0']);
    const before = fs.readFileSync(ledgerPath(), 'utf-8');
    const error = await mark(['q1'], { io: io({ writeDurable: new Error('ENOSPC') }) }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DeliveryUnknownPersistError);
    expect(error).toMatchObject({ step: 'write' });
    expect(fs.readFileSync(ledgerPath(), 'utf-8')).toBe(before);
    expect(fs.readdirSync(root)).toEqual(['durable_1%2Eagent.json']);
  });

  it('rejects when the rename fails, leaving the ledger as it was and no temp file', async () => {
    await mark(['q0']);
    const before = fs.readFileSync(ledgerPath(), 'utf-8');
    await expect(mark(['q1'], { io: io({ rename: new Error('EXDEV') }) })).rejects.toMatchObject({ name: 'DeliveryUnknownPersistError', step: 'rename' });
    expect(fs.readFileSync(ledgerPath(), 'utf-8')).toBe(before);
    expect(fs.readdirSync(root)).toEqual(['durable_1%2Eagent.json']);
  });

  it('a folder flush failing after the rename fails the call, though the record is visible and a restart may replay it', async () => {
    const recorded: boolean[] = [];
    const result = await publishDeliveryUnknown({
      messageIds: ['q1'],
      persist: () => mark(['q1'], { io: io({ syncDirectory: new Error('EIO') }) }),
      publish: (durable) => { recorded.push(durable); },
    });
    // Never durable without the flush: the call failed and only the unsaved unknown went out.
    expect(result.state).toBe('failed');
    expect((result as { error: unknown }).error).toMatchObject({ name: 'DeliveryUnknownPersistError', step: 'flush' });
    expect(recorded).toEqual([false]);
    // The rename happened, so the record is there; replaying it as unknown is safe (never delivered, never resent).
    expect((await readDeliveryUnknown(AGENT, opts())).map((r) => r.messageId)).toEqual(['q1']);
    expect(await deliveryUnknownReplayFor({ agentId: AGENT, sessionId: 's1' }, opts()))
      .toEqual({ queuedMessageIds: [], transition: { messageIds: ['q1'], status: 'delivery_unknown' } });
  });

  it('rejects on an unreadable or damaged ledger without overwriting it', async () => {
    await expect(mark(['q1'], { io: io({ readFile: Object.assign(new Error('EACCES'), { code: 'EACCES' }) }) })).rejects.toMatchObject({ step: 'read' });
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(ledgerPath(), '{"version":1,"rec');
    await expect(mark(['q1'])).rejects.toMatchObject({ step: 'read' });
    expect(fs.readFileSync(ledgerPath(), 'utf-8')).toBe('{"version":1,"rec');
    for (const bad of ['null', '{"version":2,"records":[]}', '{"version":1,"records":"bad"}']) {
      fs.writeFileSync(ledgerPath(), bad);
      await expect(mark(['q1'])).rejects.toMatchObject({ step: 'read', message: expect.stringContaining('Invalid delivery-unknown ledger') });
      expect(fs.readFileSync(ledgerPath(), 'utf-8')).toBe(bad);
    }
  });

  it('drops malformed record entries while preserving valid durable records on read', async () => {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(ledgerPath(), JSON.stringify({
      version: 1,
      records: [
        null,
        { messageId: 123, sessionId: 's1', at: 10 },
        { messageId: 'bad-sess', sessionId: 42, at: 10 },
        { messageId: 'bad-at-null', sessionId: 's1', at: null },
        { messageId: 'bad-at-str', sessionId: 's1', at: '10' },
        { messageId: 'ok', sessionId: 's1', at: 100 },
      ],
    }));
    expect(await readDeliveryUnknown(AGENT, opts())).toEqual([{ messageId: 'ok', sessionId: 's1', at: 100 }]);
  });

  it('a failed persist publishes nothing durable through publishDeliveryUnknown, and leaves nothing to replay', async () => {
    for (const fail of [{ writeDurable: new Error('ENOSPC') }, { rename: new Error('EXDEV') }]) {
      const publish = vi.fn();
      const result = await publishDeliveryUnknown({ messageIds: ['q1'], persist: () => mark(['q1'], { io: io(fail) }), publish });
      expect(result.state).toBe('failed');
      expect(publish.mock.calls).toEqual([[false]]);
      expect(await deliveryUnknownReplayFor({ agentId: AGENT, sessionId: 's1' }, opts())).toBeNull();
    }
    const publish = vi.fn();
    expect((await publishDeliveryUnknown({ messageIds: ['q1'], persist: () => mark(['q1']), publish })).state).toBe('durable');
    expect(publish.mock.calls).toEqual([[false], [true]]);
  });

  it('a late mark after settlement keeps the first record: nothing is overwritten', async () => {
    await mark(['q1'], {}, 's1', 'att-1');
    now = 999;
    const commit = await mark(['q1'], {}, 's2', 'att-late');
    expect(commit).toEqual({ durable: true, messageIds: ['q1'] });
    expect(await readDeliveryUnknown(AGENT, opts())).toEqual([{ messageId: 'q1', sessionId: 's1', at: 100, attemptId: 'att-1' }]);
  });

  it('keeps every record when marks overlap', async () => {
    await Promise.all(['a', 'b', 'c', 'd'].map((id) => mark([id])));
    expect((await readDeliveryUnknown(AGENT, opts())).map((r) => r.messageId).sort()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('a retry after a failed flush is durable only once a flush succeeds, even with every id already stored', async () => {
    await expect(mark(['q1', 'q2'], { io: io({ syncDirectory: new Error('EIO') }) })).rejects.toMatchObject({ step: 'flush' });
    // The ids are in the file now; a retry whose flush fails again must still fail.
    const log: string[] = [];
    await expect(mark(['q1', 'q2'], { io: io({ syncDirectory: new Error('EIO') }, log) })).rejects.toMatchObject({ step: 'flush' });
    expect(log).toEqual(['mkdir', 'readFile', 'syncDirectory']);
    await expect(mark(['q1'], { io: io({ syncDirectory: new Error('EIO') }) })).rejects.toMatchObject({ step: 'flush' });
    // The first retry whose flush succeeds is durable.
    const ok: string[] = [];
    expect(await mark(['q2', 'q1'], { io: io({}, ok) })).toEqual({ durable: true, messageIds: ['q2', 'q1'] });
    expect(ok).toEqual(['mkdir', 'readFile', 'syncDirectory']);
  });

  it('a mark overlapping one whose flush failed doesn\'t inherit its rename as durable', async () => {
    const failing = io({ syncDirectory: new Error('EIO') });
    const results = await Promise.allSettled([mark(['q1'], { io: failing }), mark(['q1'], { io: failing })]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(results.map((r) => (r as PromiseRejectedResult).reason?.step)).toEqual(['flush', 'flush']);
  });

  it('refuses a batch over the bound before writing anything: it never claims ids it didn\'t store', async () => {
    await mark(['q0']);
    const before = fs.readFileSync(ledgerPath(), 'utf-8');
    const log: string[] = [];
    const ids = Array.from({ length: DELIVERY_UNKNOWN_LEDGER_MAX + 1 }, (_, i) => `m${i}`);
    await expect(mark(ids, { io: io({}, log) })).rejects.toMatchObject({ name: 'DeliveryUnknownPersistError', step: 'bound' });
    expect(log).toEqual([]);
    expect(fs.readFileSync(ledgerPath(), 'utf-8')).toBe(before);
    // Duplicates count once: exactly the bound fits an empty ledger.
    fs.rmSync(ledgerPath());
    const full = Array.from({ length: DELIVERY_UNKNOWN_LEDGER_MAX }, (_, i) => `m${i}`);
    expect((await mark([...full, 'm0'])).messageIds).toHaveLength(DELIVERY_UNKNOWN_LEDGER_MAX);
  });

  it('never evicts: a full ledger refuses new ids, keeps and replays every earlier one, and still confirms them', async () => {
    const full = Array.from({ length: DELIVERY_UNKNOWN_LEDGER_MAX }, (_, i) => `m${i}`);
    await mark(full);
    await expect(mark(['new'])).rejects.toMatchObject({ step: 'bound' });
    await expect(mark(['m0', 'new'])).rejects.toMatchObject({ step: 'bound' });
    const records = await readDeliveryUnknown(AGENT, opts());
    expect(records).toHaveLength(DELIVERY_UNKNOWN_LEDGER_MAX);
    expect(records[0].messageId).toBe('m0');
    // The oldest durable id is still replayed as unknown (never as delivered), and a retry of stored ids is still durable.
    const replay = await deliveryUnknownReplayFor({ agentId: AGENT, sessionId: 's1' }, opts());
    expect(replay!.transition).toMatchObject({ status: 'delivery_unknown' });
    expect(replay!.transition.messageIds).toContain('m0');
    expect(await mark(['m0'])).toEqual({ durable: true, messageIds: ['m0'] });
  });
});

describe('deliveryUnknownReplayFor (#5187)', () => {
  it('after a restart re-emits the session\'s ledger ids, and only those, as durable terminal', async () => {
    await mark(['q1', 'q2']);
    await mark(['other'], {}, 's0');
    // The process "restarts": nothing is cached, everything comes from disk. q3 was only
    // ever published unsaved (durable: false), so it isn't in the ledger and isn't re-emitted.
    const replay = await deliveryUnknownReplayFor({ agentId: AGENT, sessionId: 's1', queuedMessageIds: ['q2', 'q3', 'q4'] }, opts());
    expect(replay).toEqual({ queuedMessageIds: ['q3', 'q4'], transition: { messageIds: ['q1', 'q2'], status: 'delivery_unknown' } });
    expect(replay!.transition.durable).toBeUndefined();
  });

  it('has nothing to re-emit for a session with no records', async () => {
    await mark(['q1'], {}, 's0');
    expect(await deliveryUnknownReplayFor({ agentId: AGENT, sessionId: 's1' }, opts())).toBeNull();
  });

  it('rejects when the ledger can\'t be read, rather than replaying less than it holds', async () => {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(ledgerPath(), 'not json');
    await expect(deliveryUnknownReplayFor({ agentId: AGENT, sessionId: 's1' }, opts())).rejects.toThrow();
  });
});
