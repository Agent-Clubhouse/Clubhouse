import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import type { AgentArtifactDraftBody } from '../../../shared/agent-artifact-types';
import { AGENT_ARTIFACT_DRAFT_CAPS as CAPS, AgentArtifactDrafts, artifactDraftBody, confirmedAsIs, openArtifactDrafts } from './comment-drafts';

const AS = { threadId: '11111111-1111-4111-8111-111111111111' };
const anchor = { selector: '#chart', textQuote: 'Chart', offset: 0, rect: { x: 10, y: 20, width: 40, height: 50 } };
const body = (text: string, picks: AgentArtifactDraftBody['picks'] = []): AgentArtifactDraftBody => ({ text, picks, assignToDispatcher: false });
const scout = { agentId: 'scout', name: 'Scout', start: 0 };

describe('what a draft may hold', () => {
  it('keeps the text exactly as typed, including line endings and surrounding space', () => {
    const text = '  /review\r\nnext \t@Scout.  ';
    expect(artifactDraftBody(body(text, [{ ...scout, start: text.indexOf('@') }])).text).toBe(text);
  });

  it('bounds the text in characters', () => {
    expect(() => artifactDraftBody(body('a'.repeat(CAPS.textLength)))).not.toThrow();
    expect(() => artifactDraftBody(body('a'.repeat(CAPS.textLength + 1)))).toThrow('comment');
    expect(() => artifactDraftBody(body('€'.repeat(CAPS.textLength)))).not.toThrow();
  });

  it.each([
    { state: 'a deleted name', text: 'Hi', picks: [scout] },
    { state: 'a name grown into another', text: '@Scouting', picks: [scout] },
    { state: 'a start that is not the @', text: ' @Scout', picks: [scout] },
    { state: 'two picks on one name', text: '@Scout', picks: [scout, { ...scout, agentId: 'other' }] },
    { state: 'an untrimmed name', text: '@Scout ', picks: [{ ...scout, name: 'Scout ' }] },
    { state: 'a remote id', text: '@Scout', picks: [{ ...scout, agentId: 'scout@elsewhere' }] },
    { state: 'an extra field', text: '@Scout', picks: [{ ...scout, selector: '#x' }] },
  ])('refuses a pick with $state, so nothing routes to a name that is not written', ({ text, picks }) => {
    expect(() => artifactDraftBody(body(text, picks))).toThrow('comment');
  });

  it('caps picked mentions', () => {
    const picks = Array.from({ length: CAPS.picks + 1 }, (_, i) => ({ agentId: `a${i}`, name: 'Scout', start: i * 7 }));
    const text = '@Scout '.repeat(picks.length);
    expect(() => artifactDraftBody(body(text, picks.slice(0, CAPS.picks)))).not.toThrow();
    expect(() => artifactDraftBody(body(text, picks))).toThrow('comment-budget');
  });
});

describe('a set of drafts', () => {
  const store = (persist: (value: unknown) => void = () => {}) => new AgentArtifactDrafts('key', 0, persist);

  it('refuses an empty new draft but keeps one edited to empty until it is removed', () => {
    const drafts = store();
    expect(() => drafts.add(1, anchor, body(''))).toThrow('comment');
    const added = drafts.add(1, anchor, body('Delete me'));
    const emptied = drafts.update(added.id, added.revision, 1, body(''));
    expect(emptied).toMatchObject({ id: added.id, text: '' });
    expect(emptied.revision).not.toBe(added.revision);
    expect(drafts.list()).toHaveLength(1);
    drafts.remove(emptied.id, emptied.revision, 1);
    expect(drafts.list()).toEqual([]);
  });

  it('changes a draft only for the revision and version the writer saw', () => {
    const drafts = store();
    const added = drafts.add(1, anchor, body('One'));
    const next = drafts.update(added.id, added.revision, 1, body('Two'));
    expect(() => drafts.update(added.id, added.revision, 1, body('Stale'))).toThrow('stale');
    expect(() => drafts.remove(added.id, added.revision, 1)).toThrow('stale');
    expect(() => drafts.update(next.id, next.revision, 2, body('Other'))).toThrow('version-mismatch');
    expect(() => drafts.remove(next.id, next.revision, 2)).toThrow('version-mismatch');
    expect(drafts.list()[0].text).toBe('Two');
  });

  it('changes nothing when the write fails', () => {
    let full = false;
    const drafts = store(() => { if (full) throw new Error('agent-artifact:disk-budget'); });
    const added = drafts.add(1, anchor, body('Kept'));
    full = true;
    expect(() => drafts.update(added.id, added.revision, 1, body('Lost'))).toThrow('disk-budget');
    expect(() => drafts.claim(added.id, added.revision, 1, AS)).toThrow('disk-budget');
    expect(() => drafts.remove(added.id, added.revision, 1)).toThrow('disk-budget');
    expect(drafts.list()).toEqual([added]);
    full = false;
    // The failed claim did not leave the draft locked.
    expect(() => drafts.claim(added.id, added.revision, 1, AS)).not.toThrow();
  });

  it.each(['sent', 'refused', 'uncertain'] as const)('marks before sending and settles a %s delivery', outcome => {
    const saved: Array<{ drafts: Array<{ deliveryUncertain?: true }> }> = [];
    const drafts = store(value => saved.push(value as typeof saved[number]));
    const added = drafts.add(1, anchor, body('Send'));
    const settle = drafts.claim(added.id, added.revision, 1, AS);
    expect(saved[saved.length - 1].drafts[0].deliveryUncertain).toBe(true);
    const [claimed] = drafts.list();
    for (const revision of [added.revision, claimed.revision]) {
      expect(() => drafts.claim(added.id, revision, 1, AS)).toThrow('busy');
      expect(() => drafts.update(added.id, revision, 1, body('Late'))).toThrow('busy');
      expect(() => drafts.remove(added.id, revision, 1)).toThrow('busy');
    }
    settle(outcome);
    if (outcome === 'sent') expect(drafts.list()).toEqual([]);
    else if (outcome === 'refused') expect(drafts.list()).toEqual([{ ...added, sent: AS, notSent: true }]);
    else {
      expect(drafts.list()).toEqual([claimed]);
      // Editing does not resolve an unknown delivery.
      expect(drafts.update(claimed.id, claimed.revision, 1, body('Edited'))).toMatchObject({ deliveryUncertain: true });
    }
  });

  it('waits for a confirmation, then follows what is learned until the draft is changed', () => {
    const drafts = store();
    const added = drafts.add(1, anchor, body('Send'));
    const settle = drafts.claim(added.id, added.revision, 1, AS);
    settle('awaiting');
    const [waiting] = drafts.list();
    expect(waiting).toMatchObject({ awaiting: true, deliveryUncertain: true, sent: AS });
    expect(() => drafts.claim(waiting.id, waiting.revision, 1, AS)).toThrow('busy');
    expect(() => drafts.update(waiting.id, waiting.revision, 1, body('Late'))).toThrow('busy');
    settle('uncertain', ['scout']);
    expect(drafts.list()[0]).toMatchObject({ deliveryUncertain: true, sent: { ...AS, confirmed: { scout: expect.any(String) } } });
    expect(drafts.list()[0]).not.toHaveProperty('awaiting');
    // New words go to everyone, as the same comment, and an answer about the old ones no longer removes them.
    const edited = drafts.update(waiting.id, waiting.revision, 1, body('Reworded'));
    expect(edited.sent).toMatchObject(AS);
    expect(confirmedAsIs(edited)).toEqual([]);
    expect(edited.edited).toBe(true);
    expect(settle('sent')).toBe(false);
    expect(drafts.list()).toEqual([edited]);
  });

  it('says when the words are not the ones that may have arrived, also after a failed resend of an edit', () => {
    const drafts = store();
    const added = drafts.add(1, anchor, body('First words'));
    expect(drafts.claim(added.id, added.revision, 1, AS)('uncertain')).toBe(true);
    const [doubted] = drafts.list();
    expect(doubted).not.toHaveProperty('edited');
    const edited = drafts.update(doubted.id, doubted.revision, 1, body('Other words'));
    expect(edited.edited).toBe(true);
    // The other words never went out, so it is still only the first ones that may have arrived.
    drafts.claim(edited.id, edited.revision, 1, AS)('refused');
    const [refused] = drafts.list();
    expect(refused).toMatchObject({ notSent: true, deliveryUncertain: true, edited: true });
    const back = drafts.update(refused.id, refused.revision, 1, body('First words'));
    expect(back).not.toHaveProperty('edited');
    const again = drafts.update(back.id, back.revision, 1, body('Other words'));
    drafts.claim(again.id, again.revision, 1, AS)('uncertain');
    expect(drafts.list()[0]).not.toHaveProperty('edited');
  });

  it('saves who confirmed while others are still awaited, so a restart remembers', () => {
    let file: unknown, writes = 0;
    const drafts = store(value => { file = value; writes += 1; });
    const added = drafts.add(1, anchor, body('Send'));
    const settle = drafts.claim(added.id, added.revision, 1, AS);
    settle('awaiting', ['scout']);
    expect(file).toMatchObject({ drafts: [{ deliveryUncertain: true, sent: { ...AS, confirmed: { scout: expect.any(String) } } }] });
    expect(JSON.stringify(file)).not.toContain('awaiting');
    const before = writes;
    settle('awaiting', ['scout']);
    expect(writes).toBe(before);
    expect(drafts.list()[0].awaiting).toBe(true);
    expect(settle('sent', ['scout', 'agent'])).toBe(true);
    expect(drafts.list()).toEqual([]);
  });

  it('remembers who confirmed which words through edits', () => {
    const drafts = store();
    const added = drafts.add(1, anchor, body('First words'));
    drafts.claim(added.id, added.revision, 1, AS)('refused', ['a']);
    const [partly] = drafts.list();
    expect(partly).toMatchObject({ partly: true, notSent: true });
    expect(partly).not.toHaveProperty('edited');
    const edited = drafts.update(partly.id, partly.revision, 1, body('Other words'));
    expect(edited).toMatchObject({ edited: true });
    expect(edited).not.toHaveProperty('partly');
    expect(confirmedAsIs(edited)).toEqual([]);
    const back = drafts.update(edited.id, edited.revision, 1, body('First words'));
    expect(back).toMatchObject({ partly: true });
    expect(back).not.toHaveProperty('edited');
    expect(confirmedAsIs(back)).toEqual(['a']);
    // The other words reach b only, so a still has the first ones.
    const again = drafts.update(back.id, back.revision, 1, body('Other words'));
    drafts.claim(again.id, again.revision, 1, AS)('refused', ['b']);
    expect(drafts.list()[0]).toMatchObject({ partly: true, edited: true });
    expect(confirmedAsIs(drafts.list()[0])).toEqual(['b']);
  });

  // Given a recipient confirmed earlier words
  // When other words are sent to them and may have arrived, and the draft goes back to the earlier ones
  // Then they are not left out of the next send
  it.each(['awaiting', 'uncertain'] as const)('forgets an older confirmation once newer words may have arrived (%s)', outcome => {
    const drafts = new AgentArtifactDrafts('report', 0);
    const added = drafts.add(1, anchor, body('first'));
    drafts.claim(added.id, added.revision, 1, AS)('refused', ['a', 'b']);
    const edit = (text: string) => { const [{ id, revision }] = drafts.list(); return drafts.update(id, revision, 1, body(text)); };
    const second = edit('second');
    const settle = drafts.claim(second.id, second.revision, 1, AS);
    // Saved before anything is known, so a restart does not skip anyone either.
    expect(drafts.list()[0].sent?.confirmed).toBeUndefined();
    settle(outcome, [], ['b']);
    if (outcome === 'awaiting') settle('uncertain', [], ['b']);
    // b certainly missed the newer words and keeps its confirmation of the earlier ones.
    expect(confirmedAsIs(edit('first'))).toEqual(['b']);
  });

  // Given the draft was marked before sending
  // When saving who missed it fails, as on a full disk
  // Then the draft still says who missed it while the app runs
  it('still says who missed it when that can\'t be saved', () => {
    let full = false;
    const drafts = new AgentArtifactDrafts('report', 0, () => { if (full) throw new Error('disk-budget'); });
    const added = drafts.add(1, anchor, body('first'));
    const settle = drafts.claim(added.id, added.revision, 1, AS);
    full = true;
    settle('uncertain', [], ['b']);
    expect(drafts.list()[0]).toMatchObject({ deliveryUncertain: true, sent: { missed: ['b'] } });
  });

  it('keeps who certainly missed the words, but not someone an earlier send of them may have reached', () => {
    const drafts = store();
    const added = drafts.add(1, anchor, body('Send'));
    const first = drafts.claim(added.id, added.revision, 1, AS);
    first('awaiting', [], ['b']);
    expect(drafts.list()[0]).toMatchObject({ awaiting: true, sent: { missed: ['b'] } });
    first('uncertain', [], ['b']);
    const send = () => { const [{ id, revision }] = drafts.list(); return drafts.claim(id, revision, 1, AS); };
    const missed = () => drafts.list()[0].sent!.missed;
    // While it is out again, a crash must not say that b has nothing.
    const refused = send();
    expect(missed()).toBeUndefined();
    refused('refused');
    expect(missed()).toEqual(['b']);
    send()('uncertain', [], ['a', 'b']);
    expect(missed()).toEqual(['b']);
    // Getting other words later doesn't give b these.
    const [before] = drafts.list();
    drafts.update(before.id, before.revision, 1, body('Other'));
    send()('refused', ['b']);
    const [other] = drafts.list();
    expect(drafts.update(other.id, other.revision, 1, body('Send'))).toMatchObject({ deliveryUncertain: true, sent: { missed: ['b'] } });
    send()('uncertain');
    send()('uncertain', [], ['b']);
    expect(missed()).toBeUndefined();
  });

  it('never remembers more agents than it can read back', () => {
    let file: unknown;
    const drafts = store(value => { file = value; });
    drafts.add(1, anchor, body('v0'));
    for (const round of ['a', 'b']) {
      const [{ id, revision }] = drafts.list();
      const next = drafts.update(id, revision, 1, body(round));
      drafts.claim(next.id, next.revision, 1, AS)('refused', Array.from({ length: CAPS.picks }, (_, i) => `${round}${i}`));
    }
    const { drafts: records } = JSON.parse(JSON.stringify(file)) as { drafts: unknown[] };
    const [read] = new AgentArtifactDrafts('key', 0, () => {}, records).list();
    expect(confirmedAsIs(read)).toHaveLength(CAPS.picks);
  });

  it('can be removed while it waits, and a late answer brings nothing back', () => {
    const drafts = store();
    const added = drafts.add(1, anchor, body('Send'));
    const settle = drafts.claim(added.id, added.revision, 1, AS);
    settle('awaiting');
    const [waiting] = drafts.list();
    expect(() => drafts.remove(waiting.id, added.revision, 1)).toThrow('stale');
    expect(drafts.list()[0].awaiting).toBe(true);
    drafts.remove(waiting.id, waiting.revision, 1);
    expect(settle('refused')).toBe(false);
    expect(drafts.list()).toEqual([]);
  });

  it('writes nothing once retired, even for a send already in flight', () => {
    let writes = 0;
    const drafts = store(() => { writes += 1; });
    const added = drafts.add(1, anchor, body('Gone'));
    const settle = drafts.claim(added.id, added.revision, 1, AS);
    drafts.retire();
    writes = 0;
    settle('refused');
    expect(() => drafts.add(1, anchor, body('Back'))).toThrow('stale');
    expect(writes).toBe(0);
    expect(drafts.list()).toEqual([]);
  });

  it('holds a bounded number of drafts', () => {
    const drafts = store();
    for (let i = 0; i < CAPS.drafts; i++) drafts.add(1, anchor, body(`Note ${i}`));
    expect(() => drafts.add(1, anchor, body('One more'))).toThrow('comment-budget');
    expect(drafts.list()).toHaveLength(CAPS.drafts);
  });

  it('stays under its file size with room to mark any draft before sending', () => {
    let largest = 0;
    // Control characters cost six bytes each on disk, so fewer than the draft cap fill the file.
    const text = '\u0001'.repeat(CAPS.textLength);
    const records = Array.from({ length: 165 }, () => ({ id: randomUUID(), revision: randomUUID(), version: 1, anchor, updatedAt: 0, ...body(text) }));
    const drafts = new AgentArtifactDrafts('key', 0, value => { largest = Buffer.byteLength(JSON.stringify(value)); }, records);
    expect(() => { for (let i = records.length; i < CAPS.drafts; i++) drafts.add(1, anchor, body(text)); }).toThrow('comment-budget');
    const [first] = drafts.list();
    drafts.claim(first.id, first.revision, 1, AS);
    expect(largest).toBeGreaterThan(CAPS.fileBytes - 60_000);
    expect(largest).toBeLessThanOrEqual(CAPS.fileBytes);
  });
});

describe('the private drafts file', () => {
  let root: string, file: string;
  const write = (value: unknown) => fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
  const persist = (value: unknown) => write(value);
  const open = (generation = 0) => openArtifactDrafts(file, 'key', generation, persist);
  const record = () => {
    open().add(1, anchor, body('Saved'));
    return JSON.parse(fs.readFileSync(file, 'utf8')) as { artifact: string; clearGeneration: number; drafts: Array<Record<string, unknown>> };
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'artifact-drafts-'));
    file = path.join(root, 'drafts-key.json');
  });
  afterEach(() => removeTestTempDirSync(root));

  it('is not created by reading, and reads back what was saved', () => {
    expect(open().list()).toEqual([]);
    expect(fs.existsSync(file)).toBe(false);
    const added = open().add(3, anchor, body('@Scout hi', [scout]), '11111111-1111-4111-8111-111111111111');
    expect(open().list()).toEqual([added]);
  });

  it('does not claim the words of a draft marked before digests were kept', () => {
    const saved = record();
    write({ ...saved, drafts: [{ ...saved.drafts[0], deliveryUncertain: true }] });
    expect(open().list()).toEqual([expect.objectContaining({ deliveryUncertain: true, edited: true })]);
  });

  it('reads drafts written before a Clear as gone, and refuses ones from the future', () => {
    record();
    expect(open(1).list()).toEqual([]);
    write({ ...record(), clearGeneration: 2 });
    expect(() => open(1)).toThrow('private-storage');
  });

  it.each([
    { state: 'broken JSON', damage: () => '{"artifact":' },
    { state: 'another artifact', damage: (saved: ReturnType<typeof record>) => ({ ...saved, artifact: 'other' }) },
    { state: 'an unknown field', damage: (saved: ReturnType<typeof record>) => ({ ...saved, note: 1 }) },
    { state: 'an unknown draft field', damage: (saved: ReturnType<typeof record>) => ({ ...saved, drafts: [{ ...saved.drafts[0], image: 'data:' }] }) },
    { state: 'a missing draft field', damage: (saved: ReturnType<typeof record>) => ({ ...saved, drafts: [{ ...saved.drafts[0], revision: undefined }] }) },
    { state: 'a bad sent comment', damage: (saved: ReturnType<typeof record>) => ({ ...saved, drafts: [{ ...saved.drafts[0], sent: { threadId: '../x' } }] }) },
    { state: 'a bad digest', damage: (saved: ReturnType<typeof record>) => ({ ...saved, drafts: [{ ...saved.drafts[0], sent: { ...AS, body: 'words' } }] }) },
    { state: 'a bad confirmation', damage: (saved: ReturnType<typeof record>) => ({ ...saved, drafts: [{ ...saved.drafts[0], sent: { ...AS, confirmed: { scout: 'words' } } }] }) },
    { state: 'a bad missed recipient', damage: (saved: ReturnType<typeof record>) => ({ ...saved, drafts: [{ ...saved.drafts[0], sent: { ...AS, missed: ['../x'] } }] }) },
    { state: 'a bad mark', damage: (saved: ReturnType<typeof record>) => ({ ...saved, drafts: [{ ...saved.drafts[0], deliveryUncertain: false }] }) },
    { state: 'a repeated id', damage: (saved: ReturnType<typeof record>) => ({ ...saved, drafts: [saved.drafts[0], saved.drafts[0]] }) },
  ])('refuses $state and leaves the file alone', ({ damage }) => {
    write(damage(record()));
    const before = fs.readFileSync(file, 'utf8');
    expect(() => open()).toThrow('private-storage');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('refuses a file over its size', () => {
    write(' '.repeat(CAPS.fileBytes + 1));
    expect(() => open()).toThrow('private-storage');
  });

  it.skipIf(process.platform === 'win32')('refuses a symlink, a dangling symlink and a shared file', () => {
    record();
    const elsewhere = path.join(root, 'elsewhere.json');
    fs.renameSync(file, elsewhere);
    fs.symlinkSync(elsewhere, file);
    expect(() => open()).toThrow('private-storage');
    fs.unlinkSync(file);
    fs.symlinkSync(path.join(root, 'missing.json'), file);
    expect(() => open()).toThrow('private-storage');
    fs.unlinkSync(file);
    fs.linkSync(elsewhere, file);
    expect(() => open()).toThrow('private-storage');
  });
});
