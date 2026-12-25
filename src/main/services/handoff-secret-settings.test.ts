import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ dir: '', ready: true, receipt: vi.fn(), projects: [] as Array<{ id: string; path: string }> }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
vi.mock('./project-store', () => ({ peekProjects: async () => state.projects }));
vi.mock('./actions', () => ({ actionsReady: () => state.ready, recordExternalRun: state.receipt }));
vi.mock('../telemetry/persist', () => ({ persist: { recovery: vi.fn(), timed: (_area: string, work: () => Promise<void>) => work() } }));
import * as settingsAudit from './settings-audit';
import * as metadataRead from './handoff-metadata-read';
import {
  HandoffSecretPolicy,
  getHandoffSecretSettings,
  inspectHandoffSecretExceptionCount,
  setHandoffSecretSettings,
  isTrustedHandoffSecretPolicy,
  _resetHandoffSecretSettingsForTesting,
} from './handoff-secret-settings';
const set = (names: unknown, id = 'project') => settingsAudit.withSettingsSurface('ui', undefined, () => setHandoffSecretSettings(id, names));
const token = `ghp_${'a'.repeat(36)}`;
beforeEach(() => {
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-secret-policy-'));
  state.projects = [{ id: 'project', path: path.join(state.dir, 'project') }, { id: 'other', path: path.join(state.dir, 'other') }];
  state.ready = true; state.receipt.mockReset().mockResolvedValue(undefined); _resetHandoffSecretSettingsForTesting();
});
afterEach(() => { vi.restoreAllMocks(); removeTestTempDirSync(state.dir); });
describe('person-controlled handoff exceptions', () => {
  it('requires a person UI origin, a registered valid project, and exact bounded unique sorted paths', async () => {
    await expect(setHandoffSecretSettings('project', ['fixture.txt'])).rejects.toThrow('Only the person');
    for (const surface of ['mcp', 'dispatcher', 'annex_desktop', 'mobile'] as const) {
      await expect(settingsAudit.withSettingsSurface(surface, 'agent', () => setHandoffSecretSettings('project', ['fixture.txt']))).rejects.toThrow('Only the person');
    }
    await expect(settingsAudit.withSettingsSurface('ui', 'agent', () => setHandoffSecretSettings('project', ['fixture.txt']))).rejects.toThrow('Only the person');

    for (const bad of [null, 'fixture.txt', {}, ['../outside'], ['.git/config'], ['fixtures/**'], ['file', 'file'], ['C:token'], ['a\\b']]) {
      await expect(set(bad)).rejects.toThrow('exact relative');
    }
    const distinct101 = Array.from({ length: 101 }, (_, i) => `file-${i}.txt`);
    await expect(set(distinct101)).rejects.toThrow('exact relative');

    for (const invalidId of ['', '__proto__', 'x'.repeat(129)]) {
      await expect(set(['fixture.txt'], invalidId)).rejects.toThrow('Invalid project.');
      await expect(getHandoffSecretSettings(invalidId)).rejects.toThrow('Invalid project.');
      await expect(HandoffSecretPolicy.forProject(invalidId)).rejects.toThrow('Invalid project.');
    }
    await expect(set(['fixture.txt'], 'missing')).rejects.toThrow('registered project');
    await expect(getHandoffSecretSettings('missing')).rejects.toThrow('registered project');
    await expect(HandoffSecretPolicy.forProject('missing')).rejects.toThrow('registered project');
    expect(state.receipt).not.toHaveBeenCalled();

    // Exact 100 distinct paths accepted and stored sorted.
    const distinct100 = Array.from({ length: 100 }, (_, i) => `file-${String(99 - i).padStart(2, '0')}.txt`);
    const saved100 = await set(distinct100);
    expect(saved100.notSecretPaths).toEqual([...distinct100].sort());

    // Exact 32 KiB serialized paths accepted; 32 KiB + 1 rejected.
    const base: string[] = [];
    let i = 0;
    while (Buffer.byteLength(JSON.stringify(base)) < 32 * 1024 - 1100) {
      base.push(`p${String(i++).padStart(2, '0')}/${'a'.repeat(500)}`);
    }
    const remaining = 32 * 1024 - Buffer.byteLength(JSON.stringify(base));
    const exactBytes = [...base, 'z'.repeat(remaining - 3)];
    expect(Buffer.byteLength(JSON.stringify(exactBytes))).toBe(32 * 1024);
    await expect(set(exactBytes)).resolves.toMatchObject({ notSecretPaths: expect.any(Array) });

    const overBytes = [...base, 'z'.repeat(remaining - 2)];
    expect(Buffer.byteLength(JSON.stringify(overBytes))).toBe(32 * 1024 + 1);
    await expect(set(overBytes)).rejects.toThrow('exact relative');
  });
  it('persists confirmation before granting, audits settings changes, scopes to this project and survives restart', async () => {
    const auditSpy = vi.spyOn(settingsAudit, 'auditChanged').mockResolvedValue(undefined);
    state.receipt.mockImplementationOnce(async () => expect((await getHandoffSecretSettings('project')).notSecretPaths).toEqual([]));
    const settings = await set(['b.txt', 'a.txt']);
    expect(settings.notSecretPaths).toEqual(['a.txt', 'b.txt']);
    expect(settings.historyActionIds).toHaveLength(1);
    expect(auditSpy).toHaveBeenCalledWith('project', 'handoff.not_secret_paths', 'project');
    expect(state.receipt).toHaveBeenCalledWith(expect.objectContaining({
      externalSource: 'handoff_secret',
      owner: { kind: 'user' },
      outcome: 'done',
      reason: 'Person confirmed non-secret paths for project project.',
      steps: [expect.objectContaining({ detail: 'a.txt\nb.txt' })],
    }));
    _resetHandoffSecretSettingsForTesting();
    expect((await getHandoffSecretSettings('project')).notSecretPaths).toEqual(['a.txt', 'b.txt']);
    expect((await HandoffSecretPolicy.forProject('project')).scan('a.txt', Buffer.from(token))).toEqual([]);
    expect((await HandoffSecretPolicy.forProject('other')).scan('a.txt', Buffer.from(token))).not.toEqual([]);
    expect((await HandoffSecretPolicy.forProject('project')).scan('other/a.txt', Buffer.from(token))).not.toEqual([]);

    // Clearing all exceptions records the removal detail message.
    await set([]);
    expect(state.receipt).toHaveBeenLastCalledWith(expect.objectContaining({
      reason: 'Person confirmed non-secret paths for project project.',
      steps: [expect.objectContaining({ detail: 'All handoff secret exceptions removed.' })],
    }));
  });
  it('caps confirmation historyActionIds at 20 entries, keeping newest first', async () => {
    const seenIds: string[] = [];
    let last: Awaited<ReturnType<typeof setHandoffSecretSettings>> | undefined;
    for (let i = 0; i < 21; i++) {
      last = await set([`f-${i}.txt`]);
      seenIds.push(last.historyActionIds[0]);
    }
    expect(last!.historyActionIds).toEqual(seenIds.slice(-20).reverse());
    expect(last!.historyActionIds).not.toContain(seenIds[0]);
  });
  it('keeps failed audit or failed save from granting an exception', async () => {
    state.ready = false; await expect(set(['fixture.txt'])).rejects.toThrow('Action history'); state.ready = true;
    state.receipt.mockRejectedValueOnce(new Error('disk failed')); await expect(set(['fixture.txt'])).rejects.toThrow('disk failed');
    expect((await getHandoffSecretSettings('project')).notSecretPaths).toEqual([]);
    const write = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('rename failed'));
    await expect(set(['fixture.txt'])).rejects.toThrow(); write.mockRestore();
    expect((await getHandoffSecretSettings('project')).notSecretPaths).toEqual([]);
  });
  it('invalidates captured policy immediately on revocation and refuses forged policies', async () => {
    await set(['fixture.txt']); const captured = await HandoffSecretPolicy.forProject('project');
    expect(isTrustedHandoffSecretPolicy(captured)).toBe(true);
    expect(isTrustedHandoffSecretPolicy({ scan: () => [] })).toBe(false);
    await set([]);
    expect(() => captured.scan('fixture.txt', Buffer.from(token))).toThrow('policy changed');
    await expect(captured.recordUse(randomUUID(), 'sender')).rejects.toThrow('policy changed');
  });
  it('audits actual exception use, validates handoff UUID, deduplicates and caps history, and rechecks policy', async () => {
    await set(['b.txt', 'a.txt']);
    const policy = await HandoffSecretPolicy.forProject('project');
    // Unused policy recordUse is a no-op (does not validate handoffId or emit receipt).
    const beforeCalls = state.receipt.mock.calls.length;
    await policy.recordUse('not-a-uuid', 'sender');
    expect(state.receipt.mock.calls.length).toBe(beforeCalls);

    expect(policy.scan('b.txt', Buffer.from(token))).toEqual([]);
    expect(policy.scan('a.txt', Buffer.from(token))).toEqual([]);
    expect(policy.usedPaths()).toEqual(['a.txt', 'b.txt']);

    const validId = randomUUID();
    for (const badId of ['not-a-uuid', `x-${validId}`, `${validId}-x`, `g${validId.slice(1)}`]) {
      await expect(policy.recordUse(badId, 'receiver')).rejects.toThrow('Invalid handoff audit identity.');
    }

    await policy.recordUse(validId, 'receiver');
    expect(state.receipt).toHaveBeenLastCalledWith(expect.objectContaining({
      id: expect.stringMatching(new RegExp(`^handoff-secret:${validId}:receiver:[0-9a-f]{16}:[0-9a-f-]{36}$`)),
      reason: 'Handoff used confirmed non-secret paths for project project.',
      steps: [expect.objectContaining({ detail: 'b.txt\na.txt' })],
    }));
    expect(JSON.stringify(state.receipt.mock.calls)).not.toContain(token);

    const afterFirstUse = await getHandoffSecretSettings('project');
    const useActionId = afterFirstUse.historyActionIds[0];
    expect(useActionId).toMatch(new RegExp(`^handoff-secret:${validId}:receiver:`));
    expect(afterFirstUse.historyActionIds).toHaveLength(2);

    // Repeating the same handoffId + side deduplicates instead of duplicating in historyActionIds.
    const otherId = randomUUID();
    await policy.recordUse(otherId, 'sender');
    await policy.recordUse(validId, 'receiver');
    const afterDedup = await getHandoffSecretSettings('project');
    expect(afterDedup.historyActionIds[0]).toBe(useActionId);
    expect(afterDedup.historyActionIds.filter((id) => id === useActionId)).toHaveLength(1);
    expect(afterDedup.historyActionIds).toHaveLength(3);

    // Recording >20 uses caps historyActionIds at 20 with newest-first ordering and oldest entries evicted.
    const useIds: string[] = [];
    for (let i = 0; i < 20; i++) {
      const id = randomUUID();
      useIds.push(id);
      await policy.recordUse(id, 'sender');
    }
    const cappedHistory = (await getHandoffSecretSettings('project')).historyActionIds;
    expect(cappedHistory).toHaveLength(20);
    expect(cappedHistory[0]).toContain(useIds[19]);
    expect(cappedHistory[19]).toContain(useIds[0]);
    expect(cappedHistory).not.toContain(useActionId);

    // Revoking policy while recordUse is queued behind set([]) on the serial lock is caught inside store().set.
    let releaseRevoke!: () => void;
    let revokeStarted!: () => void;
    let useReceiptDone!: () => void;
    const revokeInFlight = new Promise<void>((resolve) => { revokeStarted = resolve; });
    const useReceiptFinished = new Promise<void>((resolve) => { useReceiptDone = resolve; });
    state.receipt
      .mockImplementationOnce(async () => {
        revokeStarted();
        await new Promise<void>((resolve) => { releaseRevoke = resolve; });
      })
      .mockImplementationOnce(async () => {
        useReceiptDone();
      });
    const revokePromise = set([]);
    await revokeInFlight;
    // recordUse's receipt completes while the old policy is still committed, then queues on store().set.
    const queuedHandoffId = randomUUID();
    const queuedUsePromise = policy.recordUse(queuedHandoffId, 'sender');
    await useReceiptFinished;
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseRevoke();
    await revokePromise;
    await expect(queuedUsePromise).rejects.toThrow('policy changed');
    // The aborted recordUse must not have written its actionId into the revoked policy's history.
    expect((await getHandoffSecretSettings('project')).historyActionIds.some((id) => id.includes(queuedHandoffId))).toBe(false);

    // Re-arm exceptions and verify revoking during receipt also fails closed without a second write.
    await set(['b.txt']);
    const freshPolicy = await HandoffSecretPolicy.forProject('project');
    expect(freshPolicy.scan('b.txt', Buffer.from(token))).toEqual([]);
    const renameSpy = vi.spyOn(fs.promises, 'rename');
    state.receipt.mockImplementationOnce(async () => { await set([]); });
    await expect(freshPolicy.recordUse(randomUUID(), 'sender')).rejects.toThrow('policy changed');
    // Only the set([]) write occurred, not a subsequent recordUse save.
    expect(renameSpy).toHaveBeenCalledTimes(1);
  });
  it('inspects saved exception counts passively with the 8 MiB read bound', async () => {
    const readSpy = vi.spyOn(metadataRead, 'readHandoffMetadata');
    expect(inspectHandoffSecretExceptionCount('project')).toBe(0);
    expect(readSpy).toHaveBeenCalledWith('handoff-secret-settings.json', 8 * 1024 * 1024);

    await set(['a.txt', 'b.txt']);
    expect(inspectHandoffSecretExceptionCount('project')).toBe(2);
    expect(inspectHandoffSecretExceptionCount('other')).toBe(0);

    fs.writeFileSync(path.join(state.dir, 'handoff-secret-settings.json'), '{broken');
    expect(() => inspectHandoffSecretExceptionCount('project')).toThrow();
  });
  it('fails closed on corrupt or schema-invalid saved policy without overwriting evidence', async () => {
    const file = path.join(state.dir, 'handoff-secret-settings.json');
    fs.writeFileSync(file, '{broken');
    await expect(getHandoffSecretSettings('project')).rejects.toThrow('unreadable');
    await expect(set(['fixture.txt'])).rejects.toThrow('unreadable');
    expect(fs.readFileSync(file, 'utf8')).toBe('{broken'); expect(state.receipt).not.toHaveBeenCalled();

    const rev = randomUUID();
    const validAction = `handoff-secret:${'a'.repeat(256 - 'handoff-secret:'.length)}`;
    expect(validAction.length).toBe(256);

    // Exact valid boundaries (20 historyActionIds, 256-char actionId) load cleanly.
    _resetHandoffSecretSettingsForTesting();
    fs.writeFileSync(file, JSON.stringify({
      v: 1,
      projects: {
        project: {
          revision: rev,
          notSecretPaths: ['fixture.txt'],
          historyActionIds: [validAction, ...Array.from({ length: 19 }, (_, i) => `handoff-secret:${i}`)],
        },
      },
    }));
    expect((await getHandoffSecretSettings('project')).historyActionIds).toHaveLength(20);

    const invalidFiles: unknown[] = [
      { v: 1, projects: { '': { revision: rev, notSecretPaths: [], historyActionIds: [] } } },
      { v: 1, projects: { project: null } },
      { v: 1, projects: { project: 'bad' } },
      { v: 1, projects: { project: { revision: rev, notSecretPaths: [], historyActionIds: [], extra: true } } },
      { v: 1, projects: { project: { revision: `x-${rev}`, notSecretPaths: [], historyActionIds: [] } } },
      { v: 1, projects: { project: { revision: `${rev}-x`, notSecretPaths: [], historyActionIds: [] } } },
      { v: 1, projects: { project: { revision: `g${rev.slice(1)}`, notSecretPaths: [], historyActionIds: [] } } },
      { v: 1, projects: { project: { revision: rev, notSecretPaths: [], historyActionIds: 'not-array' } } },
      { v: 1, projects: { project: { revision: rev, notSecretPaths: [], historyActionIds: Array.from({ length: 21 }, (_, i) => `handoff-secret:${i}`) } } },
      { v: 1, projects: { project: { revision: rev, notSecretPaths: [], historyActionIds: [123] } } },
      { v: 1, projects: { project: { revision: rev, notSecretPaths: [], historyActionIds: ['other-prefix:1'] } } },
      { v: 1, projects: { project: { revision: rev, notSecretPaths: [], historyActionIds: [`${validAction}x`] } } },
      { v: 1, projects: { project: { revision: rev, notSecretPaths: ['../escape'], historyActionIds: [] } } },
    ];
    for (const payload of invalidFiles) {
      _resetHandoffSecretSettingsForTesting();
      fs.writeFileSync(file, JSON.stringify(payload));
      await expect(getHandoffSecretSettings('project')).rejects.toThrow();
    }
    // Passive inspection directly invokes parseFile and must throw the validation error on null policy (not TypeError).
    fs.writeFileSync(file, JSON.stringify({ v: 1, projects: { project: null } }));
    expect(() => inspectHandoffSecretExceptionCount('project')).toThrow('Invalid handoff secret settings.');
  });
});
