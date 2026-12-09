/** The durable delivery-unknown ledger (#5187), on real files in a temp folder. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { publishDeliveryUnknown } from '../../../shared/chat';

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));

import {
  DELIVERY_UNKNOWN_LEDGER_MAX, DeliveryUnknownPersistError, deliveryUnknownReplayFor, persistDeliveryUnknown, readDeliveryUnknown,
  type LedgerIo, type LedgerOptions,
} from './delivery-unknown-ledger';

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
  root = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-unknown-'))), 'ledger');
  now = 100;
});
afterEach(() => { fs.rmSync(path.dirname(root), { recursive: true, force: true }); });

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

  it('works with the real file operations', async () => {
    await persistDeliveryUnknown({ agentId: AGENT, sessionId: 's1', messageIds: ['q1'], attemptId: 'att-1' }, { root, now: () => 7 });
    expect(JSON.parse(fs.readFileSync(ledgerPath(), 'utf-8'))).toEqual({ version: 1, records: [{ messageId: 'q1', sessionId: 's1', at: 7, attemptId: 'att-1' }] });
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

  it('keeps the newest records up to its bound', async () => {
    await mark(Array.from({ length: DELIVERY_UNKNOWN_LEDGER_MAX + 5 }, (_, i) => `m${i}`));
    const records = await readDeliveryUnknown(AGENT, opts());
    expect(records).toHaveLength(DELIVERY_UNKNOWN_LEDGER_MAX);
    expect(records[0].messageId).toBe('m5');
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
