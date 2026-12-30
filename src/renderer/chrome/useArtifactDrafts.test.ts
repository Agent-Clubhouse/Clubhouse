import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentArtifactApi, AgentArtifactDraft, AgentArtifactDraftWrite } from '../../shared/agent-artifact-types';
import { ArtifactDraftStore, artifactDraftStore, draftStatusLabel } from './useArtifactDrafts';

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
    expect(draftStatusLabel(item())).toBe('Check before sending');
    saveDraft.mockImplementationOnce(async (_view, input) => ({ ...write(input), deliveryUncertain: true }));
    await type('Note two');
    expect(item().uncertain).toBe(true);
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
