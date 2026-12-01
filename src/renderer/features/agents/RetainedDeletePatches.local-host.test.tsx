/** Models the supported macOS presentation on every test OS. Disposable storage + mounted child/read port. No agent, IPC, native Save or delete executor. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { webcrypto } from 'node:crypto';
import { DELETE_PATCH_LIMITS, DeletePatchArtifacts } from '../../../main/services/delete-patch-artifacts';
import type { RetainedDeletePatchPort } from './RetainedDeletePatches';
import { AboutSettingsView } from '../settings/AboutSettingsView';
vi.mock('../settings/RemoteAppSettingsPanel', () => ({ RemoteAppSettingsPanel: () => null }));
vi.mock('../settings/RemoteHostAvailabilityPanel', () => ({ RemoteHostAvailabilityPanel: () => null }));
vi.mock('../settings/RemoteStartupStatusPanel', () => ({ RemoteStartupStatusPanel: () => null }));

it.each(['cancelled', 'permission', 'expiry'] as const)('recovers an absent agent’s retained file after storage reopen and fences %s during read/Save', async outcome => {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'patch-local-human-'));
  const root = path.join(temporary, 'artifacts'), source = path.join(temporary, 'disposable-source');
  const bytes = Buffer.from('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+retained\n');
  const owner = { host: 'original-host', requester: 'session-only-person', pairing: 'prior-process-session' };
  let clock = Date.now(), elapsed = 0, active = true, arm = false;
  const current = () => { if (!active) throw new Error('human_window_retired'); };
  const options = { root, now: () => clock, monotonicNow: () => elapsed,
    inspectDirectory: async (directory: string) => {
      expect((await fs.lstat(directory)).isDirectory()).toBe(true);
      if (arm && directory !== root) { arm = false; if (outcome === 'permission') active = false; else if (outcome === 'expiry') { clock += DELETE_PATCH_LIMITS.ttlMs; elapsed += DELETE_PATCH_LIMITS.ttlMs; } }
    },
    // Windows fixture injects durability only; it does not prove production ACL/fsync support.
    ...(process.platform === 'win32' && { syncDirectory: async () => {} }),
  };
  let service = new DeletePatchArtifacts(options);
  let view: ReturnType<typeof render> | undefined;
  const priorApi = window.clubhouse;
  try {
    await fs.mkdir(source); await fs.writeFile(path.join(source, 'a'), bytes);
    const artifact = await service.publish(owner, { operationEpoch: 'old-process', intentId: 'original-reviewed-intent', reviewedDigest: 'a'.repeat(64), worktreeVersion: 'b'.repeat(64),
      output: { format: 'plain-patch', target: { projectId: 'original-project', agentId: 'already-absent-agent' } } }, bytes, current);
    await service.close();
    await fs.rm(source, { recursive: true }); // Only this test's disposable source; no agent/removal service is called.
    service = new DeletePatchArtifacts(options);
    const api: RetainedDeletePatchPort = {
      list: () => service.listForLocalHuman(current),
      read: async (id, offset, length) => { const chunk = await service.readForLocalHuman(id, offset, length, current); return { ...chunk, data: chunk.data.toString('base64') }; },
      save: vi.fn(async actual => { expect(Buffer.from(actual)).toEqual(bytes); return { state: 'cancelled' }; }),
    };
    Object.defineProperty(crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
    window.clubhouse = { ...priorApi, app: { ...priorApi.app, getVersion: vi.fn(async () => 'fixture-version'), getArchInfo: vi.fn(async () => ({ arch: 'fixture', platform: 'darwin', rosetta: false })), getCliInstallStatus: vi.fn(async () => ({ supported: false, installed: false })) },
      agent: { ...priorApi.agent, listRecoveredPatches: api.list, readRecoveredPatch: (id, offset, length) => api.read(id, offset, length, new AbortController().signal),
        saveRecoveredPatch: reference => { expect(reference).toEqual(artifact); return api.save(bytes, `${artifact.id}.patch`, reference); } } } as typeof window.clubhouse;
    view = render(<AboutSettingsView />);
    expect(api.save).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Show recovered patches' }));
    const button = await screen.findByRole('button', { name: 'Save plain patch' });
    expect(screen.getByText(/already-absent-agent/)).toBeInTheDocument();
    expect(api.save).not.toHaveBeenCalled(); await expect(fs.stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
    // No durable saved-pairing incarnation is fabricated by this local access.
    expect(await service.status({ ...owner, pairing: 'new-process-session' }, artifact.id, current)).toEqual({ state: 'unknown' });
    arm = outcome !== 'cancelled'; fireEvent.click(button);
    if (outcome === 'cancelled') {
      await screen.findByText(/Save cancelled/);
      expect(api.save).toHaveBeenCalledOnce();
      const retained = await service.readForLocalHuman(artifact.id, 0, bytes.length, current);
      expect(retained.data).toEqual(bytes); expect(retained.artifact).toEqual(artifact);
    } else {
      await screen.findByText(/file could not be saved/); expect(api.save).not.toHaveBeenCalled();
      if (outcome === 'permission') expect((await service.readForLocalHuman(artifact.id, 0, bytes.length, () => {})).data).toEqual(bytes);
      else expect(await service.listForLocalHuman(() => {})).toEqual([]);
    }
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.queryByText('Saved on this computer.')).toBeNull();
  } finally {
    await act(async () => view?.unmount()); await service.close(); window.clubhouse = priorApi; await fs.rm(temporary, { recursive: true, force: true });
  }
});
