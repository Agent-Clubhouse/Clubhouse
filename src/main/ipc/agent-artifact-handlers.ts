import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { artifactHostInput } from '../services/agent-artifact/host-input';
import { agentArtifactManager } from '../services/agent-artifact/manager';
import { stringArg, numberArg, booleanArg, withHostValidatedArgs, type ArgValidator } from './validation';
const id = stringArg({ maxLength: 256 });
const dimension: ArgValidator<number> = value => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 2048) throw new Error('agent-artifact:bounds');
  return value;
};
const coordinate: ArgValidator<number> = value => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 8192) throw new Error('agent-artifact:anchor');
  return value;
};
export function registerAgentArtifactHandlers(): void {
  const owner = (event: Electron.IpcMainEvent | IpcMainInvokeEvent) => event.sender;
  ipcMain.handle(IPC.AGENT_ARTIFACT.LIST, withHostValidatedArgs([], () => agentArtifactManager().list(), IPC.AGENT_ARTIFACT.LIST));
  ipcMain.handle(IPC.AGENT_ARTIFACT.OPEN, withHostValidatedArgs([id, numberArg({ integer: true, min: 1 })], (event, artifact, version) => agentArtifactManager().open(owner(event), artifact, version), IPC.AGENT_ARTIFACT.OPEN));
  ipcMain.handle(IPC.AGENT_ARTIFACT.FRAME, withHostValidatedArgs([id, dimension, dimension], (event, view, width, height) => agentArtifactManager().frame(owner(event), view, width, height), IPC.AGENT_ARTIFACT.FRAME));
  ipcMain.handle(IPC.AGENT_ARTIFACT.INPUT, withHostValidatedArgs([id, artifactHostInput], (event, view, input) => agentArtifactManager().input(owner(event), view, input), IPC.AGENT_ARTIFACT.INPUT));
  ipcMain.handle(IPC.AGENT_ARTIFACT.CLOSE, withHostValidatedArgs([id], (event, view) => agentArtifactManager().close(owner(event), view), IPC.AGENT_ARTIFACT.CLOSE));
  ipcMain.handle(IPC.AGENT_ARTIFACT.CONSENT, withHostValidatedArgs([id, booleanArg()], (event, view, enabled) => agentArtifactManager().consent(owner(event), view, enabled), IPC.AGENT_ARTIFACT.CONSENT));
  ipcMain.handle(IPC.AGENT_ARTIFACT.OBSERVE, withHostValidatedArgs([id, coordinate, coordinate], (event, view, x, y) => agentArtifactManager().observe(owner(event), view, x, y), IPC.AGENT_ARTIFACT.OBSERVE));
  ipcMain.handle(IPC.AGENT_ARTIFACT.PREVIEW_COMMENT, withHostValidatedArgs([id, id, stringArg({ maxLength: 8192 })], (event, view, observationToken, comment) => agentArtifactManager().preview(owner(event), view, { observationToken, comment }), IPC.AGENT_ARTIFACT.PREVIEW_COMMENT));
  ipcMain.handle(IPC.AGENT_ARTIFACT.PREVIEW_CHANGES, withHostValidatedArgs([id], (event, view) => agentArtifactManager().preview(owner(event), view), IPC.AGENT_ARTIFACT.PREVIEW_CHANGES));
  ipcMain.handle(IPC.AGENT_ARTIFACT.PINS, withHostValidatedArgs([id], (event, view) => agentArtifactManager().pins(owner(event), view), IPC.AGENT_ARTIFACT.PINS));
  ipcMain.handle(IPC.AGENT_ARTIFACT.CONFIRM, withHostValidatedArgs([id], (event, token) => agentArtifactManager().confirmations.consume(event.sender.id, token), IPC.AGENT_ARTIFACT.CONFIRM));
  ipcMain.handle(IPC.AGENT_ARTIFACT.STORAGE, withHostValidatedArgs([], () => agentArtifactManager().storage(), IPC.AGENT_ARTIFACT.STORAGE));
  ipcMain.handle(IPC.AGENT_ARTIFACT.CLEAR, withHostValidatedArgs([id], (_event, artifact) => agentArtifactManager().clear(artifact), IPC.AGENT_ARTIFACT.CLEAR));
  ipcMain.handle(IPC.AGENT_ARTIFACT.DELETE_SNAPSHOTS, withHostValidatedArgs([id], (_event, artifact) => agentArtifactManager().deleteSnapshots(artifact), IPC.AGENT_ARTIFACT.DELETE_SNAPSHOTS));
}
