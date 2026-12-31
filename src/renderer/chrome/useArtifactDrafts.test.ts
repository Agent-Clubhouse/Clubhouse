import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentArtifactApi, AgentArtifactDraft, AgentArtifactDraftBody, AgentArtifactDraftWrite } from '../../shared/agent-artifact-types';
import { ArtifactDraftStore, artifactDraftStore, DRAFT_WRITE_MAX_WAIT_MS, DRAFT_WRITE_PAUSE_MS, draftStatusLabel, unsettledPins, reviewedDraft } from './useArtifactDrafts';

const anchor = { selector: '#chart', textQuote: 'Revenue', offset: 0, rect: { x: 1, y: 2, width: 3, height: 4 } };
const context = { view: 'view', version: 2, anchor, observationToken: 'observed' };
const body = (text: string) => ({ text, picks: [], assignToDispatcher: false });
const row = (change: Partial<AgentArtifactDraft> = {}): AgentArtifactDraft =>
  ({ ...body('Note'), id: 'host', revision: 'h1', version: 2, anchor, updatedAt: Date.now(), ...change });

let rows: AgentArtifactDraft[];
let serial: number;
let drafts: ReturnType<typeof vi.fn<AgentArtifactApi['drafts']>>;
let saveDraft: ReturnType<typeof vi.fn<AgentArtifactApi['saveDraft']>>;
let removeDraft: ReturnType<typeof vi.fn<AgentArtifactApi['removeDraft']>>;
let api: AgentArtifactApi;
let store: ArtifactDraftStore;

/** The host's write, without its answer. */
function write(input: AgentArtifactDraftWrite): AgentArtifactDraft {
  const old = 'id' in input ? rows.find(item => item.id === input.id && item.revision === input.revision) : undefined;
  if ('id' in input && !old) throw new Error('agent-artifact:stale');
  const { text, picks, assignToDispatcher } = input;
  const base = old ?? { id: `draft-${++serial}`, version: 2, anchor, ...('threadId' in input ? { threadId: input.threadId } : {}) };
  const next: AgentArtifactDraft = { ...base, text, picks, assignToDispatcher, revision: `r${++serial}`, updatedAt: Date.now() };
  rows = [...rows.filter(item => item.id !== next.id), next];
  return { ...next };
}
/** One save that stays unanswered until released. */
function hold() {
  let release!: () => void;
  saveDraft.mockImplementationOnce((_view, input) => new Promise(done => { release = () => done(write(input)); }));
  return () => release();
}
const settle = async () => { await store.pending('view'); };
const item = () => store.get('key')!;
async function type(text: string) { store.edit('key', body(text), context); await settle(); }

beforeEach(() => {
  rows = []; serial = 0;
  drafts = vi.fn<AgentArtifactApi['drafts']>().mockImplementation(async () => rows.map(item => ({ ...item })));
  saveDraft = vi.fn<AgentArtifactApi['saveDraft']>().mockImplementation(async (_view, input) => write(input));
  removeDraft = vi.fn<AgentArtifactApi['removeDraft']>().mockImplementation(async (_view, id, revision) => {
    if (!rows.some(item => item.id === id && item.revision === revision)) throw new Error('agent-artifact:stale');
    rows = rows.filter(item => item.id !== id);
  });
  api = { drafts, saveDraft, removeDraft } as unknown as AgentArtifactApi;
  store = new ArtifactDraftStore(api);
});

describe('draft writes', () => {
  it('creates once from the first edit and saves later edits together against the returned revision', async () => {
    const release = hold();
    store.edit('key', body('H'), context);
    expect(saveDraft).toHaveBeenCalledExactlyOnceWith('view', { ...body('H'), observationToken: 'observed' });
    store.edit('key', body('He'), context);
    store.edit('key', body('Hel'), context);
    expect(saveDraft).toHaveBeenCalledTimes(1);
    release(); await settle();
    expect(saveDraft).toHaveBeenCalledTimes(2);
    expect(saveDraft).toHaveBeenLastCalledWith('view', { ...body('Hel'), id: 'draft-1', revision: 'r2' });
    expect(item().state).toBe('saved');
    expect(rows.map(value => value.text)).toEqual(['Hel']);
  });
  it('never creates an empty draft, but keeps an emptied one empty', async () => {
    store.edit('key', body('  '), context);
    expect(saveDraft).not.toHaveBeenCalled(); expect(store.snapshot()).toEqual([]);
    await type('Secret'); await type('');
    expect(rows.map(value => value.text)).toEqual(['']);
    expect(store.snapshot()).toHaveLength(1);
  });
  it('keeps text after a failed save and saves it on the next request', async () => {
    saveDraft.mockRejectedValueOnce(new Error('disk'));
    await type('Keep me');
    expect(item()).toMatchObject({ state: 'failed', body: { text: 'Keep me' } });
    expect(store.pending('view')).toBeNull();
    expect(await store.settle('key', 'view')).toMatchObject({ id: 'draft-1' });
    expect(rows).toHaveLength(1);
  });
});

describe('a first save that lost its answer', () => {
  const lose = () => saveDraft.mockImplementationOnce(async (_view, input) => { write(input); throw new Error('lost'); });
  it('adopts the one exact new draft without writing again', async () => {
    lose(); await type('Note');
    expect(item()).toMatchObject({ state: 'saved', id: 'draft-1' });
    expect(saveDraft).toHaveBeenCalledTimes(1);
  });
  it('does not adopt an older draft with the same words', async () => {
    rows = [row({ updatedAt: Date.now() - 10_000 })];
    saveDraft.mockRejectedValueOnce(new Error('disk'));
    await type('Note');
    expect(item().state).toBe('failed'); expect(item().id).toBeUndefined();
  });
  it.each([
    ['picks', { picks: [{ agentId: 'a', name: 'Scout', start: 0 }] }],
    ['assignment', { assignToDispatcher: true }],
    ['version', { version: 1 }],
    ['quote', { anchor: { ...anchor, textQuote: 'Costs' } }],
    ['thread', { threadId: 'other' }],
  ])('does not adopt a new draft whose %s differs', async (_name, change) => {
    saveDraft.mockImplementationOnce(async () => { rows = [row(change)]; throw new Error('lost'); });
    await type('Note');
    expect(item().id).toBeUndefined();
  });
  it.each([
    ['two drafts match', () => [row(), row({ id: 'twin' })]],
    ['the match is in doubt', () => [row({ deliveryUncertain: true })]],
  ])('keeps the text and writes nothing more when %s', async (_name, found) => {
    saveDraft.mockImplementationOnce(async () => { rows = found(); throw new Error('lost'); });
    await type('Note');
    expect(item()).toMatchObject({ state: 'unclear', body: { text: 'Note' } });
    expect(draftStatusLabel(item())).toBe('Not confirmed, check Drafts');
    await type('Note, edited');
    expect(await store.settle('key', 'view')).toBeNull();
    expect(saveDraft).toHaveBeenCalledTimes(1);
    expect(await store.remove('key', 'view')).toBe(true);
    expect(removeDraft).not.toHaveBeenCalled();
  });
  it('does not create again while the host cannot be read', async () => {
    lose(); drafts.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
    await type('Note');
    await store.settle('key', 'view');
    expect(saveDraft).toHaveBeenCalledTimes(1);
    expect(await store.settle('key', 'view')).toMatchObject({ id: 'draft-1' });
    expect(saveDraft).toHaveBeenCalledTimes(1); expect(rows).toHaveLength(1);
  });
});

describe('changes made elsewhere', () => {
  const other = (text: string) => { rows = [{ ...rows[0], text, revision: 'other' }]; };
  it('does not overwrite a newer edit until the person chooses', async () => {
    await type('Mine'); other('Theirs'); await type('Mine again');
    expect(item()).toMatchObject({ state: 'conflict', body: { text: 'Mine again' } });
    expect(rows[0].text).toBe('Theirs');
    store.keepMine('key', 'view'); await settle();
    expect(rows[0].text).toBe('Mine again'); expect(item().state).toBe('saved');
  });
  it('can take the saved text instead', async () => {
    await type('Mine'); other('Theirs'); await type('Mine again');
    store.useSaved('key');
    expect(item()).toMatchObject({ state: 'saved', epoch: 1, body: { text: 'Theirs' } });
    expect(saveDraft).toHaveBeenCalledTimes(2);
  });
  it('does not recreate a draft removed elsewhere', async () => {
    await type('Mine'); rows = []; await type('More');
    expect(item()).toMatchObject({ state: 'gone', body: { text: 'More' } });
    await type('Still more');
    expect(saveDraft).toHaveBeenCalledTimes(2); expect(rows).toEqual([]);
    expect(await store.remove('key', 'view')).toBe(true);
    expect(removeDraft).not.toHaveBeenCalled();
  });
  it('lists drafts of every version and drops a clean one that is gone', async () => {
    rows = [row({ version: 1 }), row({ id: 'two', threadId: 'pin' })];
    expect(await store.load('view')).toBe(true);
    expect(store.snapshot().map(value => value.version).sort()).toEqual([1, 2]);
    rows = [];
    await store.load('view');
    expect(store.snapshot()).toEqual([]);
  });
  it('reports a failed read', async () => {
    drafts.mockRejectedValue(new Error('offline'));
    expect(await store.load('view')).toBe(false);
  });
});

describe('removal and delivery', () => {
  it('waits for a first save before removing, and an earlier list cannot bring the draft back', async () => {
    const release = hold();
    store.edit('key', body('Note'), context);
    const removing = store.remove('key', 'view');
    expect(removeDraft).not.toHaveBeenCalled();
    release();
    expect(await removing).toBe(true);
    expect(removeDraft).toHaveBeenCalledExactlyOnceWith('view', 'draft-1', 'r2');
    drafts.mockResolvedValueOnce([row({ id: 'draft-1', revision: 'r2' })]);
    await store.load('view');
    expect(store.snapshot()).toEqual([]);
  });
  it('keeps the draft when removal fails', async () => {
    await type('Note');
    removeDraft.mockRejectedValueOnce(new Error('disk'));
    expect(await store.remove('key', 'view')).toBe(false);
    expect(item()).toMatchObject({ state: 'saved', removeFailed: true });
  });
  it('follows the host on doubt about delivery, through later edits', async () => {
    await type('Note');
    rows = [{ ...rows[0], deliveryUncertain: true }];
    await store.load('view');
    expect(draftStatusLabel(item())).toBe('Not confirmed');
    saveDraft.mockImplementationOnce(async (_view, input) => ({ ...write(input), deliveryUncertain: true }));
    await type('Note two');
    expect(item().uncertain).toBe(true);
  });
  it.each([
    [{ deliveryUncertain: true, edited: true }, 'Edited, not sent'],
    [{ deliveryUncertain: true, edited: true, notSent: true }, 'Not sent'],
    [{ notSent: true, partly: true, sent: { threadId: 'pin' } }, 'Not sent to everyone'],
    [{ deliveryUncertain: true, notSent: true, partly: true, sent: { threadId: 'pin' } }, 'Not confirmed'],
    [{ deliveryUncertain: true, sent: { threadId: 'pin', missed: ['scout'] } }, 'Not sent to everyone'],
    [{ deliveryUncertain: true, awaiting: true, sent: { threadId: 'pin', missed: ['scout'] } }, 'Waiting for confirmation'],
    [{ partly: true, sent: { threadId: 'pin' } }, 'Not sent to everyone'],
    [{ edited: true, sent: { threadId: 'pin' } }, 'Edited, not sent'],
  ] as Array<[Partial<AgentArtifactDraft>, string]>)('says what is known about the last send of %o', async (change, label) => {
    await type('Note');
    rows = [{ ...rows[0], ...change }];
    await store.load('view');
    expect(draftStatusLabel(item())).toBe(label);
    expect([...unsettledPins(store.snapshot())]).toEqual(change.sent ? [['pin', label]] : []);
  });
  it('marks no pin for a reply, or once nothing is open about the send', async () => {
    await type('Note');
    rows = [{ ...rows[0], sent: { threadId: 'pin' } }, { ...rows[0], id: 'reply', threadId: 'pin', deliveryUncertain: true, sent: { threadId: 'pin', replyId: 'reply' } }];
    await store.load('view');
    expect(unsettledPins(store.snapshot()).size).toBe(0);
  });
  it('shows a sent draft as waiting, then forgets it once the host does, even in an open editor', async () => {
    await type('Note');
    store.hold('key');
    rows = [{ ...rows[0], revision: 'claimed', deliveryUncertain: true, awaiting: true }];
    await store.load('view');
    expect(draftStatusLabel(item())).toBe('Waiting for confirmation');
    rows = [{ ...rows[0], revision: 'original', deliveryUncertain: undefined, awaiting: undefined, notSent: true }];
    await store.load('view');
    expect(draftStatusLabel(item())).toBe('Not sent');
    rows = [{ ...rows[0], revision: 'again', deliveryUncertain: true, notSent: undefined }];
    await store.load('view');
    rows = [];
    await store.load('view');
    expect(store.get('key')).toBeUndefined();
    expect(store.sends('key')).toBe(1);
  });
});

describe('retained stores', () => {
  it('keeps one store per artifact of a host bridge, with or without a data scope', () => {
    expect(artifactDraftStore(api, 'one')).toBe(artifactDraftStore(api, 'one'));
    expect(artifactDraftStore(api, 'one')).not.toBe(artifactDraftStore(api, 'two'));
    expect(artifactDraftStore({ ...api }, 'one')).not.toBe(artifactDraftStore(api, 'one'));
    expect(artifactDraftStore(api, 'three', 'a')).toBe(artifactDraftStore(api, 'three', 'a'));
  });
  it('forgets failed text when the data scope changes', async () => {
    const old = artifactDraftStore(api, 'one', 'a');
    saveDraft.mockRejectedValueOnce(new Error('disk'));
    old.edit('key', body('Cleared'), context); await old.pending('view');
    expect(artifactDraftStore(api, 'one', 'a').snapshot()).toHaveLength(1);
    const next = artifactDraftStore(api, 'one', 'b');
    expect(next).not.toBe(old); expect(old.retired).toBe(true);
    expect(next.snapshot()).toEqual([]); expect(old.snapshot()).toEqual([]);
    old.edit('key', body('Typed late'), context);
    expect(await old.settle('key', 'view')).toBeNull();
    expect(saveDraft).toHaveBeenCalledTimes(1);
  });
  it('ignores answers that arrive after the scope changed, and writes nothing more', async () => {
    const old = artifactDraftStore(api, 'one', 'a');
    const release = hold();
    old.edit('key', body('First'), context);
    old.edit('key', body('Second'), context);
    const writing = old.pending('view');
    let answer!: (value: AgentArtifactDraft[]) => void;
    drafts.mockImplementationOnce(() => new Promise(done => { answer = done; }));
    const reading = old.load('view');
    const next = artifactDraftStore(api, 'one', 'b');
    release(); answer([row()]);
    await writing; expect(await reading).toBe(true);
    expect(saveDraft).toHaveBeenCalledTimes(1);
    expect(old.snapshot()).toEqual([]); expect(next.snapshot()).toEqual([]);
  });
});

describe('a draft removed elsewhere while an editor had it', () => {
  it('stays while the editor is open and leaves with it', async () => {
    await type('Note');
    const release = store.hold('key');
    rows = []; await store.load('view');
    expect(item()).toMatchObject({ state: 'gone', body: { text: 'Note' } });
    release();
    expect(store.snapshot()).toEqual([]);
  });
  it('is dropped by the next read once no editor has it', async () => {
    await type('Note');
    store.hold('key')();
    rows = []; await store.load('view');
    expect(store.snapshot()).toEqual([]);
  });
  it('keeps text typed since, after the editor closes', async () => {
    await type('Note');
    const release = store.hold('key');
    rows = []; await type('Note with more');
    release(); await store.load('view');
    expect(item()).toMatchObject({ state: 'gone', body: { text: 'Note with more' } });
  });
});

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const typeOn = (text: string) => store.edit('key', body(text), context);
/** One save that stays unanswered until it is failed. */
function holdFailure() {
  let fail!: () => void;
  saveDraft.mockImplementationOnce(() => new Promise((_done, reject) => { fail = () => reject(new Error('disk')); }));
  return () => fail();
}

describe('waiting for typing to pause', () => {
  const written = () => saveDraft.mock.calls.map(([, input]) => input.text);
  /** A saved draft with one more edit still waiting. */
  async function waiting() { typeOn('H'); await tick(); typeOn('He'); }
  const leaving: [string, (release: () => void) => void][] = [
    ['the editor closes', release => release()],
    ['writes are awaited', () => { void store.pending('view'); }],
    ['a review settles it', () => { void store.settle('key', 'view'); }],
    ['consent is revoked', () => store.saveNow('view')],
    ['the view is flushed', () => store.flush('view')],
  ];
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('writes the first words at once and a later burst once, after the pause', async () => {
    typeOn('H');
    expect(written()).toEqual(['H']);
    await tick();
    typeOn('He'); await tick(DRAFT_WRITE_PAUSE_MS - 1);
    typeOn('Hel'); await tick(DRAFT_WRITE_PAUSE_MS - 1);
    expect(written()).toEqual(['H']);
    expect(item().state).toBe('saving');
    await tick(1);
    expect(written()).toEqual(['H', 'Hel']);
    expect(item()).toMatchObject({ state: 'saved', revision: rows[0].revision });
  });
  it.each(leaving)('writes waiting text at once when %s', async (_name, leave) => {
    const release = store.hold('key');
    await waiting();
    leave(release);
    expect(written()).toEqual(['H', 'He']);
    await tick(DRAFT_WRITE_PAUSE_MS * 4);
    expect(written()).toEqual(['H', 'He']);
  });
  it.each(leaving)('writes text typed during a slow write right after it when %s', async (_name, leave) => {
    const release = store.hold('key');
    const answer = hold();
    typeOn('H'); typeOn('He');
    leave(release);
    expect(written()).toEqual(['H']);
    answer(); await tick();
    expect(written()).toEqual(['H', 'He']);
  });
  it('does not follow a slow write with another while typing goes on', async () => {
    const answer = hold();
    typeOn('H'); typeOn('He'); answer(); await tick();
    expect(written()).toEqual(['H']);
    expect(item().state).toBe('saving');
    await tick(DRAFT_WRITE_PAUSE_MS);
    expect(written()).toEqual(['H', 'He']);
  });
  it('waits for the last open editor, and flushes only the view asked for', async () => {
    const first = store.hold('key'), second = store.hold('key');
    await waiting();
    first();
    expect(store.pending('other')).toBeNull();
    expect(written()).toEqual(['H']);
    second();
    expect(written()).toEqual(['H', 'He']);
  });
  it('settles on text typed while it was writing', async () => {
    await waiting();
    const answer = hold();
    const settling = store.settle('key', 'view');
    typeOn('Hel');
    answer();
    expect(await settling).toMatchObject({ body: { text: 'Hel' } });
    expect(written()).toEqual(['H', 'He', 'Hel']);
  });
  it('writes nothing when the text returns to what is saved', async () => {
    await waiting(); typeOn('H');
    expect(item().state).toBe('saved');
    await tick(DRAFT_WRITE_PAUSE_MS);
    expect(written()).toEqual(['H']);
  });
  it('writes the latest mentions and assignment of a burst', async () => {
    const picks = [{ agentId: 'a', name: 'Scout', start: 0 }];
    typeOn('@Scout'); await tick();
    store.edit('key', { text: '@Scout', picks, assignToDispatcher: false }, context);
    store.edit('key', { text: '@Scout', picks, assignToDispatcher: true }, context);
    await tick(DRAFT_WRITE_PAUSE_MS);
    expect(saveDraft).toHaveBeenCalledTimes(2);
    expect(rows[0]).toMatchObject({ picks, assignToDispatcher: true });
  });
  it('never retries a failed save by timer, even for text typed while it failed', async () => {
    typeOn('H'); await tick();
    const fail = holdFailure();
    typeOn('He'); await tick(DRAFT_WRITE_PAUSE_MS);
    typeOn('Hel'); fail(); await tick(DRAFT_WRITE_PAUSE_MS * 20);
    expect(saveDraft).toHaveBeenCalledTimes(2);
    expect(item()).toMatchObject({ state: 'failed', body: { text: 'Hel' } });
    typeOn('Help');
    expect(saveDraft).toHaveBeenCalledTimes(2);
    await tick(DRAFT_WRITE_PAUSE_MS);
    expect(rows.map(value => value.text)).toEqual(['Help']);
  });
  it('waits for a pause before writing again after a failed first save', async () => {
    saveDraft.mockRejectedValueOnce(new Error('disk'));
    typeOn('H'); await tick(DRAFT_WRITE_PAUSE_MS * 20);
    typeOn('He'); typeOn('Hel');
    expect(saveDraft).toHaveBeenCalledTimes(1);
    await tick(DRAFT_WRITE_PAUSE_MS);
    expect(saveDraft).toHaveBeenCalledTimes(2);
    expect(rows.map(value => value.text)).toEqual(['Hel']);
  });
  it.each<[string, () => void]>([
    ['the data was cleared', () => store.retire()],
    ['the copy is discarded', () => store.discard('key')],
    ['the draft is removed', () => { void store.remove('key', 'view'); }],
  ])('drops the waiting write when %s', async (_name, drop) => {
    await waiting(); drop();
    await tick(DRAFT_WRITE_PAUSE_MS * 4);
    expect(written()).toEqual(['H']);
    expect(vi.getTimerCount()).toBe(0);
    expect(store.snapshot()).toEqual([]);
  });
  it.each<[string, () => void, string]>([
    ['removed', () => { rows = []; }, 'gone'],
    ['changed', () => { rows = [{ ...rows[0], text: 'Theirs', revision: 'other' }]; }, 'conflict'],
  ])('keeps waiting text when a read finds the draft %s', async (_name, change, state) => {
    await waiting(); change();
    await store.load('view'); await tick(DRAFT_WRITE_PAUSE_MS);
    expect(item()).toMatchObject({ state, body: { text: 'He' } });
    expect(written()).toEqual(['H']);
  });
  it('keeps a listed copy that was typed in before the first save answered', async () => {
    let answer!: () => void;
    saveDraft.mockImplementationOnce((_view, input) => {
      const saved = write(input);
      return new Promise(done => { answer = () => done(saved); });
    });
    typeOn('H');
    await store.load('view');
    store.edit('draft:draft-1', body('Typed in the copy'), context);
    answer(); await tick();
    expect(store.get('draft:draft-1')?.body.text).toBe('Typed in the copy');
  });

  /** Keys closer together than the pause, so only the deadline can write. */
  async function keepTyping(ms: number) {
    for (let at = 0; at < ms; at += 100) { typeOn(item().body.text + 'a'); await tick(100); }
  }
  const typed = (keys: number) => 'H' + 'a'.repeat(keys);

  it('writes every two seconds while typing never pauses, then once after the pause', async () => {
    typeOn('H'); await tick();
    await keepTyping(DRAFT_WRITE_MAX_WAIT_MS - 100);
    typeOn(typed(20)); await tick(99);
    expect(written()).toEqual(['H']);
    await tick(1);
    expect(written()).toEqual(['H', typed(20)]);
    await keepTyping(DRAFT_WRITE_MAX_WAIT_MS);
    expect(written()).toEqual(['H', typed(20), typed(40)]);
    await keepTyping(500);
    await tick(DRAFT_WRITE_PAUSE_MS);
    await tick(DRAFT_WRITE_MAX_WAIT_MS * 3);
    expect(written()).toEqual(['H', typed(20), typed(40), typed(45)]);
    expect(vi.getTimerCount()).toBe(0);
    expect(item().state).toBe('saved');
  });
  it('follows a write that outlasts the deadline with one more, never one alongside', async () => {
    const answer = hold();
    typeOn('H');
    await keepTyping(DRAFT_WRITE_MAX_WAIT_MS * 2);
    expect(written()).toEqual(['H']);
    answer(); await tick();
    expect(written()).toEqual(['H', typed(40)]);
    await tick(DRAFT_WRITE_MAX_WAIT_MS * 2);
    expect(written()).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('gives text typed during a slow capped write its own pause', async () => {
    typeOn('H'); await tick();
    const answer = hold();
    await keepTyping(DRAFT_WRITE_MAX_WAIT_MS);
    expect(written()).toEqual(['H', typed(20)]);
    typeOn(typed(21)); answer(); await tick();
    expect(written()).toHaveLength(2);
    await tick(DRAFT_WRITE_PAUSE_MS);
    expect(written()).toEqual(['H', typed(20), typed(21)]);
  });
  it('starts a new two seconds after a forced flush', async () => {
    typeOn('H'); await tick();
    await keepTyping(1000);
    store.flush('view');
    await keepTyping(DRAFT_WRITE_MAX_WAIT_MS - 100);
    expect(written()).toEqual(['H', typed(10)]);
    typeOn(typed(30)); await tick(100);
    expect(written()).toEqual(['H', typed(10), typed(30)]);
  });
  it.each<[string, () => void, number]>([
    ['flushed', () => store.flush('view'), 2],
    ['removed', () => { void store.remove('key', 'view'); }, 1],
    ['discarded', () => store.discard('key'), 1],
    ['retired', () => store.retire(), 1],
    ['found removed elsewhere', () => { rows = []; void store.load('view'); }, 1],
  ])('makes no trailing write once %s partway through a burst', async (_name, end, writes) => {
    typeOn('H'); await tick();
    await keepTyping(1000);
    end();
    await tick(DRAFT_WRITE_MAX_WAIT_MS * 3);
    expect(saveDraft).toHaveBeenCalledTimes(writes);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('drops the pause and the deadline when a capped write fails', async () => {
    typeOn('H'); await tick();
    const fail = holdFailure();
    await keepTyping(DRAFT_WRITE_MAX_WAIT_MS * 2 + 500);
    expect(saveDraft).toHaveBeenCalledTimes(2);
    fail(); await tick(DRAFT_WRITE_MAX_WAIT_MS * 3);
    expect(saveDraft).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(item()).toMatchObject({ state: 'failed', body: { text: typed(45) } });
  });
});

describe('a draft edited while its review was being sent', () => {
  async function review() { typeOn('Note'); await tick(); return reviewedDraft(item())!; }
  /** The host removes a draft it delivered. */
  const deliver = () => { rows = []; };
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('compares against a copy of what was reviewed', async () => {
    const reviewed = await review();
    expect(reviewed).toEqual({ id: 'draft-1', revision: 'r2', body: body('Note') });
    typeOn('Later');
    expect(reviewed.body.text).toBe('Note');
  });
  it('forgets an unchanged draft, and a list read earlier cannot bring it back', async () => {
    const reviewed = await review(), listed = rows.map(value => ({ ...value }));
    deliver(); store.sent('key', reviewed);
    expect(store.snapshot()).toEqual([]);
    expect(store.sends('key')).toBe(1);
    drafts.mockResolvedValueOnce(listed);
    await store.load('view');
    expect(store.snapshot()).toEqual([]);
  });
  it.each<[string, AgentArtifactDraftBody]>([
    ['text', body('Note and more')],
    ['mentions', { ...body('Note'), picks: [{ agentId: 'a', name: 'Scout', start: 0 }] }],
    ['assignment', { ...body('Note'), assignToDispatcher: true }],
  ])('keeps later %s to copy, and never saves it again by itself', async (_name, later) => {
    const reviewed = await review();
    saveDraft.mockRejectedValueOnce(new Error('agent-artifact:busy'));
    store.edit('key', later, context); await tick(DRAFT_WRITE_PAUSE_MS);
    deliver(); store.sent('key', reviewed);
    expect(item()).toMatchObject({ state: 'gone', afterSend: true, body: later });
    expect(draftStatusLabel(item())).toBe('Not saved');
    store.hold('key')();
    await store.load('view'); await tick(DRAFT_WRITE_PAUSE_MS * 4);
    expect(await store.settle('key', 'view')).toBeNull();
    expect(item().body).toEqual(later);
    expect(saveDraft).toHaveBeenCalledTimes(2); expect(rows).toEqual([]);
    expect(await store.remove('key', 'view')).toBe(true);
    expect(removeDraft).not.toHaveBeenCalled();
  });
  it('drops a waiting write when the send finishes first', async () => {
    const reviewed = await review();
    typeOn('Note and more');
    deliver(); store.sent('key', reviewed);
    await tick(DRAFT_WRITE_PAUSE_MS * 4);
    expect(saveDraft).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    // Typed back to exactly what was sent: closing leaves nothing to keep.
    const release = store.hold('key');
    typeOn('Note'); release();
    expect(store.snapshot()).toEqual([]);
  });
  it('keeps text whose write is unanswered, even when the host can no longer be read', async () => {
    const reviewed = await review();
    const fail = holdFailure();
    typeOn('Later'); await tick(DRAFT_WRITE_PAUSE_MS);
    store.sent('key', reviewed);
    drafts.mockRejectedValue(new Error('closed'));
    fail(); await tick(DRAFT_WRITE_PAUSE_MS * 4);
    expect(item()).toMatchObject({ state: 'gone', body: { text: 'Later' } });
    expect(saveDraft).toHaveBeenCalledTimes(2);
  });
  it('is not undone by a list read during the send that answers late', async () => {
    const reviewed = await review();
    const claimed: AgentArtifactDraft[] = [{ ...rows[0], revision: 'claimed', deliveryUncertain: true }];
    let answer!: () => void;
    drafts.mockImplementationOnce(() => new Promise(done => { answer = () => done(claimed); }));
    const reading = store.load('view');
    typeOn('Later');
    store.sent('key', reviewed);
    answer(); await reading;
    expect(item()).toMatchObject({ state: 'gone', afterSend: true, uncertain: false });
  });
  it('follows the host when it still has the draft after all', async () => {
    const reviewed = await review();
    typeOn('Later');
    store.sent('key', reviewed);
    rows = [{ ...rows[0], revision: 'claimed', deliveryUncertain: true }];
    await store.load('view');
    expect(item()).toMatchObject({ state: 'conflict', uncertain: true, body: { text: 'Later' } });
    expect(item().afterSend).toBeUndefined();
  });
  it('leaves a newer draft under the same key alone', async () => {
    const reviewed = await review();
    store.discard('key'); deliver();
    typeOn('Next reply'); await tick();
    store.sent('key', reviewed);
    expect(item().body.text).toBe('Next reply');
    expect(store.sends('key')).toBe(0);
  });
  it('finds the reviewed draft under the key a list read gave it', async () => {
    const reviewed = await review();
    store.discard('key'); await store.load('view');
    store.sent('key', reviewed);
    expect(store.snapshot()).toEqual([]);
    expect(store.sends('draft:draft-1')).toBe(1);
  });
  it('reads through the newest view once the sending one is left', async () => {
    await store.load('first'); await store.load('second');
    drafts.mockClear();
    await store.reload('first');
    expect(drafts).toHaveBeenCalledExactlyOnceWith('second');
  });
});
