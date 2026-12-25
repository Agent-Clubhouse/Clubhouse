/** Inert original-window lifetime/receipt admission. Native Save and deletion are not called. */
import { afterEach, expect, it, vi } from 'vitest';
import { LegacyPatchPreviews } from './legacy-patch-preview';

const empty = { files: 0, folders: 0, namedFiles: [], moreNamedFiles: 0, folderNames: [], moreFolders: 0, otherFiles: 0 };

function fixture() {
  let now = 0, live = true;
  const key = {}, frame = {};
  const window = (overrides: { key?: object; frame?: object; live?: () => boolean } = {}) => {
    const isLive = overrides.live ?? (() => live);
    return {
      key: overrides.key ?? key,
      frame: overrides.frame ?? frame,
      current: () => { if (!isLive()) throw new Error('retired'); },
      release: vi.fn(),
    };
  };
  const dispose = vi.fn(), effect = vi.fn();
  const source = { current: vi.fn(), dispose, ignored: empty };
  const bank = new LegacyPatchPreviews(async () => source, () => now);
  return {
    bank,
    window,
    source,
    dispose,
    effect,
    advance: (ms = 300_000) => { now += ms; },
    retire: () => { live = false; },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('uses only the original window/target/agent/reference once, preserving detached summary and releasing witnesses', async () => {
  const f = fixture();
  const previewWin = f.window();
  const preview = await f.bank.preview(previewWin, 'project', 'agent');
  preview.ignored.namedFiles.push('renderer');
  expect(f.source.ignored.namedFiles).toEqual([]);

  const badFrame = f.window({ frame: {} });
  await expect(f.bank.use(badFrame, 'project', 'agent', preview.reference, f.effect)).rejects.toThrow('legacy_patch_preview_stale');
  expect(badFrame.release).toHaveBeenCalledOnce();

  const badProject = f.window();
  await expect(f.bank.use(badProject, 'other', 'agent', preview.reference, f.effect)).rejects.toThrow('legacy_patch_preview_stale');
  expect(badProject.release).toHaveBeenCalledOnce();

  const badAgent = f.window();
  await expect(f.bank.use(badAgent, 'project', 'other-agent', preview.reference, f.effect)).rejects.toThrow('legacy_patch_preview_stale');
  expect(badAgent.release).toHaveBeenCalledOnce();

  const badRef = f.window();
  await expect(f.bank.use(badRef, 'project', 'agent', 'wrong-ref', f.effect)).rejects.toThrow('legacy_patch_preview_stale');
  expect(badRef.release).toHaveBeenCalledOnce();

  const unknownWin = f.window({ key: {} });
  await expect(f.bank.use(unknownWin, 'project', 'agent', preview.reference, f.effect)).rejects.toThrow('legacy_patch_preview_stale');
  expect(unknownWin.release).toHaveBeenCalledOnce();

  expect(f.effect).not.toHaveBeenCalled();
  expect(f.dispose).not.toHaveBeenCalled();
  expect(previewWin.release).not.toHaveBeenCalled();

  const useWin = f.window();
  await f.bank.use(useWin, 'project', 'agent', preview.reference, f.effect);
  expect(f.effect).toHaveBeenCalledOnce();
  expect(f.dispose).toHaveBeenCalledOnce();
  expect(previewWin.release).toHaveBeenCalledOnce();
  expect(useWin.release).toHaveBeenCalledOnce();

  const replayWin = f.window();
  await expect(f.bank.use(replayWin, 'project', 'agent', preview.reference, f.effect)).rejects.toThrow('legacy_patch_preview_stale');
  expect(replayWin.release).toHaveBeenCalledOnce();
  expect(f.effect).toHaveBeenCalledOnce();
  expect(f.dispose).toHaveBeenCalledOnce();
});

it('refuses expiry, retired windows, and retired sources before admission with zero operation calls', async () => {
  // Exact boundary: 299_999ms is still valid; 300_000ms is expired.
  const fValid = fixture();
  const validPreview = await fValid.bank.preview(fValid.window(), 'p', 'a');
  fValid.advance(299_999);
  await fValid.bank.use(fValid.window(), 'p', 'a', validPreview.reference, fValid.effect);
  expect(fValid.effect).toHaveBeenCalledOnce();

  const fExpired = fixture();
  const expPreview = await fExpired.bank.preview(fExpired.window(), 'p', 'a');
  fExpired.advance(300_000);
  await expect(fExpired.bank.use(fExpired.window(), 'p', 'a', expPreview.reference, fExpired.effect)).rejects.toThrow('legacy_patch_preview_stale');
  expect(fExpired.effect).not.toHaveBeenCalled();

  // Retired caller window throws 'retired' (even without a prior preview) and releases.
  const fCallerRetired = fixture();
  const retiredCaller = fCallerRetired.window({ live: () => false });
  await expect(fCallerRetired.bank.use(retiredCaller, 'p', 'a', 'none', fCallerRetired.effect)).rejects.toThrow('retired');
  expect(retiredCaller.release).toHaveBeenCalledOnce();
  expect(fCallerRetired.effect).not.toHaveBeenCalled();

  // Original preview window retired while caller witness is still live.
  let origLive = true;
  const fOrigRetired = fixture();
  const origWin = fOrigRetired.window({ live: () => origLive });
  const origPreview = await fOrigRetired.bank.preview(origWin, 'p', 'a');
  origLive = false;
  const liveCaller = fOrigRetired.window({ live: () => true });
  await expect(fOrigRetired.bank.use(liveCaller, 'p', 'a', origPreview.reference, fOrigRetired.effect)).rejects.toThrow('retired');
  expect(liveCaller.release).toHaveBeenCalledOnce();
  expect(fOrigRetired.effect).not.toHaveBeenCalled();

  // Source retired between preview and use.
  const fSourceRetired = fixture();
  const srcPreview = await fSourceRetired.bank.preview(fSourceRetired.window(), 'p', 'a');
  fSourceRetired.source.current.mockImplementationOnce(() => { throw new Error('source-stale'); });
  await expect(fSourceRetired.bank.use(fSourceRetired.window(), 'p', 'a', srcPreview.reference, fSourceRetired.effect)).rejects.toThrow('source-stale');
  expect(fSourceRetired.effect).not.toHaveBeenCalled();
});

it('validates caller window, original window, and active membership inside operation current()', async () => {
  let origLive = true, useLive = true;
  const f = fixture();
  const preview = await f.bank.preview(f.window({ live: () => origLive }), 'p', 'a');
  let capturedCheck!: () => void;
  await f.bank.use(f.window({ live: () => useLive }), 'p', 'a', preview.reference, async (_source, check) => {
    capturedCheck = check;
    check();
    useLive = false;
    expect(() => check()).toThrow('retired');
    useLive = true;
    origLive = false;
    expect(() => check()).toThrow('retired');
    origLive = true;
    check();
  });
  // After use() settles and removes the entry, a saved check() must reject as stale.
  expect(() => capturedCheck()).toThrow('legacy_patch_preview_stale');
});

it('a rejected concurrent use or preview cannot dispose the active original receipt; time does not retire its settlement', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const previewWin = f.window();
  const preview = await f.bank.preview(previewWin, 'p', 'a');
  let done!: () => void, current!: () => void;
  const pending = f.bank.use(f.window(), 'p', 'a', preview.reference, async (_source, check) => {
    current = check;
    await new Promise<void>(resolve => { done = resolve; });
    check();
  });

  // Concurrent use is rejected without disposing.
  await expect(f.bank.use(f.window(), 'p', 'a', preview.reference, f.effect)).rejects.toThrow('legacy_patch_preview_stale');
  expect(f.dispose).not.toHaveBeenCalled();

  // Concurrent preview on the busy window is also rejected and releases its own witness.
  const busyPreviewWin = f.window();
  await expect(f.bank.preview(busyPreviewWin, 'p', 'a')).rejects.toThrow('legacy_patch_preview_stale');
  expect(busyPreviewWin.release).toHaveBeenCalledOnce();
  expect(f.dispose).not.toHaveBeenCalled();

  // Advancing both wall clock and the 5-minute cleanup timer while busy must not dispose.
  f.advance();
  vi.advanceTimersByTime(5 * 60_000);
  expect(f.dispose).not.toHaveBeenCalled();
  expect(previewWin.release).not.toHaveBeenCalled();

  current();
  done();
  await pending;
  expect(f.dispose).toHaveBeenCalledOnce();
  expect(previewWin.release).toHaveBeenCalledOnce();
  expect(f.effect).not.toHaveBeenCalled();
});

it.each(['cancel', 'error'])('releases %s exactly once and permits a fresh preview without replay', async kind => {
  const f = fixture();
  const previewWin = f.window();
  const preview = await f.bank.preview(previewWin, 'p', 'a');
  const useWin = f.window();
  const operation = f.bank.use(useWin, 'p', 'a', preview.reference, async () => { if (kind === 'error') throw new Error('inert Save'); });
  if (kind === 'error') await expect(operation).rejects.toThrow('inert Save'); else await operation;
  expect(f.dispose).toHaveBeenCalledOnce();
  expect(previewWin.release).toHaveBeenCalledOnce();
  expect(useWin.release).toHaveBeenCalledOnce();
  const fresh = await f.bank.preview(f.window(), 'p', 'a');
  expect(fresh.reference).not.toBe(preview.reference);
});

it('replaces an unconsumed prior preview on the same window, and refuses retired windows before capture', async () => {
  const capture = vi.fn(async () => ({ current: vi.fn(), dispose: vi.fn(), ignored: empty }));
  const bank = new LegacyPatchPreviews(capture);
  const key = {}, frame = {};
  const mkWin = (live = true) => ({ key, frame, current: () => { if (!live) throw new Error('retired'); }, release: vi.fn() });

  await expect(bank.preview(mkWin(false), 'p', 'a')).rejects.toThrow('retired');
  expect(capture).not.toHaveBeenCalled();

  const w1 = mkWin();
  const p1 = await bank.preview(w1, 'p', 'a');
  const s1 = await capture.mock.results[0].value;
  const w2 = mkWin();
  const p2 = await bank.preview(w2, 'p', 'a');
  expect(s1.dispose).toHaveBeenCalledOnce();
  expect(w1.release).toHaveBeenCalledOnce();
  expect(p2.reference).not.toBe(p1.reference);
  await expect(bank.use(mkWin(), 'p', 'a', p1.reference, vi.fn())).rejects.toThrow('legacy_patch_preview_stale');
  await expect(bank.use(mkWin(), 'p', 'a', p2.reference, vi.fn())).resolves.toBeUndefined();
});

it('bounds retained previews to 8 distinct windows and frees slots on consumption', async () => {
  const capture = vi.fn(async () => ({ current: vi.fn(), dispose: vi.fn(), ignored: empty }));
  const bank = new LegacyPatchPreviews(capture);
  const windows = Array.from({ length: 9 }, () => ({ key: {}, frame: {}, current: vi.fn(), release: vi.fn() }));
  const previews = [];
  for (let i = 0; i < 8; i++) {
    previews.push(await bank.preview(windows[i], 'p', `a${i}`));
  }
  expect(capture).toHaveBeenCalledTimes(8);

  // 9th distinct window is refused, releases its witness, and does not invoke capture.
  await expect(bank.preview(windows[8], 'p', 'a8')).rejects.toThrow('legacy_patch_preview_stale');
  expect(windows[8].release).toHaveBeenCalledOnce();
  expect(capture).toHaveBeenCalledTimes(8);

  // Replacing an existing window among the 8 still works.
  const replacementWin = { key: windows[0].key, frame: windows[0].frame, current: vi.fn(), release: vi.fn() };
  const replaced = await bank.preview(replacementWin, 'p', 'a0');
  expect(windows[0].release).toHaveBeenCalledOnce();

  // Consuming one frees a slot for the 9th window.
  await bank.use({ key: windows[0].key, frame: windows[0].frame, current: vi.fn(), release: vi.fn() }, 'p', 'a0', replaced.reference, async () => {});
  const ninth = await bank.preview({ key: windows[8].key, frame: windows[8].frame, current: vi.fn(), release: vi.fn() }, 'p', 'a8');
  expect(ninth.reference).toBeTruthy();
});

it('auto-expires unconsumed previews via timer and clears timers on consumption', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const w1 = f.window();
  const p1 = await f.bank.preview(w1, 'p', 'a');
  expect(vi.getTimerCount()).toBe(1);

  vi.advanceTimersByTime(5 * 60_000);
  expect(f.dispose).toHaveBeenCalledOnce();
  expect(w1.release).toHaveBeenCalledOnce();
  await expect(f.bank.use(f.window(), 'p', 'a', p1.reference, f.effect)).rejects.toThrow('legacy_patch_preview_stale');

  // Consuming before expiry clears the timer so nothing fires later.
  const w2 = f.window();
  const p2 = await f.bank.preview(w2, 'p', 'a');
  expect(vi.getTimerCount()).toBe(1);
  await f.bank.use(f.window(), 'p', 'a', p2.reference, async () => {});
  expect(vi.getTimerCount()).toBe(0);
  expect(f.dispose).toHaveBeenCalledTimes(2);
  expect(w2.release).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(5 * 60_000);
  expect(f.dispose).toHaveBeenCalledTimes(2);
  expect(w2.release).toHaveBeenCalledOnce();
});

it('retiring, expiring, superseding, or failing source check during capture cannot publish or clobber a newer receipt', async () => {
  // 1) Retiring window during capture.
  let resolve1!: () => void;
  const f1 = fixture();
  const bank1 = new LegacyPatchPreviews(async (_p, _a, current) => { await new Promise<void>(r => { resolve1 = r; }); current(); return f1.source; });
  const w1 = f1.window();
  const pending1 = bank1.preview(w1, 'p', 'a');
  // Concurrent use while source is not yet captured is refused cleanly.
  await expect(bank1.use(f1.window(), 'p', 'a', 'any', f1.effect)).rejects.toThrow('legacy_patch_preview_stale');
  f1.retire();
  resolve1();
  await expect(pending1).rejects.toThrow('retired');
  expect(w1.release).toHaveBeenCalledOnce();

  // 2) Expiring at exact 300_000ms boundary during capture (even if capture never calls current()) cleans up entry.
  let now = 0;
  const dispose2 = vi.fn();
  const source2 = { current: vi.fn(), dispose: dispose2, ignored: empty };
  const bank2 = new LegacyPatchPreviews(async () => { now = 300_000; return source2; }, () => now);
  const w2 = { key: {}, frame: {}, current: vi.fn(), release: vi.fn() };
  await expect(bank2.preview(w2, 'p', 'a')).rejects.toThrow('legacy_patch_preview_stale');
  expect(dispose2).toHaveBeenCalledOnce();
  expect(w2.release).toHaveBeenCalledOnce();

  // 3) Exact 299_999ms during capture succeeds.
  now = 0;
  const source2ok = { current: vi.fn(), dispose: vi.fn(), ignored: empty };
  const bank2ok = new LegacyPatchPreviews(async (_p, _a, current) => { now = 299_999; current(); return source2ok; }, () => now);
  await expect(bank2ok.preview({ key: {}, frame: {}, current: vi.fn(), release: vi.fn() }, 'p', 'a')).resolves.toMatchObject({ ignored: empty });

  // 4) source.current() throwing post-capture disposes and removes the entry.
  const dispose3 = vi.fn();
  const source3 = { current: vi.fn(() => { throw new Error('source-changed'); }), dispose: dispose3, ignored: empty };
  const bank3 = new LegacyPatchPreviews(async () => source3);
  const w3 = { key: {}, frame: {}, current: vi.fn(), release: vi.fn() };
  await expect(bank3.preview(w3, 'p', 'a')).rejects.toThrow('source-changed');
  expect(dispose3).toHaveBeenCalledOnce();
  expect(w3.release).toHaveBeenCalledOnce();

  // 5) Superseded capture: late resolution/rejection of old capture must reject and MUST NOT delete the newer receipt.
  let resolveOld!: () => void;
  let call = 0;
  const oldSource = { current: vi.fn(), dispose: vi.fn(), ignored: empty };
  const newSource = { current: vi.fn(), dispose: vi.fn(), ignored: empty };
  const sharedKey = {}, sharedFrame = {};
  const bank4 = new LegacyPatchPreviews(async () => {
    if (++call === 1) {
      await new Promise<void>(r => { resolveOld = r; });
      return oldSource;
    }
    return newSource;
  });
  const oldWin = { key: sharedKey, frame: sharedFrame, current: vi.fn(), release: vi.fn() };
  const oldPending = bank4.preview(oldWin, 'p', 'a');
  const newWin = { key: sharedKey, frame: sharedFrame, current: vi.fn(), release: vi.fn() };
  const newer = await bank4.preview(newWin, 'p', 'a');
  resolveOld();
  await expect(oldPending).rejects.toThrow('legacy_patch_preview_stale');
  expect(oldSource.dispose).toHaveBeenCalledOnce();
  expect(newSource.dispose).not.toHaveBeenCalled();
  // Newer receipt must still be intact and usable!
  await expect(bank4.use({ key: sharedKey, frame: sharedFrame, current: vi.fn(), release: vi.fn() }, 'p', 'a', newer.reference, async s => { expect(s).toBe(newSource); })).resolves.toBeUndefined();
  expect(newSource.dispose).toHaveBeenCalledOnce();
});
