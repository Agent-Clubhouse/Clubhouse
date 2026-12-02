/** Pure inert stream/metadata fixtures. No Git, file contents, settings or delete effect. */
import { expect, it, vi } from 'vitest';
import { LegacyIgnoredList } from './legacy-ignored-list';
import { LEGACY_IGNORED_LIST_LIMITS as LIMITS, LEGACY_IGNORED_LIST_REFUSAL } from '../../shared/legacy-patch-export';
const stream = (names: string[]) => Buffer.from(names.join('\0') + (names.length ? '\0' : ''));
it('names a small env file, counts a wholly ignored bulky folder once and never inspects its descendants', async () => {
  const inspect = vi.fn(async (name: string) => ({ folder: name === 'node_modules', size: name === 'node_modules' ? 4096n : 24n }));
  const list = new LegacyIgnoredList({ inspect, current: () => {} });
  const bytes = stream(['.env', 'node_modules/']); await list.push(bytes.subarray(0, 3)); await list.push(bytes.subarray(3));
  const result = list.finish();
  expect(result.summary).toEqual({ files: 1, folders: 1, namedFiles: ['.env'], moreNamedFiles: 0, folderNames: ['node_modules/'], moreFolders: 0, otherFiles: 0 });
  expect(inspect.mock.calls).toEqual([['.env'], ['node_modules']]); expect(result.excludes('node_modules/nested/.env')).toBe(true);
  expect(result.excludes('node_modules-other/file')).toBe(false); expect(result.excludes('.env')).toBe(true); expect(result.excludes('tracked')).toBe(false);
});
it('retains only bounded plain-text names and reports the remainder without reading any contents', async () => {
  const names = [...Array.from({ length: 23 }, (_, i) => `nested/credentials${i}`), ...Array.from({ length: 12 }, (_, i) => `bulky${i}/`), 'nested/large.pem', 'nested/ordinary.bin', 'plain\nname'];
  const inspect = vi.fn(async (name: string) => ({ folder: name.startsWith('bulky'), size: name.endsWith('large.pem') ? 65_537n : 20n }));
  const list = new LegacyIgnoredList({ inspect, current: () => {} }); await list.push(stream(names)); const result = list.finish();
  expect(result.summary.files).toBe(26); expect(result.summary.folders).toBe(12); expect(result.summary.namedFiles).toHaveLength(20); expect(result.summary.moreNamedFiles).toBe(4);
  expect(result.summary.folderNames).toHaveLength(10); expect(result.summary.moreFolders).toBe(2); expect(result.summary.otherFiles).toBe(2);
});
it('emits no names/counts for zero ignored entries and keeps detached summary data', () => {
  const list = new LegacyIgnoredList({ inspect: async () => { throw new Error('unexpected metadata read'); }, current: () => {} });
  const result = list.finish(); expect(result.summary.files + result.summary.folders).toBe(0); expect(result.summary.namedFiles).toEqual([]); expect(result.summary.folderNames).toEqual([]);
  expect(result.excludes('nonignored')).toBe(false);
});
it('names every agreed nested sensitive pattern at the inclusive 64 KiB boundary', async () => {
  const names = ['nested/.env', 'nested/.env.dev', 'nested/a.pem', 'nested/a.key', 'nested/a.p12', 'nested/id_key', 'nested/db.sqlite', 'nested/x.local.y', 'nested/config.prod', 'nested/secrets.prod', 'nested/credentials'];
  const list = new LegacyIgnoredList({ inspect: async name => ({ folder: false, size: name.endsWith('too-large.pem') ? 65_537n : 65_536n }), current: () => {} });
  await list.push(stream([...names, 'nested/ordinary.bin', 'nested/too-large.pem'])); const result = list.finish();
  expect(result.summary.namedFiles).toEqual(names); expect(result.summary.otherFiles).toBe(2);
});
it('streams more than two MiB and charges no ignored bytes to preservation budgets', async () => {
  const names = Array.from({ length: 10_000 }, (_, i) => `ignored-${i}-${'x'.repeat(220)}`), bytes = stream(names);
  expect(bytes.length).toBeGreaterThan(2 * 1024 ** 2);
  const list = new LegacyIgnoredList({ inspect: async () => ({ folder: false, size: 9_000_000_000n }), current: () => {} });
  for (let offset = 0; offset < bytes.length; offset += 64 * 1024) await list.push(bytes.subarray(offset, offset + 64 * 1024));
  const result = list.finish(); expect(result.summary.files).toBe(10_000); expect(result.summary.otherFiles).toBe(10_000); expect(result.summary.namedFiles).toEqual([]);
});
it('accepts exactly the emitted-entry cap, then refuses overflow with the agreed message', async () => {
  const list = new LegacyIgnoredList({ inspect: async () => ({ folder: false, size: 70_000n }), current: () => {} });
  const accepted = new LegacyIgnoredList({ inspect: async () => ({ folder: false, size: 70_000n }), current: () => {} });
  for (let start = 0; start < LIMITS.entries; start += 1000) {
    const chunk = stream(Array.from({ length: 1000 }, (_, i) => `entry-${start + i}`)); await list.push(chunk); await accepted.push(chunk);
  }
  expect(accepted.finish().summary.files).toBe(LIMITS.entries);
  await expect(list.push(stream(['overflow']))).rejects.toThrow(LEGACY_IGNORED_LIST_REFUSAL);
  expect(() => list.finish()).toThrow(LEGACY_IGNORED_LIST_REFUSAL); // Never authorize a truncated partial list.
});
it.each(['incomplete', 'timeout', 'retired', 'duplicate', 'wrong-kind'] as const)('refuses %s classification before any consumer can use exclusions', async mode => {
  let now = 0, allowed = true;
  const list = new LegacyIgnoredList({ inspect: async () => ({ folder: false, size: 1n }), now: () => now, current: () => { if (!allowed) throw new Error('original_retired'); } });
  if (mode === 'incomplete') { await list.push(Buffer.from('partial')); expect(() => list.finish()).toThrow(LEGACY_IGNORED_LIST_REFUSAL); }
  else if (mode === 'timeout') { now = LIMITS.wallMs; await expect(list.push(stream(['late']))).rejects.toThrow(LEGACY_IGNORED_LIST_REFUSAL); }
  else if (mode === 'retired') { allowed = false; await expect(list.push(stream(['late']))).rejects.toThrow('original_retired'); }
  else await expect(list.push(stream(mode === 'duplicate' ? ['same', 'same'] : ['folder/']))).rejects.toThrow(LEGACY_IGNORED_LIST_REFUSAL);
});
it('renders control, bidi and separator file/folder labels visibly while retaining raw exclusion and digest identity', async () => {
  const control = '\u007f\u0085\u009f\u061c\u200e\u200f\u2028\u2029\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069';
  const file = `.env${control}`, folder = `ignored${control}`, escaped = '\\u007f\\u0085\\u009f\\u061c\\u200e\\u200f\\u2028\\u2029\\u202a\\u202b\\u202c\\u202d\\u202e\\u2066\\u2067\\u2068\\u2069';
  const inspect = vi.fn(async (name: string) => ({ folder: name === folder, size: 12n }));
  const list = new LegacyIgnoredList({ inspect, current: () => {} }); await list.push(stream([file, `${folder}/`])); const result = list.finish();
  expect(result.summary.namedFiles).toEqual([`.env${escaped}`]); expect(result.summary.folderNames).toEqual([`ignored${escaped}/`]);
  expect(inspect.mock.calls).toEqual([[file], [folder]]); expect(result.excludes(file)).toBe(true); expect(result.excludes(`${folder}/nested/.env`)).toBe(true);
  expect(result.excludes(`.env${escaped}`)).toBe(false); expect(result.excludes(`ignored${escaped}/nested/.env`)).toBe(false);
  const repeated = new LegacyIgnoredList({ inspect, current: () => {} }); await repeated.push(stream([file, `${folder}/`])); expect(repeated.finish().digest).toBe(result.digest);
});
it('keeps ordinary Unicode and existing JSON escaping readable without allowing separators to hide qualifying nested names', async () => {
  const names = ['normal-é-日本-😀', 'quote"back\\slash\nname', 'nested/config.\u2028local'];
  const list = new LegacyIgnoredList({ inspect: async () => ({ folder: false, size: 12n }), current: () => {} }); await list.push(stream(names));
  expect(list.finish().summary.namedFiles).toEqual(['normal-é-日本-😀', 'quote\\"back\\\\slash\\nname', 'nested/config.\\u2028local']);
});
