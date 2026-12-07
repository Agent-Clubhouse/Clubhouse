/**
 * The project's legacy agent defaults (#3245): the settings page reads them
 * and previews every import or copy before it runs. Nothing here writes on
 * its own; see services/legacy-defaults.ts.
 */
import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { addressFromNamespacedId } from '../../shared/agent-address';
import { isSafeRemoteConfigId } from '../../shared/remote-legacy-defaults';
import {
  copyIntoAgent,
  describeLegacyDefaults,
  importAsParts,
  previewCopyIntoAgent,
  previewCopyIntoNewAgent,
  previewImportAsParts,
} from '../services/legacy-defaults';
import { stringArg, withHostValidatedArgs } from './validation';

/** Resolve a remote project reference (`remote||machine||projectId`), or null when local. */
function remoteProjectRef(projectRef: string): { machine: string; projectId: string } | null {
  if (!projectRef.startsWith('remote||')) return null;
  const parsed = addressFromNamespacedId(projectRef);
  if (!parsed?.machine || parsed.machine.length > 256 || !isSafeRemoteConfigId(parsed.agentId)) {
    throw new Error('Invalid remote project');
  }
  return { machine: parsed.machine, projectId: parsed.agentId };
}

/** Resolve an agent ID (either raw or namespaced for the same remote host). */
function resolveRemoteAgentId(machine: string, agentId: string): string {
  if (agentId.startsWith('remote||')) {
    const parsed = addressFromNamespacedId(agentId);
    if (!parsed?.machine || parsed.machine !== machine || !isSafeRemoteConfigId(parsed.agentId)) {
      throw new Error('Invalid remote agent');
    }
    return parsed.agentId;
  }
  if (!isSafeRemoteConfigId(agentId)) {
    throw new Error('Invalid remote agent');
  }
  return agentId;
}

export function registerLegacyDefaultsHandlers(): void {
  ipcMain.handle(IPC.LEGACY_DEFAULTS.DESCRIBE, withHostValidatedArgs(
    [stringArg()],
    async (_event, projectPath) => {
      const remote = remoteProjectRef(projectPath);
      if (remote) {
        return (await import('../services/annex-client')).remoteLegacyDefaults.describe(remote.machine, remote.projectId);
      }
      return describeLegacyDefaults(projectPath);
    },
    IPC.LEGACY_DEFAULTS.DESCRIBE,
  ));

  ipcMain.handle(IPC.LEGACY_DEFAULTS.PREVIEW_IMPORT, withHostValidatedArgs(
    [stringArg()],
    async (_event, projectPath) => {
      const remote = remoteProjectRef(projectPath);
      if (remote) {
        return (await import('../services/annex-client')).remoteLegacyDefaults.previewImport(remote.machine, remote.projectId);
      }
      return previewImportAsParts(projectPath);
    },
    IPC.LEGACY_DEFAULTS.PREVIEW_IMPORT,
  ));

  ipcMain.handle(IPC.LEGACY_DEFAULTS.IMPORT, withHostValidatedArgs(
    [stringArg()],
    async (_event, projectPath) => {
      const remote = remoteProjectRef(projectPath);
      if (remote) {
        return (await import('../services/annex-client')).remoteLegacyDefaults.importAsParts(remote.machine, remote.projectId);
      }
      return importAsParts(projectPath);
    },
    IPC.LEGACY_DEFAULTS.IMPORT,
  ));

  ipcMain.handle(IPC.LEGACY_DEFAULTS.PREVIEW_COPY, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, projectPath, agentId) => {
      const remote = remoteProjectRef(projectPath);
      if (remote) {
        const resolvedAgentId = resolveRemoteAgentId(remote.machine, agentId);
        return (await import('../services/annex-client')).remoteLegacyDefaults.previewCopy(
          remote.machine,
          remote.projectId,
          resolvedAgentId,
        );
      }
      return previewCopyIntoAgent(projectPath, agentId);
    },
    IPC.LEGACY_DEFAULTS.PREVIEW_COPY,
  ));

  ipcMain.handle(IPC.LEGACY_DEFAULTS.COPY, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, projectPath, agentId) => {
      const remote = remoteProjectRef(projectPath);
      if (remote) {
        const resolvedAgentId = resolveRemoteAgentId(remote.machine, agentId);
        return (await import('../services/annex-client')).remoteLegacyDefaults.copyIntoAgent(
          remote.machine,
          remote.projectId,
          resolvedAgentId,
        );
      }
      return copyIntoAgent(projectPath, agentId);
    },
    IPC.LEGACY_DEFAULTS.COPY,
  ));

  ipcMain.handle(IPC.LEGACY_DEFAULTS.PREVIEW_COPY_NEW, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg({ optional: true })],
    async (_event, projectPath, name, orchestrator) => {
      const remote = remoteProjectRef(projectPath);
      if (remote) {
        const client = (await import('../services/annex-client')).remoteLegacyDefaults;
        return orchestrator === undefined
          ? client.previewCopyNew(remote.machine, remote.projectId, name)
          : client.previewCopyNew(remote.machine, remote.projectId, name, orchestrator);
      }
      return previewCopyIntoNewAgent(projectPath, name, orchestrator);
    },
    IPC.LEGACY_DEFAULTS.PREVIEW_COPY_NEW,
  ));
}
