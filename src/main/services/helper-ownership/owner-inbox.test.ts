import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as stateFiles from '../../util/state-file-backup';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import {
  _reloadOwnerInboxForTesting, _setOwnerInboxDepsForTesting, countUnconfirmed, deleteRoutedQuestion,
  enqueueForOwner, flushOwnerInbox, getRoutedQuestion, listPending, listRoutedQuestions, markReported,
  pendingForOwner, putRoutedQuestion, removePending, wasReported, type InboxItem, type RoutedQuestionRecord,
} from './owner-inbox';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));

const now = 1_800_000_000_000;
let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'owner-inbox-')));
  file = path.join(dir, 'inbox.json');
  _setOwnerInboxDepsForTesting({ file: () => file, now: () => now });
});
afterEach(async () => {
  await flushOwnerInbox();
  _setOwnerInboxDepsForTesting(null);
  vi.restoreAllMocks();
  removeTestTempDirSync(dir);
});

const question = (id: string, at = now): RoutedQuestionRecord => ({
  id, at, helperId: 'h', helperName: 'Helper', ownerId: 'a', questions: [], requestId: 'req',
});
const item = (id: string, ownerId = 'a'): InboxItem => ({ id, ownerId, text: id, kind: 'message', at: now });
const ids = (owner: string) => pendingForOwner(owner).map(i => i.id);

async function restart() {
  await flushOwnerInbox();
  _reloadOwnerInboxForTesting();
}

it('replaces only taps for the same owner and helper and evicts the oldest taps first', async () => {
  const tap = { kind: 'tap' as const, helperId: 'h' };
  enqueueForOwner({ ...item('other', 'b'), ...tap });
  enqueueForOwner({ ...item('old'), ...tap });
  enqueueForOwner({ ...item('report'), helperId: 'h' });
  enqueueForOwner({ ...item('first'), ...tap, helperId: 'another' });
  enqueueForOwner({ ...item('latest'), ...tap });
  expect(ids('a')).toEqual(['report', 'first', 'latest']);
  const messages = Array.from({ length: 47 }, (_, i) => String(i));
  for (const id of messages) enqueueForOwner(item(id));
  expect(ids('a')).toEqual(['report', 'first', 'latest', ...messages]);
  enqueueForOwner({ ...item('ask'), kind: 'question', questionId: 'q' });
  await restart();
  expect(ids('b')).toEqual(['other']);
  expect(ids('a')).toEqual(['report', 'latest', ...messages, 'ask']);
});

it('persists unconfirmed attempts and clears reporting only after the last acknowledgement', async () => {
  enqueueForOwner(item('one'));
  enqueueForOwner(item('two'));
  enqueueForOwner(item('three', 'b'));
  markReported('a');
  markReported('b');
  await restart();
  expect(wasReported('a')).toBe(true);
  expect(countUnconfirmed(['one', 'one', 'unknown'])).toEqual([{ ...item('one'), unconfirmed: 1 }]);
  expect(countUnconfirmed(['one'])).toEqual([{ ...item('one'), unconfirmed: 2 }]);
  await restart();
  expect(listPending()).toEqual([{ ...item('one'), unconfirmed: 2 }, item('two'), item('three', 'b')]);
  removePending(['two']);
  expect(wasReported('a')).toBe(true);
  removePending(['one']);
  await restart();
  expect(wasReported('a')).toBe(false);
  expect(wasReported('b')).toBe(true);
  expect(listPending()).toEqual([item('three', 'b')]);
});

it('keeps questions exactly seven days old, filtering expired and malformed entries on load', () => {
  const cutoff = now - 7 * 24 * 60 * 60 * 1000;
  const boundary = question('boundary', cutoff);
  fs.writeFileSync(file, JSON.stringify({
    routed: [null, boundary, question('expired', cutoff - 1), { ...question('bad'), questions: {} }],
    pending: [item('ok'), { ...item('bad'), text: 5 }, { ...item('bad kind'), kind: 'other' }],
  }));
  expect(listRoutedQuestions()).toEqual([boundary]);
  expect(listPending()).toEqual([item('ok')]);
});

it('removes queued copies of an answered question and retires its report across restarts', async () => {
  putRoutedQuestion(question('q'));
  enqueueForOwner({ ...item('copy'), kind: 'question', questionId: 'q' });
  enqueueForOwner(item('keep', 'b'));
  markReported('a');
  await restart();
  expect(getRoutedQuestion('q')).toEqual(question('q'));
  deleteRoutedQuestion('q');
  await restart();
  expect(listRoutedQuestions()).toEqual([]);
  expect(listPending()).toEqual([item('keep', 'b')]);
  expect(wasReported('a')).toBe(false);
});

it('sets an invalid store aside intact before publishing a new one', async () => {
  const damaged = JSON.stringify({ pending: {}, reported: ['a'] });
  fs.writeFileSync(file, damaged);
  enqueueForOwner(item('new'));
  await restart();
  expect(listPending()).toEqual([item('new')]);
  const backup = fs.readdirSync(dir).find(name => name.startsWith('inbox.json.corrupt-'));
  expect(fs.readFileSync(path.join(dir, backup!), 'utf8')).toBe(damaged);
});

it('keeps reports and questions even when they alone exceed the tap eviction limit', () => {
  for (let n = 0; n < 50; n++) enqueueForOwner(item(String(n)));
  enqueueForOwner({ ...item('ask'), kind: 'question', questionId: 'q' });
  enqueueForOwner({ ...item('tap'), kind: 'tap', helperId: 'h' });
  expect(ids('a')).toHaveLength(51);
  expect(ids('a').at(-1)).toBe('ask');
});

it('saves questions and reported status even when no other change schedules a write', async () => {
  const original = question('q');
  putRoutedQuestion(original);
  original.ownerId = 'changed';
  await restart();
  expect(getRoutedQuestion('q')).toEqual(question('q'));
  enqueueForOwner(item('report'));
  await flushOwnerInbox();
  markReported('a');
  await restart();
  expect(wasReported('a')).toBe(true);
});

it('preserves unreadable bytes and merges newer memory changes on the next successful read', async () => {
  const tap = { kind: 'tap' as const, helperId: 'h' };
  const other = { ...item('other', 'b'), ...tap };
  const old = JSON.stringify({
    routed: [question('q', now - 1), question('saved')],
    pending: [item('first'), { ...item('old'), ...tap }, other, item('same')],
    reported: ['b'],
  });
  fs.writeFileSync(file, old);
  const blocked = vi.spyOn(stateFiles, 'openStateFileSync').mockReturnValue(null);
  putRoutedQuestion(question('q'));
  const fresh = enqueueForOwner({ ...item('new'), ...tap, at: 0 });
  const updated = enqueueForOwner({ ...item('same'), text: 'changed' });
  markReported('a');
  await flushOwnerInbox();
  expect(fs.readFileSync(file, 'utf8')).toBe(old);
  expect(fresh.at).toBe(0);

  blocked.mockRestore();
  const merged = [item('first'), other, fresh, updated];
  expect(listPending()).toEqual(merged);
  // A delivery consumer can drain its local copy without emptying the shared queue.
  listPending().splice(0);
  expect(listPending()).toEqual(merged);
  await restart();
  expect(listPending()).toEqual(merged);
  expect(listRoutedQuestions()).toEqual([question('q'), question('saved')]);
  expect(wasReported('a')).toBe(true);
  expect(wasReported('b')).toBe(true);
});

it('keeps the last published file on rename failure and retries all pending changes on the next save', async () => {
  enqueueForOwner(item('old'));
  await flushOwnerInbox();
  const old = fs.readFileSync(file, 'utf8');
  const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('disk full'));
  enqueueForOwner({ id: 'new', ownerId: 'a', kind: 'message', text: 'new' });
  await flushOwnerInbox();
  expect(rename).toHaveBeenCalledWith(expect.any(String), file);
  expect(fs.readFileSync(file, 'utf8')).toBe(old);
  expect(fs.readdirSync(dir)).toEqual(['inbox.json']);
  enqueueForOwner(item('retry'));
  await restart();
  expect(listPending()).toEqual([item('old'), item('new'), item('retry')]);
});

it('flushes a change queued while the previous snapshot is being published', async () => {
  const publish = fs.promises.rename;
  vi.spyOn(fs.promises, 'rename').mockImplementationOnce(async (from, to) => {
    enqueueForOwner(item('during'));
    await publish(from, to);
  });
  enqueueForOwner(item('first'));
  await restart();
  expect(listPending()).toEqual([item('first'), item('during')]);
});
