import { afterEach, describe, expect, it, vi } from 'vitest';
import { askerOf, limitedReads, reviewedChanges, reviewedSource, revisionSeal, type Review } from './annex-reviewed-changes';
import { HostOperationError } from './annex-host-operations';

type Prepared = Awaited<ReturnType<Parameters<typeof reviewedChanges<unknown, string, string, string>>[0]['prepare']>>;
const always = () => {};
const open: Array<{ close(): void }> = [];
afterEach(() => { for (const operations of open.splice(0)) operations.close(); });

describe('a reviewed change', () => {
  function changes(prepare: (change: unknown, review: Review) => Partial<Prepared> | void, submitWaits = false) {
    const parse = vi.fn((raw: unknown) => raw), settled = vi.fn();
    const operations = reviewedChanges<unknown, string, string, string>({ prefix: 'thing', parse, onSettled: settled, submitWaits,
      prepare: async (change, review) => ({ subject: 'it', summary: 'what', apply: async () => ({ applied: true }), ...prepare(change, review) }) });
    open.push(operations);
    return { operations, parse, settled };
  }

  it('takes the asker from main, never from the body', async () => {
    const seen: string[] = [];
    const { operations, parse } = changes((_change, review) => { seen.push(review.owner); review.assertion = always; });
    const body = { owner: 'intruder', review: { owner: 'intruder', assertion: always } };
    await operations.admit('person', body, always);
    expect(seen).toEqual(['person']); expect(parse).toHaveBeenCalledWith(body);
    await expect(operations.admit('', body, always)).rejects.toThrow('thing_invalid');
    expect(parse).toHaveBeenCalledOnce();
  });

  it('refuses a review that cannot say whether it still holds, or no longer does', async () => {
    await expect(changes(() => {}).operations.admit('person', {}, always)).rejects.toThrow('thing_authorization_revoked');
    const ended = changes((_change, review) => { review.assertion = () => { throw new HostOperationError('thing_stale'); }; });
    await expect(ended.operations.admit('person', {}, always)).rejects.toThrow('thing_stale');
  });

  it('tells the review what became of it', async () => {
    const admitted = vi.fn(), refused = vi.fn();
    let holds = true;
    const { operations } = changes((_change, review) => { Object.assign(review, { admitted, refused, assertion: () => { if (!holds) throw new Error('gone'); } }); });
    const { data } = await operations.admit('person', {}, always);
    expect(admitted).toHaveBeenCalledExactlyOnceWith(data.operation); expect(refused).not.toHaveBeenCalled();
    holds = false;
    await expect(operations.admit('person', {}, always)).rejects.toThrow('gone');
    expect(admitted).toHaveBeenCalledOnce(); expect(refused).toHaveBeenCalledOnce();
  });

  it.each([[false, 'pending'], [true, 'settled']])('answers a submit at once, or when asked to, with the outcome: %s', async (waits, state) => {
    let finish = always; const work = new Promise<void>(resolve => { finish = resolve; });
    const { operations, settled } = changes((_change, review) => { review.assertion = always; return { apply: async () => { await work; return { applied: true, result: 'done' }; } }; }, waits);
    const { data } = await operations.admit('person', {}, always), tracked = vi.fn();
    const answer = operations.submit('person', { operation: data.operation, admission: data.admission }, always, tracked);
    await vi.waitFor(() => expect(tracked).toHaveBeenCalledOnce());
    if (!waits) expect(await answer).toMatchObject({ state });
    finish();
    expect(await answer).toMatchObject({ state }); await tracked.mock.calls[0][0];
    expect(settled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ applied: true, result: 'done' }));
  });

  it('does not answer a waiting submit whose authority ended meanwhile, but keeps the outcome for its owner', async () => {
    let live = true;
    const { operations } = changes((_change, review) => { review.assertion = always; return { apply: async () => { live = false; return { applied: true }; } }; }, true);
    const { data } = await operations.admit('person', {}, always);
    await expect(operations.submit('person', { operation: data.operation, admission: data.admission }, () => { if (!live) throw new Error('unpaired'); })).rejects.toThrow('unpaired');
    expect(operations.status('person', data.operation, always)).toMatchObject({ state: 'settled', applied: true });
    expect(() => operations.status('someone else', data.operation, always)).toThrow('thing_outcome_unknown');
  });
});

describe('a source captured anew for each step', () => {
  function source() {
    const disk = { version: 'v1', text: 'old', closed: 0, using: always }, applied: unknown[] = [];
    const host = reviewedSource<{ id: string }, { target: { id: string }; revision: string; draft: { words: string[] } }, { revision: string; text: string }, string, string, { revision: string; publicationCurrent(): void; close(): Promise<void> }, { words: string[] }>({
      prefix: 'thing',
      capture: async () => { const { version } = disk; return { revision: version, publicationCurrent: () => { if (disk.version !== version) throw new Error('changed'); }, close: async () => { disk.closed++; } }; },
      view: (_source, head) => { disk.using(); return { ...head, text: disk.text }; }, parse: raw => raw as never,
      review: async (_source, change) => { disk.using(); return { summary: 'what', kept: change.draft }; },
      apply: async (_source, kept) => { applied.push(kept); throw new Error('mid-write'); },
    });
    open.push(host.operations);
    return { ...host, disk, applied };
  }
  async function finish(host: ReturnType<typeof source>, data: { operation: string; admission: string }) {
    let work: Promise<void> | undefined;
    await host.operations.submit('person', { operation: data.operation, admission: data.admission }, always, value => { work = value; });
    await work; return host.operations.status('person', data.operation, always);
  }

  it('takes a revision for the same target only, however its fields are ordered', async () => {
    const { read, operations, disk } = source(), draft = { words: [] };
    const { data } = await read({ id: 'a', name: 'n' } as never, 'person', always);
    await expect(operations.admit('person', { target: { id: 'b', name: 'n' }, revision: data.revision, draft }, always)).rejects.toThrow('thing_stale');
    await operations.admit('person', { target: { name: 'n', id: 'a' }, revision: data.revision, draft }, always);
    expect(disk.closed).toBe(3);
  });

  it.each(['the source', 'the authority'])('answers nothing when %s went while the answer was made', async what => {
    const { read, operations, disk } = source();
    let live = true; const current = () => { if (!live) throw new Error('unpaired'); };
    const { data } = await read({ id: 'a' }, 'person', current), error = what === 'the source' ? 'changed' : 'unpaired';
    const change = { target: { id: 'a' }, revision: data.revision, draft: { words: [] } };
    disk.using = () => { if (what === 'the source') disk.version = 'v2'; else live = false; };
    await expect(operations.admit('person', change, current)).rejects.toThrow(error);
    disk.version = 'v1'; live = true;
    await expect(read({ id: 'a' }, 'person', current)).rejects.toThrow(error);
    expect(disk.closed).toBe(3);
  });

  it('applies what was reviewed, whatever becomes of the request, and says when it cannot tell the outcome', async () => {
    const host = source(), draft = { words: ['reviewed'] };
    const { data: view } = await host.read({ id: 'a' }, 'person', always);
    const { data } = await host.operations.admit('person', { target: { id: 'a' }, revision: view.revision, draft }, always);
    draft.words.push('added later');
    expect(await finish(host, data)).toMatchObject({ applied: null, error: 'thing_outcome_unknown' });
    expect(host.applied).toEqual([{ words: ['reviewed'] }]); expect(host.disk.closed).toBe(3);
  });

  it('applies nothing to a source that changed after its review', async () => {
    const host = source();
    const { data: view } = await host.read({ id: 'a' }, 'person', always);
    const { data } = await host.operations.admit('person', { target: { id: 'a' }, revision: view.revision, draft: { words: [] } }, always);
    host.disk.version = 'v2';
    expect(await finish(host, data)).toMatchObject({ applied: false, error: 'thing_stale' });
    expect(host.applied).toEqual([]);
  });
});

it('seals a revision for exactly its parts, under a key of its own', () => {
  const one = revisionSeal(), two = revisionSeal(), sealed = one.seal('person', 'v1');
  expect(one.matches(sealed, 'person', 'v1')).toBe(true);
  for (const [revision, ...parts] of [[sealed, 'person', 'v2'], [sealed, 'other', 'v1'], [sealed, 'person'], ['', 'person', 'v1'], [sealed.slice(1), 'person', 'v1'], [sealed.toUpperCase(), 'person', 'v1']]) expect(one.matches(revision, ...parts)).toBe(false);
  expect(two.matches(sealed, 'person', 'v1')).toBe(false);
  expect(one.matches(one.seal('person', { id: 'a', part: undefined }, 'v1'), 'person', { id: 'a' }, 'v1')).toBe(true);
  expect(one.matches(one.seal('person', { id: 'a', part: null }, 'v1'), 'person', { id: 'a' }, 'v1')).toBe(false);
});

it('names the asker only from a well-formed owner', () => {
  expect(askerOf(JSON.stringify(['finger', 'epoch']))).toBe('finger');
  for (const owner of ['', 'finger', '{}', '[]', '[1]', '{"0":"finger"}', 'null']) expect(askerOf(owner)).toBe('');
});

it('bounds reads for one owner and for all, and frees each slot however the read ends', async () => {
  const limited = limitedReads({ inFlight: 3, perAsker: 2 }, () => { throw new Error('busy'); });
  const ends: Array<() => void> = [];
  const slow = (owner: string) => limited(owner, () => new Promise<string>(resolve => { ends.push(() => resolve(owner)); }));
  const held = [slow('a'), slow('a')];
  await expect(slow('a')).rejects.toThrow('busy');
  held.push(slow('b'));
  await expect(slow('c')).rejects.toThrow('busy');
  ends.forEach(end => end()); expect(await Promise.all(held)).toEqual(['a', 'a', 'b']);
  await expect(limited('a', async () => { throw new Error('failed'); })).rejects.toThrow('failed');
  expect(await limited('a', async () => 'again')).toBe('again');
});
