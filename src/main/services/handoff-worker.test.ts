import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseHandoff, transitionHandoff, type Handoff } from '../../shared/handoffs';
import { HANDOFF_TRANSFER_DEFAULTS, type HandoffWorktreeManifest } from '../../shared/handoff-manifest';
import { HandoffWorker, HandoffProjectUnavailable, type HandoffWorkerOptions } from './handoff-worker';
import { HandoffSnapshotError } from './handoff-snapshot';
import { HandoffTransferInterrupted } from './handoff-transfer-receiver';
import * as logging from './log-service';
let root: string;
const machine = Array(16).fill('ab').join(':'); const sender = { machine: Array(16).fill('cd').join(':'), agentId: 'sender' }; const target = { machine, agentId: 'receiver' };
beforeEach(async () => { root = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-worker-'))); });
afterEach(() => { vi.useRealTimers(); fs.rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const at = Date.now(); const id = randomUUID();
  let record: Handoff = parseHandoff({ schemaVersion: 1, id, from: sender, to: target, task: { title: 'Continue', brief: 'Do the task' }, mode: 'worktree', manifest: { fileCount: 1, totalBytes: 3, sha256: 'b'.repeat(64) },
    state: 'offered', version: 1, createdAt: at, updatedAt: at, history: [{ state: 'offered', operationId: randomUUID(), at, by: { kind: 'agent', address: sender } }] });
  record = transitionHandoff(record, { state: 'accepted', target, operationId: randomUUID(), at, by: { kind: 'agent', address: target } }, record.version);
  const manifest: HandoffWorktreeManifest = { v: 1, repo: { remote: null, branch: 'main', base: 'a'.repeat(40) }, include: { tracked_changes: true, untracked: true, ignored: [] }, exclude: [],
    files: [{ path: 'work.txt', mode: '100644', size: 3, sha256: 'c'.repeat(64) }], deletions: [], total_bytes: 3, manifest_sha256: 'b'.repeat(64) };
  const order: string[] = [];
  const options: HandoffWorkerOptions = {
    machine, records: () => [record],
    advance: vi.fn(async (current, update) => { record = transitionHandoff(record, { ...update, operationId: randomUUID(), at: Math.max(at, Date.now()), by: { kind: 'machine', machine } }, current.version); order.push(record.state); return record; }),
    authorize: vi.fn(async () => {}), sync: vi.fn(async () => {}), resolve: vi.fn(async () => ({ projectId: 'registered', projectRoot: root, bounds: HANDOFF_TRANSFER_DEFAULTS })),
    stagingRoot: async () => root, request: vi.fn(async () => ({})),
    receive: vi.fn(async (input) => { await input.progress?.(3, 3); return { root: path.join(root, id), manifest }; }),
    acquire: vi.fn(async () => { order.push('scan-history'); return { commit: manifest.repo.base, source: 'bundle' }; }),
    apply: vi.fn(async (input) => { await input.checkpoint({ projectId: 'registered', worktree: path.join(root, 'fresh-worktree'), branch: 'handoff/test', stagingId: id }); order.push('move-complete-tree'); return { worktree: path.join(root, 'fresh-worktree'), branch: 'handoff/test', commit: manifest.repo.base }; }),
    wake: vi.fn(async (_record, _result, admission) => { expect(admission()).toBe(true); order.push('wake'); }),
  };
  const worker = new HandoffWorker(options);
  return { worker, options, id, manifest, order, current: () => record };
}
it('automatically transfers, independently verifies, stages, wakes and records the applied result', async () => {
  const f = fixture(); await f.worker.run(f.id);
  expect(f.current()).toMatchObject({ state: 'applied', result: { agent: target, branch: 'handoff/test', commit: f.manifest.repo.base } });
  expect(f.order).toEqual(['transferring', 'transferring', 'verifying', 'scan-history', 'applying', 'move-complete-tree', 'wake', 'applied']);
  expect(f.options.sync).toHaveBeenCalledWith(f.id); expect(f.options.wake).toHaveBeenCalledTimes(1);
});
it.each(['applied', 'failed'] as const)('keeps the %s outcome and reports it when removing staging fails', async (outcome) => {
  const log = vi.spyOn(logging, 'appLog').mockImplementation(() => {});
  const f = fixture();
  if (outcome === 'failed') vi.mocked(f.options.apply!).mockRejectedValue(new HandoffSnapshotError('git_failed'));
  const remove = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(Object.assign(new Error('private detail'), { code: 'EBUSY' }));
  await f.worker.run(f.id);
  expect(remove).toHaveBeenCalledTimes(1);
  expect(f.current().state).toBe(outcome);
  expect(log).toHaveBeenCalledWith('core:handoff', 'warn', 'Handoff temporary cleanup failed', { meta: { temporary: 'staging', failure: 'busy' } });
});
it('goes on to later terminal records when one staging folder cannot be removed (#5613)', async () => {
  const log = vi.spyOn(logging, 'appLog').mockImplementation(() => {});
  const stuck = fixture(); const later = fixture();
  await stuck.worker.run(stuck.id); await later.worker.run(later.id);
  for (const id of [stuck.id, later.id]) fs.mkdirSync(path.join(root, id));
  const worker = new HandoffWorker({ ...stuck.options, records: () => [stuck.current(), later.current()] });
  vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(Object.assign(new Error('private detail'), { code: 'EBUSY' }));
  await expect(worker.flush()).resolves.toBeUndefined();
  expect(fs.existsSync(path.join(root, stuck.id))).toBe(true);
  expect(fs.existsSync(path.join(root, later.id))).toBe(false);
  expect(log).toHaveBeenCalledWith('core:handoff', 'warn', 'Handoff temporary cleanup failed', { meta: { temporary: 'staging', failure: 'busy' } });
});
it('retries staging cleanup on each sweep but warns once per failure class (#5626)', async () => {
  const f = fixture();
  await f.worker.run(f.id);
  const log = vi.spyOn(logging, 'appLog').mockImplementation(() => {});
  const remove = vi.spyOn(fs.promises, 'rm')
    .mockRejectedValueOnce({ code: 'EBUSY' })
    .mockRejectedValueOnce({ code: 'EBUSY' })
    .mockRejectedValueOnce({ code: 'EPERM' });
  for (let i = 0; i < 4; i++) await f.worker.flush();
  expect(remove).toHaveBeenCalledTimes(4);
  expect(remove).toHaveBeenCalledWith(path.join(root, f.id), {
    recursive: true, force: true, maxRetries: 2, retryDelay: 100,
  });
  expect(log).toHaveBeenCalledTimes(2);
  expect(log).toHaveBeenLastCalledWith('core:handoff', 'warn', 'Handoff temporary cleanup failed', { meta: { temporary: 'staging', failure: 'permission' } });
});
it('does not apply or wake after a receiver-side hash or secret failure', async () => {
  const f = fixture(); vi.mocked(f.options.receive!).mockRejectedValue(new HandoffSnapshotError('secret_blocked', 'fixture.txt'));
  await f.worker.run(f.id);
  expect(f.current()).toMatchObject({ state: 'failed', failure: { step: 'verification', code: 'verification_failed' } });
  expect(f.options.apply).not.toHaveBeenCalled(); expect(f.options.wake).not.toHaveBeenCalled();
  expect(f.current().history.at(-1)?.reason).toContain('fixture.txt');
});
it('fails clearly when no registered project matches, without applying or waking', async () => {
  const f = fixture(); vi.mocked(f.options.resolve).mockRejectedValue(new HandoffProjectUnavailable()); await f.worker.run(f.id);
  expect(f.current()).toMatchObject({ state: 'failed', failure: { step: 'apply', code: 'apply_failed' } });
  expect(f.current().history.at(-1)?.reason).toContain('No matching registered project');
  expect(f.options.receive).not.toHaveBeenCalled(); expect(f.options.wake).not.toHaveBeenCalled();
});
it('retains interrupted receiving data and retries without requiring a new acceptance', async () => {
  const f = fixture(); const receive = f.options.receive!;
  // Canonical native paths can differ in spelling (including Windows drive case).
  f.options.stagingRoot = async () => root + path.sep;
  vi.mocked(receive).mockImplementationOnce(async () => { fs.mkdirSync(path.join(root, f.id)); fs.writeFileSync(path.join(root, f.id, 'partial'), 'saved'); throw new HandoffTransferInterrupted(); });
  await f.worker.run(f.id); expect(f.current().state).toBe('transferring'); expect(fs.existsSync(path.join(root, f.id, 'partial'))).toBe(true);
  await f.worker.run(f.id); expect(f.current().state).toBe('applied'); expect(fs.existsSync(path.join(root, f.id))).toBe(false);
  expect(f.options.wake).toHaveBeenCalledTimes(1);
});
it('expires a stuck resolver and prevents its late continuation from applying or waking', async () => {
  vi.useFakeTimers(); const f = fixture(); f.options.timeoutMs = 50;
  let release!: (value: Awaited<ReturnType<HandoffWorkerOptions['resolve']>>) => void;
  vi.mocked(f.options.resolve).mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
  const pending = f.worker.run(f.id); await vi.advanceTimersByTimeAsync(51); await pending;
  expect(f.current().state).toBe('failed');
  release({ projectId: 'registered', projectRoot: root, bounds: HANDOFF_TRANSFER_DEFAULTS }); await vi.advanceTimersByTimeAsync(0);
  expect(f.options.apply).not.toHaveBeenCalled(); expect(f.options.wake).not.toHaveBeenCalled();
});

it.each(['failed', 'applied'] as const)('joins a continuation still writing after publishing %s when stopped', async (terminal) => {
  vi.useFakeTimers(); const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const publishing = new Promise<void>((resolve) => { entered = resolve; });
  const advanceRecord = vi.mocked(f.options.advance).getMockImplementation()!;
  vi.mocked(f.options.advance).mockImplementation(async (...args) => {
    const record = await advanceRecord(...args);
    if (record.state === terminal) {
      entered();
      await gate;
      await fs.promises.writeFile(path.join(root, 'terminal-callback'), terminal);
    }
    return record;
  });
  if (terminal === 'failed') vi.mocked(f.options.receive!).mockRejectedValue(new HandoffSnapshotError('hash_mismatch'));
  const running = f.worker.run(f.id);
  try {
    await publishing;
    expect(f.current().state).toBe(terminal);
    let stopped = false;
    const stopping = f.worker.stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    release(); await stopping; await running;
    expect(fs.readFileSync(path.join(root, 'terminal-callback'), 'utf8')).toBe(terminal);
    await f.worker.run(f.id);
    expect(f.options.receive).toHaveBeenCalledTimes(1);
  } finally { release(); await running; }
});
it('bounds shutdown of a stuck continuation and prevents another attempt after stop', async () => {
  vi.useFakeTimers(); const f = fixture();
  let release!: (value: Awaited<ReturnType<HandoffWorkerOptions['resolve']>>) => void;
  let entered!: () => void;
  const resolving = new Promise<void>((resolve) => { entered = resolve; });
  vi.mocked(f.options.resolve).mockImplementationOnce(() => { entered(); return new Promise((resolve) => { release = resolve; }); });
  const running = f.worker.run(f.id); await resolving;
  let stopped = false;
  const stopping = f.worker.stop().then(() => { stopped = true; });
  await vi.advanceTimersByTimeAsync(1_999); expect(stopped).toBe(false);
  await vi.advanceTimersByTimeAsync(1); await stopping; expect(stopped).toBe(true);
  await f.worker.run(f.id);
  expect(f.options.resolve).toHaveBeenCalledTimes(1);
  release({ projectId: 'registered', projectRoot: root, bounds: HANDOFF_TRANSFER_DEFAULTS });
  await running;
  expect(f.options.apply).not.toHaveBeenCalled(); expect(f.options.wake).not.toHaveBeenCalled();
});
it('does not expire a resumable transfer after the shutdown deadline (#5729)', async () => {
  vi.useFakeTimers(); const f = fixture();
  vi.mocked(f.options.resolve).mockImplementationOnce(() => new Promise(() => {}));
  const running = f.worker.run(f.id);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.options.resolve).toHaveBeenCalledOnce();
  const stopping = f.worker.stop();
  await vi.advanceTimersByTimeAsync(2_000); await stopping;
  await vi.advanceTimersByTimeAsync(5 * 60_000); await running;
  expect(f.options.advance).not.toHaveBeenCalled();
  expect(f.current().state).toBe('accepted');
});

it('drains an expiry write even after the timed-out work settles (#5729)', async () => {
  vi.useFakeTimers(); const f = fixture(); f.options.timeoutMs = 50;
  let releaseResolver!: () => void;
  const held = new Promise<void>((resolve) => { releaseResolver = resolve; });
  vi.mocked(f.options.resolve).mockImplementationOnce(async () => {
    await held;
    return { projectId: 'registered', projectRoot: root, bounds: HANDOFF_TRANSFER_DEFAULTS };
  });
  let releaseWrite!: () => void;
  const writing = new Promise<void>((resolve) => { releaseWrite = resolve; });
  const advance = vi.mocked(f.options.advance).getMockImplementation()!;
  vi.mocked(f.options.advance).mockImplementationOnce(async (...args) => { await writing; return advance(...args); });
  const running = f.worker.run(f.id);
  await vi.advanceTimersByTimeAsync(50); await running;
  expect(f.options.advance).toHaveBeenCalledOnce();
  releaseResolver(); await vi.advanceTimersByTimeAsync(0);
  let stopped = false;
  const stopping = f.worker.stop().then(() => { stopped = true; });
  try {
    await vi.advanceTimersByTimeAsync(1_999);
    expect(stopped).toBe(false);
  } finally { releaseWrite(); await stopping; }
  expect(f.current().state).toBe('failed');
  expect(f.options.advance).toHaveBeenCalledOnce();
});
it('awaits an in-flight staging cleanup when stopped', async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const remove = vi.spyOn(fs.promises, 'rm').mockImplementationOnce(async () => { await gate; });
  try {
    const running = f.worker.run(f.id);
    await vi.waitFor(() => expect(remove).toHaveBeenCalled());
    let stopped = false;
    const stopping = f.worker.stop().then(() => { stopped = true; });
    await Promise.resolve(); expect(stopped).toBe(false);
    release(); await stopping; await running;
    expect(stopped).toBe(true);
  } finally { release(); remove.mockRestore(); }
});
it('bounds shutdown when staging cleanup never settles', async () => {
  vi.useFakeTimers(); const f = fixture();
  const remove = vi.spyOn(fs.promises, 'rm').mockImplementationOnce(() => new Promise(() => {}));
  try {
    void f.worker.run(f.id);
    await vi.waitFor(() => expect(remove).toHaveBeenCalled());
    let stopped = false;
    const stopping = f.worker.stop().then(() => { stopped = true; });
    await vi.advanceTimersByTimeAsync(1_999); expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1); await stopping; expect(stopped).toBe(true);
    // Let the cancelled attempt's own bounded run finish too.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
  } finally { remove.mockRestore(); }
});

describe('deadlines after acceptance (#4428)', () => {
  const minutes = (count: number) => count * 60_000;
  const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
  const EXPIRED = 'Handoff expired: no progress for 15 minutes after it was accepted.';
  const interrupted = async (): Promise<never> => { throw new HandoffTransferInterrupted(); };
  beforeEach(() => { vi.useFakeTimers(); });

  it.each(['accepted', 'transferring'] as const)('expires a handoff still %s after 15 minutes with no progress, with the reason', async (state) => {
    const f = fixture();
    if (state === 'accepted') vi.mocked(f.options.resolve).mockImplementation(interrupted);
    else vi.mocked(f.options.receive!).mockImplementation(interrupted);
    await f.worker.run(f.id);
    await vi.advanceTimersByTimeAsync(minutes(15) - 1); await f.worker.run(f.id);
    expect(f.current().state).toBe(state);
    await vi.advanceTimersByTimeAsync(1); await f.worker.run(f.id);
    expect(f.current()).toMatchObject({ state: 'failed', failure: { step: 'transfer', code: 'transfer_failed' } });
    expect(f.current().history.at(-1)?.reason).toBe(EXPIRED);
  });

  it('does not expire an interrupted transfer that keeps moving, then does once it stops', async () => {
    const f = fixture(); let bytes = 0; let moving = true;
    vi.mocked(f.options.receive!).mockImplementation(async (input) => {
      if (moving) await input.progress?.(++bytes, 100_000);
      throw new HandoffTransferInterrupted();
    });
    for (let index = 0; index < 8; index++) { await f.worker.run(f.id); await vi.advanceTimersByTimeAsync(minutes(10)); }
    expect(f.current().state).toBe('transferring');
    moving = false;
    await vi.advanceTimersByTimeAsync(minutes(5)); await f.worker.run(f.id);
    expect(f.current().history.at(-1)?.reason).toBe(EXPIRED);
  });

  it('fails a step that is idle for 5 minutes, counting from its last progress, with the reason', async () => {
    const f = fixture();
    vi.mocked(f.options.receive!).mockImplementation(async (input) => {
      await pause(minutes(4)); await input.progress?.(1, 100_000);
      return new Promise<never>(() => {});
    });
    const running = f.worker.run(f.id);
    await vi.advanceTimersByTimeAsync(minutes(9) - 1);
    expect(f.current().state).toBe('transferring');
    await vi.advanceTimersByTimeAsync(1); await running;
    expect(f.current()).toMatchObject({ state: 'failed', failure: { step: 'transfer', code: 'transfer_failed' } });
    expect(f.current().history.at(-1)?.reason).toBe('Handoff expired: no progress for 5 minutes while copying the files.');
  });

  it('counts verification reads as progress and still expires a stalled verification (#5573)', async () => {
    const f = fixture();
    vi.mocked(f.options.receive!).mockImplementation(async (input) => {
      for (let i = 0; i < 3; i++) { await pause(minutes(4)); input.verificationProgress?.(); }
      return new Promise<never>(() => {});
    });
    const running = f.worker.run(f.id);
    await vi.advanceTimersByTimeAsync(minutes(17) - 1);
    expect(f.current().state).toBe('transferring');
    await vi.advanceTimersByTimeAsync(1); await running;
    expect(f.current()).toMatchObject({ state: 'failed', failure: { step: 'verification' } });
    expect(f.options.apply).not.toHaveBeenCalled();
  });

  it('never expires a long handoff that keeps making progress', async () => {
    const f = fixture();
    vi.mocked(f.options.receive!).mockImplementation(async (input) => {
      for (let step = 1; step <= 15; step++) { await pause(minutes(4)); await input.progress?.(step, 100_000); }
      await input.progress?.(3, 3);
      return { root: path.join(root, f.id), manifest: f.manifest };
    });
    vi.mocked(f.options.acquire!).mockImplementation(async (input) => {
      for (let step = 0; step < 5; step++) { await pause(minutes(4)); await input.authorize(); }
      return { commit: f.manifest.repo.base, source: 'bundle' };
    });
    const running = f.worker.run(f.id);
    for (let index = 0; index < 20; index++) { await vi.advanceTimersByTimeAsync(minutes(4)); await f.worker.flush(); }
    await running;
    expect(f.current().state).toBe('applied');
  });

  it('does not count time spent waiting behind two other transfers', async () => {
    const all = [fixture(), fixture(), fixture()];
    const [first, second, third] = all;
    let release = false;
    const worker = new HandoffWorker({ ...first.options, records: () => all.map((f) => f.current()),
      advance: (current, update) => all.find((f) => f.id === current.id)!.options.advance(current, update),
      receive: async (input) => {
        if (input.id !== third.id) for (let step = 1; !release; step++) { await pause(minutes(4)); await input.progress?.(step, 100_000); }
        throw new HandoffTransferInterrupted();
      } });
    await worker.run(third.id);
    const busy = [worker.run(first.id), worker.run(second.id)];
    for (let index = 0; index < 5; index++) { await vi.advanceTimersByTimeAsync(minutes(4)); await worker.run(third.id); }
    release = true; await vi.advanceTimersByTimeAsync(minutes(4)); await Promise.all(busy);
    await worker.run(third.id);
    expect(third.current().state).toBe('transferring');
  });
});
