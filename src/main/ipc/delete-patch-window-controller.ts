/** Main-private held review/controller. Actual IPC registration and executor advertisement remain separate. */
import type { IpcMainInvokeEvent } from 'electron';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { canonical } from '../../shared/canonical';
import type { DeletePatchSelection, DeletePatchOutcome, DeletePatchRetainedOutput } from '../../shared/delete-patch-command';
import { parseDeletePatchOutcome } from '../../shared/delete-patch-wire';
import { captureDeletePatchControllerClient } from '../services/annex-client';
import { deletePatchArtifactRoot } from '../services/delete-patch-artifact-host';
import { saveRemoteDeletePatch } from '../services/delete-patch-remote-save';
import { captureDeletePatchControllerWindow } from './delete-patch-controller-window';

function assertSameOutput(a: DeletePatchRetainedOutput, b: DeletePatchRetainedOutput) {
  if (canonical([a.target, a.format, a.artifact]) !== canonical([b.target, b.format, b.artifact])) throw new Error('delete_patch_original_ref_changed');
}
async function protectDestination(destination: string) {
  let resolved: string;
  try { resolved = await fs.realpath(destination); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; resolved = path.join(await fs.realpath(path.dirname(destination)), path.basename(destination)); }
  const relative = path.relative(deletePatchArtifactRoot(), resolved);
  if (!relative || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) throw new Error('delete_patch_destination_is_retention');
}
export async function prepareDeletePatchWindowController(event: IpcMainInvokeEvent, host: string, selection: DeletePatchSelection, commandId: string) {
  const human = captureDeletePatchControllerWindow(event);
  try {
    const original = captureDeletePatchControllerClient(host, human.current);
    const preview = await original.client.prepare(selection, commandId); human.current(); original.client.assertCurrent();
    let used = false, refs: DeletePatchRetainedOutput[] = [];
    const fresh = () => {
      human.current(); const current = captureDeletePatchControllerClient(original.host, human.current);
      if (current.host !== original.host) throw new Error('delete_patch_original_host_retired'); return current;
    };
    const matching = () => {
      const current = fresh(); if (current.pairing !== original.pairing) throw new Error('delete_patch_original_pairing_retired'); return current.client;
    };
    const observe = (raw: DeletePatchOutcome) => {
      const outcome = parseDeletePatchOutcome(raw, preview);
      if (outcome.artifacts.length) {
        if (refs.length) {
          if (refs.length !== outcome.artifacts.length) throw new Error('delete_patch_original_ref_changed');
          for (const ref of refs) { const next = outcome.artifacts.find(item => item.artifact.id === ref.artifact.id); if (!next) throw new Error('delete_patch_original_ref_changed'); assertSameOutput(ref, next); }
        }
        refs = structuredClone(outcome.artifacts);
      }
      return outcome;
    };
    const output = (raw: DeletePatchRetainedOutput) => {
      human.current(); const held = refs.find(item => item.artifact.id === raw?.artifact?.id); if (!held) throw new Error('delete_patch_unknown_original_ref');
      assertSameOutput(held, raw); return structuredClone(held);
    };
    return {
      host: original.host, preview: structuredClone(preview),
      async submit() {
        human.current(); if (used) throw new Error('delete_patch_intent_status_only');
        original.client.assertCurrent(); used = true;
        const value = await original.client.submit(preview); human.current(); original.client.assertCurrent(); return observe(value);
      },
      async status() {
        const current = fresh(), value = await current.client.status(preview); human.current(); current.client.assertCurrent();
        // A fresh GET can reconcile a retired intent without transferring its old refs or admitting another mutation.
        if (current.pairing !== original.pairing) return { state: 'unknown' as const, artifacts: [], reason: 'delete_patch_original_pairing_retired' };
        return observe(value);
      },
      async read(raw: DeletePatchRetainedOutput, offset: number, length: number) {
        const held = output(raw), client = matching(); const result = await client.readArtifact(held.artifact, offset, length);
        human.current(); client.assertCurrent(); if (Date.now() >= held.artifact.expiresAt) throw new Error('delete_patch_artifact_expired'); return result;
      },
      async save(raw: DeletePatchRetainedOutput) {
        const held = output(raw), client = matching();
        return saveRemoteDeletePatch(preview, held, human, client, { protectDestination, write: (destination, bytes) => fs.writeFile(destination, bytes) });
      },
      dispose: human.release,
    };
  } catch { human.release(); throw new Error('delete_patch_controller_unavailable'); } // telemetry-exempt: original host/window refusal, never a native path or host body.
}
