import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import { createManagedStateStore, readRestartReceiptForDisplay } from './state-store';

// Receipt parsing is real. Avoid loading the restart service and its provider graph.
vi.mock('./service', () => ({ ManagedError: Error }));
vi.mock('../settings-audit', () => ({}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));

let dir: string;
let file: string;
let store: ReturnType<typeof createManagedStateStore>;
beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'managed-state-')));
  file = path.join(dir, 'state.json');
  store = createManagedStateStore(dir);
});
afterEach(() => removeTestTempDirSync(dir));

const empty = { version: 1, parts: {}, templates: {} };
const plugin = { id: 'review', enabled: true, excludedConstituents: ['docs'] };
const receipt = (id: string, agentId = 'one') => ({
  id, agentId, requestedAt: '2026-01-01T12:00:00Z', whenTurnEnds: false, fresh: true,
  outcome: 'completed', requestedParts: [{ id: 'skill', revision: 2 }],
});

describe('managed state persistence', () => {
  it('returns independent empty states without creating files and scopes writes to the selected directory', async () => {
    (await store.read()).parts.local = { description: 'unsaved' };
    expect(await store.read()).toEqual(empty);
    expect(store.peekForDisplay!()).toEqual({ templates: {} });
    expect(await readRestartReceiptForDisplay('one', dir)).toBeNull();
    expect(fs.readdirSync(dir)).toEqual([]);
    const other = createManagedStateStore(path.join(dir, 'nested', 'other'));
    await other.update(state => { state.helperTemplateChoice = true; });
    expect(await store.read()).toEqual(empty);
    expect(await other.read()).toEqual({ ...empty, helperTemplateChoice: true });
  });

  it('migrates legacy selections without rewriting on read and upgrades on the first plugin save', async () => {
    const legacy = { version: 1, templates: { t: { name: 'T', setup: {} } } };
    fs.writeFileSync(file, JSON.stringify(legacy));
    expect((await store.read()).templates.t.setup.plugins).toEqual([]);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(legacy);
    await store.update(state => { state.templates.t.setup.plugins = [plugin]; });
    expect(await store.read()).toEqual({
      ...empty, version: 2, templates: { t: { name: 'T', setup: { plugins: [plugin] } } },
    });
  });

  it.each([
    ['{"private":"token"', /^Managed state is unreadable\. Check local storage before retrying; no stored content was returned\.$/],
    ['{"version":3}', /version not supported/],
    ['{"version":1,"templates":[]}', /templates are unreadable/],
    ['{"version":2,"templates":{"t":{"setup":{"version":3}}}}', /setup version is unsupported/],
    [JSON.stringify({ version: 1, templates: { t: { setup: { plugins: [plugin, plugin] } } } }), /Invalid managed plugin/],
  ] as const)('refuses to update damaged state %s', async (raw, reason) => {
    fs.writeFileSync(file, raw);
    const edit = vi.fn();
    await expect(store.update(edit)).rejects.toThrow(reason);
    expect(edit).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe(raw);
  });

  it('propagates non-missing read failures without starting an edit', async () => {
    fs.mkdirSync(file);
    const edit = vi.fn();
    await expect(store.update(edit)).rejects.toThrow();
    expect(edit).not.toHaveBeenCalled();
  });

  it('retains only valid settings, migration evidence and retryable push entries', async () => {
    const push = { projectPath: 'repo', agentId: 'one', changes: [{ part: 'block', id: 'docs', add: false }] };
    const pending = { name: 'old', at: 'yesterday' };
    fs.writeFileSync(file, JSON.stringify({
      version: 1, helperTemplateChoice: 'true', defaultHelperTemplateId: 'helper',
      migrations: { old: 'done', bad: false }, retiredCopies: { old: 'copy', bad: 42 },
      retiredPending: { old: pending, bad: { name: 'missing date' } },
      unapplied: { helper: [push, { ...push, changes: [] }], invalid: null },
    }));
    expect(await store.read()).toStrictEqual({
      ...empty, defaultHelperTemplateId: 'helper', migrations: { old: 'done' }, retiredCopies: { old: 'copy' },
      retiredPending: { old: pending }, unapplied: { helper: [push] },
    });
  });

  it('checks authority before the edit and again after preparation before creating directories', async () => {
    const nested = path.join(dir, 'not-created');
    const target = createManagedStateStore(nested);
    const edit = vi.fn();
    let allowed = false;
    const fence = {
      check() { if (!allowed) throw new Error('denied'); },
      async prepare() { allowed = false; },
    };
    await expect(target.update(edit, fence)).rejects.toThrow('denied');
    expect(edit).not.toHaveBeenCalled();
    allowed = true;
    await expect(target.update(edit, fence)).rejects.toThrow('denied');
    expect(edit).toHaveBeenCalledOnce();
    expect(fs.existsSync(nested)).toBe(false);
  });

  it('discards a failed update and serializes subsequent edits and reads in submission order', async () => {
    const failed = store.update(state => {
      state.parts.bad = {};
      throw new Error('stop');
    });
    const edit = store.update(async state => {
      await Promise.resolve();
      state.parts.a = { description: 'first' };
      return 'saved';
    });
    const read = store.read();
    const next = store.update(state => { state.parts.b = {}; });
    const results = await Promise.allSettled([failed, edit, read, next]);
    expect(results).toEqual([
      { status: 'rejected', reason: new Error('stop') },
      { status: 'fulfilled', value: 'saved' },
      { status: 'fulfilled', value: { ...empty, parts: { a: { description: 'first' } } } },
      { status: 'fulfilled', value: undefined },
    ]);
    expect((await store.read()).parts).toEqual({ a: { description: 'first' }, b: {} });
  });

  it('keeps the original and cleans staging if authority expires after flush, then allows a new commit', async () => {
    fs.writeFileSync(file, JSON.stringify(empty));
    let staged = false;
    await expect(store.update(state => { state.parts.pending = {}; }, {
      prepare: async () => {},
      check: () => { if (staged) throw new Error('expired'); },
      staged: candidate => {
        expect(JSON.parse(fs.readFileSync(candidate, 'utf8')).parts).toEqual({ pending: {} });
        expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify(empty));
        staged = true;
      },
    })).rejects.toThrow('expired');
    expect(fs.readdirSync(dir)).toEqual(['state.json']);
    await store.update(state => { state.parts.next = {}; });
    expect(await store.read()).toEqual({ ...empty, parts: { next: {} } });
  });
});

describe('strict display reads', () => {
  it('queues asynchronous display behind edits while a synchronous peek sees the last commit', async () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, templates: { old: { setup: {} } } }));
    const edit = store.update(state => { delete state.templates.old; });
    const display = store.readForDisplay!();
    const peek = store.peekForDisplay!();
    await edit;
    expect(await display).toEqual({ templates: {} });
    expect(peek).toEqual({ templates: { old: { setup: {} } } });
  });

  it('enforces the metadata byte cap even on valid JSON', async () => {
    const atLimit = '{"version":1}'.padEnd(512 * 1024);
    fs.writeFileSync(file, atLimit);
    expect(await store.readForDisplay!()).toEqual({ templates: {} });
    expect(store.peekForDisplay!()).toEqual({ templates: {} });
    fs.writeFileSync(file, atLimit + ' ');
    await expect(store.readForDisplay!()).rejects.toThrow('metadata is unavailable');
    expect(() => store.peekForDisplay!()).toThrow('metadata is unavailable');
    await expect(readRestartReceiptForDisplay('one', dir)).rejects.toThrow('Restart history unavailable');
  });

  it('keeps the last 100 receipts on load but refuses oversized histories for display', async () => {
    const restarts = Array.from({ length: 101 }, (_, i) => receipt('r' + i));
    fs.writeFileSync(file, JSON.stringify({ version: 1, restarts }));
    expect((await store.read()).restarts).toEqual(restarts.slice(1));
    await expect(readRestartReceiptForDisplay('one', dir)).rejects.toThrow('Restart history unavailable');
    fs.writeFileSync(file, JSON.stringify({ version: 1, restarts: restarts.slice(1) }));
    expect(await readRestartReceiptForDisplay('one', dir)).toEqual(receipt('r100'));
  });

  it('rejects invalid UTF-8 even where a replacement character would leave valid JSON', async () => {
    fs.writeFileSync(file, Buffer.concat([Buffer.from('{"version":1,"note":"'), Buffer.from([0xff]), Buffer.from('"}')]));
    await expect(readRestartReceiptForDisplay('one', dir)).rejects.toThrow('Restart history unavailable');
  });

  it('isolates malformed setups from unrelated rows for both metadata readers', async () => {
    const templates = { good: { setup: {} }, broken: { setup: null } };
    fs.writeFileSync(file, JSON.stringify({ version: 2, templates }));
    expect(store.peekForDisplay!()).toEqual({ templates });
    expect(await store.readForDisplay!()).toEqual({ templates });
    await expect(store.read()).rejects.toThrow('Managed templates are unreadable');
  });

  it('returns the last receipt for just this agent with private fields removed', async () => {
    const restarts = [receipt('early'), { ...receipt('latest'), error: 'secret' }, receipt('other', 'two')];
    fs.writeFileSync(file, JSON.stringify({ version: 2, restarts }));
    expect(await readRestartReceiptForDisplay('one', dir)).toEqual(receipt('latest'));
    expect(await readRestartReceiptForDisplay('absent', dir)).toBeNull();
  });

  it('refuses partial history even when the malformed row belongs to another agent', async () => {
    fs.writeFileSync(file, JSON.stringify({ version: 1, restarts: [receipt('valid'), { agentId: 'two' }] }));
    expect((await store.read()).restarts).toEqual([receipt('valid')]);
    await expect(readRestartReceiptForDisplay('one', dir)).rejects.toThrow('Restart history unavailable');
  });
});
