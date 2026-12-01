import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SEEN_TTL_MS } from './annex-control';
import { createHash } from 'node:crypto';
import { TERMINAL_FILE_DROP_LIMITS as LIMIT } from '../../shared/terminal-file-drop';
import { parseTerminalDropManifest, TerminalFileDrops, type TerminalDropStage, type TerminalDropTarget } from './terminal-file-drop';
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
  expect(service.status('original-pair/pty', a.operation, () => {})).toEqual(result);
  expect(await service.commit('original-pair/pty', a, () => {})).toEqual(result);
  expect(target.insert).toHaveBeenCalledTimes(1);
});
it('retains uncertain write outcomes and never repeats input', async () => {
  const a = await uploaded(); vi.mocked(target.insert).mockImplementation(() => { throw new Error('write result lost'); });
  expect(await service.commit('original-pair/pty', a, () => {})).toMatchObject({ state: 'unknown', error: 'terminal_drop_insertion_unknown' });
  await service.commit('original-pair/pty', a, () => {}); service.status('original-pair/pty', a.operation, () => {});
  expect(target.insert).toHaveBeenCalledTimes(1); expect(stage.remove).not.toHaveBeenCalled();
});
it('refuses a changed principal, token, PTY or shell owner before insertion', async () => {
  const a = await uploaded();
  await expect(service.commit('other-owner', a, () => {})).rejects.toThrow('outcome_unavailable');
  await expect(service.commit('original-pair/pty', { ...a, admission: 'wrong' }, () => {})).rejects.toThrow('outcome_unavailable');
  live = false;
  await expect(service.commit('original-pair/pty', a, () => {})).rejects.toThrow('retired');
  expect(() => service.status('other-owner', a.operation, () => {})).toThrow('outcome_unavailable');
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
  now = SEEN_TTL_MS; expect(() => service.status('original-pair/pty', a.operation, () => {})).toThrow('outcome_unavailable');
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
  expect(service.status('original-pair/pty', a.operation, () => {})).toMatchObject({ state: 'inserted' });
  await service.begin('fresh', manifest(), { ...target, current: () => {} });
  expect(stage.remove).not.toHaveBeenCalled(); expect(target.insert).toHaveBeenCalledTimes(1);
});
