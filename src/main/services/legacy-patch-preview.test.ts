/** Inert original-window lifetime/receipt admission. Native Save and deletion are not called. */
import { expect, it, vi } from 'vitest';
import { LegacyPatchPreviews } from './legacy-patch-preview';
const empty = { files: 0, folders: 0, namedFiles: [], moreNamedFiles: 0, folderNames: [], moreFolders: 0, otherFiles: 0 };
function fixture() {
  let now = 0, live = true; const key = {}, frame = {};
  const window = () => ({ key, frame, current: () => { if (!live) throw new Error('retired'); }, release: vi.fn() });
  const dispose = vi.fn(), effect = vi.fn();
  const source = { current: vi.fn(), dispose, ignored: empty };
  const bank = new LegacyPatchPreviews(async () => source, () => now);
  return { bank, window, source, dispose, effect, advance: () => { now += 300_000; }, retire: () => { live = false; } };
}
it('uses only the original window/target/reference once, preserving detached summary', async () => {
  const f = fixture(), preview = await f.bank.preview(f.window(), 'project', 'agent'); preview.ignored.namedFiles.push('renderer'); expect(f.source.ignored.namedFiles).toEqual([]);
  await expect(f.bank.use({ ...f.window(), frame: {} }, 'project', 'agent', preview.reference, f.effect)).rejects.toThrow(); expect(f.effect).not.toHaveBeenCalled();
  await expect(f.bank.use(f.window(), 'other', 'agent', preview.reference, f.effect)).rejects.toThrow();
  await f.bank.use(f.window(), 'project', 'agent', preview.reference, f.effect); expect(f.effect).toHaveBeenCalledOnce();
  await expect(f.bank.use(f.window(), 'project', 'agent', preview.reference, f.effect)).rejects.toThrow(); expect(f.effect).toHaveBeenCalledOnce(); expect(f.dispose).toHaveBeenCalledOnce();
});
it('refuses expiry/retirement before admission with zero operation calls', async () => {
  for (const type of ['expiry', 'window'] as const) {
    const f = fixture(), preview = await f.bank.preview(f.window(), 'p', 'a'); if (type === 'expiry') f.advance(); else f.retire();
    await expect(f.bank.use(f.window(), 'p', 'a', preview.reference, f.effect)).rejects.toThrow(); expect(f.effect).not.toHaveBeenCalled();
  }
});
it('a rejected concurrent use cannot dispose the active original receipt; time does not retire its settlement', async () => {
  const f = fixture(), preview = await f.bank.preview(f.window(), 'p', 'a'); let done!: () => void, current!: () => void;
  const pending = f.bank.use(f.window(), 'p', 'a', preview.reference, async (_source, check) => { current = check; await new Promise<void>(resolve => { done = resolve; }); check(); });
  await expect(f.bank.use(f.window(), 'p', 'a', preview.reference, f.effect)).rejects.toThrow(); expect(f.dispose).not.toHaveBeenCalled();
  f.advance(); current(); done(); await pending; expect(f.dispose).toHaveBeenCalledOnce(); expect(f.effect).not.toHaveBeenCalled();
});
it.each(['cancel', 'error'])('releases %s exactly once and permits a fresh preview without replay', async kind => {
  const f = fixture(), preview = await f.bank.preview(f.window(), 'p', 'a');
  const operation = f.bank.use(f.window(), 'p', 'a', preview.reference, async () => { if (kind === 'error') throw new Error('inert Save'); });
  if (kind === 'error') await expect(operation).rejects.toThrow('inert Save'); else await operation;
  expect(f.dispose).toHaveBeenCalledOnce(); const fresh = await f.bank.preview(f.window(), 'p', 'a'); expect(fresh.reference).not.toBe(preview.reference);
});
it('retiring a preview during asynchronous capture cannot publish or resurrect it', async () => {
  let resolve!: () => void; const f = fixture();
  const bank = new LegacyPatchPreviews(async (_p, _a, current) => { await new Promise<void>(r => { resolve = r; }); current(); return f.source; });
  const pending = bank.preview(f.window(), 'p', 'a'); f.retire(); resolve(); await expect(pending).rejects.toThrow('retired');
});
