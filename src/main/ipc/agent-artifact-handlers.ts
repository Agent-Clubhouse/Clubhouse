import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { agentArtifactManager } from '../services/agent-artifact/manager';
import { stringArg, numberArg, booleanArg, withHostValidatedArgs, type ArgValidator } from './validation';
const id = stringArg({ maxLength: 256 });
const coordinate: ArgValidator<number> = value => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 8192) throw new Error('agent-artifact:anchor');
  return value;
};
export function registerAgentArtifactHandlers(): void {
  const channels = IPC.AGENT_ARTIFACT;
  const owner = (event: Electron.IpcMainEvent | IpcMainInvokeEvent) => event.sender;
  ipcMain.handle(channels.LIST, withHostValidatedArgs([], () => agentArtifactManager().list(), channels.LIST));
  ipcMain.handle(channels.OPEN, withHostValidatedArgs([id, numberArg({ integer: true, min: 1 })], (event, artifact, version) => agentArtifactManager().open(owner(event), artifact, version), channels.OPEN));
  ipcMain.handle(channels.CLOSE, withHostValidatedArgs([id], (event, view) => agentArtifactManager().close(owner(event), view), channels.CLOSE));
  ipcMain.handle(channels.CONSENT, withHostValidatedArgs([id, booleanArg()], (event, view, enabled) => agentArtifactManager().consent(owner(event), view, enabled), channels.CONSENT));
  ipcMain.handle(channels.OBSERVE, withHostValidatedArgs([id, coordinate, coordinate], (event, view, x, y) => agentArtifactManager().observe(owner(event), view, x, y), channels.OBSERVE));
  ipcMain.handle(channels.PREVIEW_COMMENT, withHostValidatedArgs([id, id, stringArg({ maxLength: 8192 })], (event, view, observationToken, comment) => agentArtifactManager().preview(owner(event), view, { observationToken, comment }), channels.PREVIEW_COMMENT));
  ipcMain.handle(channels.PREVIEW_CHANGES, withHostValidatedArgs([id], (event, view) => agentArtifactManager().preview(owner(event), view), channels.PREVIEW_CHANGES));
  ipcMain.handle(channels.PINS, withHostValidatedArgs([id], (event, view) => agentArtifactManager().pins(owner(event), view), channels.PINS));
  ipcMain.handle(channels.CONFIRM, withHostValidatedArgs([id], (event, token) => agentArtifactManager().confirmations.consume(event.sender.id, token), channels.CONFIRM));
  ipcMain.handle(channels.STORAGE, withHostValidatedArgs([], () => agentArtifactManager().storage(), channels.STORAGE));
  ipcMain.handle(channels.CLEAR, withHostValidatedArgs([id], (_event, artifact) => agentArtifactManager().clear(artifact), channels.CLEAR));
  ipcMain.handle(channels.DELETE_SNAPSHOTS, withHostValidatedArgs([id], (_event, artifact) => agentArtifactManager().deleteSnapshots(artifact), channels.DELETE_SNAPSHOTS));
}
