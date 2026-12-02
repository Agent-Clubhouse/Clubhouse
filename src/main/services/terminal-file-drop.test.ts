import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SEEN_TTL_MS } from './annex-control';
import { createHash } from 'node:crypto';
import { TERMINAL_FILE_DROP_LIMITS as LIMIT } from '../../shared/terminal-file-drop';
import { parseTerminalDropManifest, TERMINAL_DROP_REVALIDATE_MS, TerminalFileDrops, type TerminalDropStage, type TerminalDropTarget } from './terminal-file-drop';
let service: TerminalFileDrops, stage: TerminalDropStage, target: TerminalDropTarget, create: ReturnType<typeof vi.fn>, now: number, live: boolean;
let retired: () => void;
const bytes = Buffer.from('inert binary\0é');
const manifest = () => ({ version: 1, files: [{ name: "human's $(not-a-command).txt", bytes: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') }] });
beforeEach(() => {
  now = 0; live = true;
  stage = { append: vi.fn(async () => {}), finish: vi.fn(async () => ({ text: "\x1b[200~'/host/generated/file-1.txt'\x1b[201~", check: vi.fn() })), remove: vi.fn(async () => {}) };
  target = { onRetired: listener => { retired = listener; return () => {}; }, current: () => { if (!live) throw new Error('retired original terminal'); }, insert: vi.fn((_text, current) => current()) };
  create = vi.fn(async () => stage); service = new TerminalFileDrops({ create }, SEEN_TTL_MS, () => now);
});
afterEach(() => service.dispose());
async function uploaded() { const a = await service.begin('original-pair/pty', manifest(), target); await service.chunk('original-pair/pty', a, 0, 0, bytes.toString('base64'), () => {}); return a; }
it('accepts only bounded manifests and never receives a controller filesystem path', async () => {
  expect(parseTerminalDropManifest(manifest()).files[0].name).toContain('$(not-a-command)');
  for (const name of ['/controller/private.txt', 'C:\\private\\x', 'line\nreturn', '\x1b[201~', '..']) {
    await expect(service.begin('owner', { ...manifest(), files: [{ ...manifest().files[0], name }] }, target)).rejects.toThrow('invalid_manifest');
  }
  await expect(service.begin('owner', { ...manifest(), path: '/controller/private.txt' }, target)).rejects.toThrow('invalid_manifest');
  await expect(service.begin('owner', { version: 1, files: Array(11).fill(manifest().files[0]) }, target)).rejects.toThrow('invalid_manifest');
  expect(create).not.toHaveBeenCalled(); expect(target.insert).not.toHaveBeenCalled();
});
it('inserts once with no submit character; lost replies recover by status only', async () => {
  const a = await uploaded(); const result = await service.commit('original-pair/pty', a, () => {});
  expect(result.state).toBe('inserted'); expect(target.insert).toHaveBeenCalledTimes(1);
  expect(vi.mocked(target.insert).mock.calls[0][0]).not.toMatch(/[\r\n]/);
  expect(await service.status('original-pair/pty', a.operation, () => {})).toEqual(result);
  expect(await service.commit('original-pair/pty', a, () => {})).toEqual(result);
  expect(target.insert).toHaveBeenCalledTimes(1);
});
it('retains uncertain write outcomes and never repeats input', async () => {
  const a = await uploaded(); vi.mocked(target.insert).mockImplementation((_text, current) => { current(); throw new Error('write result lost'); });
  expect(await service.commit('original-pair/pty', a, () => {})).toMatchObject({ state: 'unknown', error: 'terminal_drop_insertion_unknown' });
  await service.commit('original-pair/pty', a, () => {}); await service.status('original-pair/pty', a.operation, () => {});
  expect(target.insert).toHaveBeenCalledTimes(1); expect(stage.remove).not.toHaveBeenCalled();
});
it('refuses a changed principal, token, PTY or shell owner before insertion', async () => {
  const a = await uploaded();
  await expect(service.commit('other-owner', a, () => {})).rejects.toThrow('outcome_unavailable');
  await expect(service.commit('original-pair/pty', { ...a, admission: 'wrong' }, () => {})).rejects.toThrow('outcome_unavailable');
  live = false;
  expect(await service.commit('original-pair/pty', a, () => {})).toMatchObject({ state: 'refused', error: 'terminal_drop_not_inserted' });
  expect(stage.remove).toHaveBeenCalledTimes(1);
  await expect(service.status('other-owner', a.operation, () => {})).rejects.toThrow('outcome_unavailable');
  expect(target.insert).not.toHaveBeenCalled();
});
it('rechecks original authority after deferred file verification and at the final write', async () => {
  const a = await uploaded(); let resume!: () => void;
  vi.mocked(stage.finish).mockImplementation(async () => { await new Promise<void>(resolve => { resume = resolve; }); return { text: 'safe text', check: vi.fn() }; });
  const work = service.commit('original-pair/pty', a, () => {}); await vi.waitFor(() => expect(resume).toBeTypeOf('function'));
  live = false; resume(); expect(await work).toMatchObject({ state: 'refused' }); expect(target.insert).not.toHaveBeenCalled();
});
it('rejects malformed/out-of-order/incomplete bytes without terminal input', async () => {
  const a = await service.begin('owner', manifest(), target);
  for (const [index, offset, data] of [[0, 1, 'YQ=='], [3, 0, 'YQ=='], [0, 0, 'not base64'], [0, 0, ''], [0, 0, 'YR==']] as const)
    await expect(service.chunk('owner', a, index, offset, data, () => {})).rejects.toThrow('invalid_chunk');
  expect(await service.commit('owner', a, () => {})).toMatchObject({ state: 'refused' }); expect(target.insert).not.toHaveBeenCalled();
});
it('reserves shared bytes before concurrent stage creation and rejects capacity without eviction', async () => {
  let resume!: () => void;
  create.mockImplementationOnce(async () => { await new Promise<void>(resolve => { resume = resolve; }); return stage; });
  const huge = { version: 1, files: Array.from({ length: 4 }, (_, i) => ({ name: `${i}.bin`, bytes: LIMIT.reservedBytes / 4, digest: 'a'.repeat(64) })) };
  const first = service.begin('owner', huge, target); await vi.waitFor(() => expect(resume).toBeTypeOf('function'));
  await expect(service.begin('owner', manifest(), target)).rejects.toThrow('busy'); expect(create).toHaveBeenCalledTimes(1); resume(); await first;
});
it('keeps inserted paths usable after upload/receipt expiry and cleans only at retention', async () => {
  const a = await uploaded(); await service.commit('original-pair/pty', a, () => {});
  now = SEEN_TTL_MS; await expect(service.status('original-pair/pty', a.operation, () => {})).rejects.toThrow('outcome_unavailable');
  await service.begin('fresh', manifest(), target); expect(stage.remove).not.toHaveBeenCalled();
  now = LIMIT.retainedMs + 1; await service.begin('fresh', manifest(), target);
  expect(stage.remove).toHaveBeenCalled(); expect(target.insert).toHaveBeenCalledTimes(1);
  await expect(service.commit('original-pair/pty', a, () => {})).rejects.toThrow('outcome_unavailable');
});
it('expired and restarted admissions never become fresh executions', async () => {
  const a = await uploaded(); now = SEEN_TTL_MS;
  await expect(service.commit('original-pair/pty', a, () => {})).rejects.toThrow('outcome_unavailable');
  const restarted = new TerminalFileDrops({ create }, SEEN_TTL_MS, () => now);
  try { await expect(restarted.commit('original-pair/pty', a, () => {})).rejects.toThrow('outcome_unavailable'); } finally { restarted.dispose(); }
  expect(target.insert).not.toHaveBeenCalled();
});

it('reclaims receiving staging on an original-link retirement without input', async () => {
  await uploaded(); live = false; retired();
  const freshTarget = { ...target, current: () => {} };
  await service.begin('fresh', manifest(), freshTarget);
  expect(stage.remove).toHaveBeenCalledTimes(1); expect(target.insert).not.toHaveBeenCalled();
});
it('retains possibly inserted paths and permits same-owner status after the terminal exits', async () => {
  const a = await uploaded(); await service.commit('original-pair/pty', a, () => {});
  live = false; retired();
  expect(await service.status('original-pair/pty', a.operation, () => {})).toMatchObject({ state: 'inserted' });
  await service.begin('fresh', manifest(), { ...target, current: () => {} });
  expect(stage.remove).not.toHaveBeenCalled(); expect(target.insert).toHaveBeenCalledTimes(1);
});

it.each(['commit', 'status'] as const)('B1 retirement detected by %s removes staging before returning a retained refusal', async path => {
  const a = await uploaded(); let release!: () => void, removed = false;
  vi.mocked(stage.remove).mockImplementationOnce(async () => { await new Promise<void>(resolve => { release = resolve; }); removed = true; });
  live = false;
  const result = path === 'commit' ? service.commit('original-pair/pty', a, () => {}) : service.status('original-pair/pty', a.operation, () => {});
  let settled = false; void result.then(() => { settled = true; });
  await vi.waitFor(() => expect(release).toBeTypeOf('function')); expect(settled).toBe(false); release();
  expect(await result).toMatchObject({ state: 'refused', error: 'terminal_drop_not_inserted' }); expect(removed).toBe(true);
  expect(await service.status('original-pair/pty', a.operation, () => {})).toMatchObject({ state: 'refused' });
  now = SEEN_TTL_MS - 1;
  expect(await service.status('original-pair/pty', a.operation, () => {})).toMatchObject({ state: 'refused' });
  expect(stage.remove).toHaveBeenCalledTimes(1); expect(target.insert).not.toHaveBeenCalled();
  now = SEEN_TTL_MS;
  await expect(service.status('original-pair/pty', a.operation, () => {})).rejects.toThrow('outcome_unavailable');
});
it.each(['commit', 'status'] as const)('B1 a retired %s request yields a proven refusal and releases its staging, never input', async path => {
  const a = await uploaded(), current = () => { throw new Error('request retired'); };
  expect(await (path === 'commit' ? service.commit('original-pair/pty', a, current) : service.status('original-pair/pty', a.operation, current))).toMatchObject({ state: 'refused' });
  expect(stage.remove).toHaveBeenCalledTimes(1); expect(target.insert).not.toHaveBeenCalled();
});
it('B1 abandoned undeliverable begin admissions are stage-less refusals and cannot insert later', async () => {
  const a = await uploaded(); await service.abandon('original-pair/pty', a);
  expect(stage.remove).toHaveBeenCalledTimes(1);
  expect(await service.commit('original-pair/pty', a, () => {})).toMatchObject({ state: 'refused' });
  expect(await service.status('original-pair/pty', a.operation, () => {})).toMatchObject({ state: 'refused' });
  expect(target.insert).not.toHaveBeenCalled();
});
it('B1 unknown receipt expiry never claims non-insertion or permits a second write', async () => {
  const a = await uploaded(); vi.mocked(target.insert).mockImplementation((_text, current) => { current(); throw new Error('write disposition unknown'); });
  expect(await service.commit('original-pair/pty', a, () => {})).toMatchObject({ state: 'unknown' });
  await service.abandon('original-pair/pty', a); expect(stage.remove).not.toHaveBeenCalled();
  now = SEEN_TTL_MS - 1; expect(await service.status('original-pair/pty', a.operation, () => {})).toMatchObject({ state: 'unknown' });
  now = SEEN_TTL_MS; await expect(service.status('original-pair/pty', a.operation, () => {})).rejects.toThrow('outcome_unavailable');
  await expect(service.commit('original-pair/pty', a, () => {})).rejects.toThrow('outcome_unavailable');
  expect(target.insert).toHaveBeenCalledTimes(1); expect(stage.remove).not.toHaveBeenCalled();
});

it('B1 retained refused receipts release their byte reservation without becoming actionable', async () => {
  const huge = { version: 1, files: Array.from({ length: 4 }, (_, i) => ({ name: `${i}.bin`, bytes: LIMIT.reservedBytes / 4, digest: 'a'.repeat(64) })) };
  const a = await service.begin('owner', huge, target); live = false;
  expect(await service.status('owner', a.operation, () => {})).toMatchObject({ state: 'refused' });
  await service.begin('fresh', manifest(), { ...target, current: () => {} });
  expect(await service.status('owner', a.operation, () => {})).toMatchObject({ state: 'refused' });
  expect(target.insert).not.toHaveBeenCalled(); expect(stage.remove).toHaveBeenCalledTimes(1);
});

it('B1 an already-retired stage returns its retained refusal even when the old request is retired too', async () => {
  const a = await uploaded(); live = false; retired(); const current = () => { throw new Error('old request retired'); };
  expect(await service.commit('original-pair/pty', a, current)).toMatchObject({ state: 'refused' });
  expect(await service.status('original-pair/pty', a.operation, current)).toMatchObject({ state: 'refused' });
  expect(stage.remove).toHaveBeenCalledTimes(1); expect(target.insert).not.toHaveBeenCalled();
});

it('B1 retirement in the final pre-write fence is refused before the native insertion attempt', async () => {
  const a = await uploaded(), nativeWrite = vi.fn();
  vi.mocked(target.insert).mockImplementation((text, current) => { live = false; current(); nativeWrite(text); });
  expect(await service.commit('original-pair/pty', a, () => {})).toMatchObject({ state: 'refused' });
  expect(nativeWrite).not.toHaveBeenCalled(); expect(stage.remove).toHaveBeenCalledTimes(1);
});

// #4107: a receiving admission whose original target has gone is retired by a bounded check, with no request arriving.
const STEP = TERMINAL_DROP_REVALIDATE_MS;
async function tick(ms: number) { now += ms; await vi.advanceTimersByTimeAsync(ms); }
it('a stale target retires at the next bounded check without any request, releasing staging and the reservation once, with no insertion', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const a = await uploaded();
    await tick(STEP); expect(stage.remove).not.toHaveBeenCalled(); // healthy: untouched
    live = false;
    await tick(STEP);
    expect(stage.remove).toHaveBeenCalledTimes(1); expect(target.insert).not.toHaveBeenCalled();
    await tick(STEP * 4); expect(stage.remove).toHaveBeenCalledTimes(1);
    // The reservation is back: a batch that needs all of it is admitted.
    const huge = { version: 1, files: Array.from({ length: 4 }, (_, i) => ({ name: `${i}.bin`, bytes: LIMIT.reservedBytes / 4, digest: 'a'.repeat(64) })) };
    await service.begin('fresh', huge, { ...target, current: () => {} });
    // The owner still reads a retained refusal, and commit can never insert.
    expect(await service.status('original-pair/pty', a.operation, () => {})).toMatchObject({ state: 'refused', error: 'terminal_drop_not_inserted' });
    expect(await service.commit('original-pair/pty', a, () => {})).toMatchObject({ state: 'refused' });
    expect(target.insert).not.toHaveBeenCalled(); expect(stage.remove).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});
it('a stale target and a request arriving together release once and never insert', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const a = await uploaded(); live = false;
    let gate!: () => void;
    vi.mocked(stage.remove).mockImplementation(() => new Promise<void>(resolve => { gate = resolve; }));
    const timerCheck = tick(STEP);
    await vi.waitFor(() => expect(gate).toBeTypeOf('function'));
    const commit = service.commit('original-pair/pty', a, () => {});
    const status = service.status('original-pair/pty', a.operation, () => {});
    gate(); await timerCheck;
    expect(await commit).toMatchObject({ state: 'refused' }); expect(await status).toMatchObject({ state: 'refused' });
    expect(stage.remove).toHaveBeenCalledTimes(1); expect(target.insert).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
it('a request already in flight when the check fires finishes first, then the check sees what it left', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const a = await uploaded(); let resume!: () => void;
    vi.mocked(stage.finish).mockImplementation(async () => { await new Promise<void>(resolve => { resume = resolve; }); return { text: 'safe text', check: vi.fn() }; });
    const work = service.commit('original-pair/pty', a, () => {}); await vi.waitFor(() => expect(resume).toBeTypeOf('function'));
    live = false; const check = tick(STEP); resume();
    expect(await work).toMatchObject({ state: 'refused' }); await check;
    expect(stage.remove).toHaveBeenCalledTimes(1); expect(target.insert).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
it('healthy and settled drops keep their TTL, receipt and retention: the check retires nothing it should not', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const healthy = await uploaded();
    for (let i = 0; i < 5; i++) await tick(STEP);
    expect(stage.remove).not.toHaveBeenCalled();
    const inserted = await service.commit('original-pair/pty', healthy, () => {});
    expect(inserted.state).toBe('inserted');
    live = false; await tick(STEP * 3);
    // A settled insertion is never retired or removed by a stale target; its receipt stays readable.
    expect(stage.remove).not.toHaveBeenCalled(); expect(target.insert).toHaveBeenCalledTimes(1);
    expect(await service.status('original-pair/pty', inserted.operation, () => {})).toMatchObject({ state: 'inserted' });
  } finally { vi.useRealTimers(); }
});
it('a receiving drop that stays healthy still expires at its TTL as before', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const a = await uploaded();
    for (let waited = 0; waited <= SEEN_TTL_MS; waited += STEP) await tick(STEP);
    await tick(STEP);
    expect(stage.remove).toHaveBeenCalledTimes(1);
    await expect(service.commit('original-pair/pty', a, () => {})).rejects.toThrow('outcome_unavailable');
  } finally { vi.useRealTimers(); }
});
it('the check timer does not keep the process alive and is cleared on dispose', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await uploaded();
    expect(vi.getTimerCount()).toBe(1);
    service.dispose(); expect(vi.getTimerCount()).toBe(0);
    live = false; await tick(STEP * 4); expect(stage.remove).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
  live = true;
  const unref = vi.fn();
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => ({ unref })) as never);
  try { await uploaded(); expect(unref).toHaveBeenCalled(); } finally { spy.mockRestore(); service.dispose(); }
});
it('request traffic cannot postpone the look: refused begins less than a check apart still retire a stale target on time', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await uploaded(); live = false;
    for (let i = 0; i < 10; i++) {
      await tick(STEP - 1000);
      // Refused after its own sweep ran (which reschedules): the first check passes, the second does not.
      let checks = 0;
      const stale = { ...target, current: () => { if (++checks > 1) throw new Error('retired original terminal'); } };
      await expect(service.begin('other', manifest(), stale)).rejects.toThrow('retired original terminal');
      if (vi.mocked(stage.remove).mock.calls.length) break;
    }
    expect(stage.remove).toHaveBeenCalledTimes(1); expect(target.insert).not.toHaveBeenCalled();
    // Ten rounds of 4 s would have been 40 s; the look is bounded to one period plus the last round.
    expect(now).toBeLessThanOrEqual(STEP * 2);
  } finally { vi.useRealTimers(); }
});
it('one record whose cleanup fails neither stops the others nor the next look, and is retried', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const second: TerminalDropStage = { append: vi.fn(async () => {}), finish: vi.fn(), remove: vi.fn(async () => {}) } as never;
    await uploaded();
    create.mockImplementationOnce(async () => second);
    await service.begin('second-owner', manifest(), target);
    live = false;
    vi.mocked(stage.remove).mockRejectedValueOnce(new Error('disk busy'));
    await tick(STEP);
    expect(stage.remove).toHaveBeenCalledTimes(1); expect(second.remove).toHaveBeenCalledTimes(1);
    await tick(STEP);
    expect(stage.remove).toHaveBeenCalledTimes(2); // retried by a later look, which still ran
    await tick(STEP * 3); expect(stage.remove).toHaveBeenCalledTimes(2); expect(second.remove).toHaveBeenCalledTimes(1);
    expect(target.insert).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
