/** The remote MCP service wired to the app. */
import * as path from 'path';
import { powerMonitor, shell } from 'electron';
import { IPC } from '../../../shared/ipc-channels';
import { broadcastToAllWindows } from '../../util/ipc-broadcast';
import { onAppEvent } from '../app-event-bus';
import { knownAgent } from '../app-event-sources';
import { getBaseDirPath } from '../base-dir';
import { isDispatcherAgentId } from '../dispatcher/dispatcher-service';
import { logFailure } from '../log-failure';
import { appLog } from '../log-service';
import { createRemoteHttp } from './http';
import { createSecretStore } from './secrets';
import { createRemoteMcpService, type RemoteMcpService } from './service';
import { createRemoteMcpStore } from './store';
import { remoteToolsChanged, setRemoteToolSource } from './tool-source';
import { wakeForRemoteActivity } from './wake';

let service: RemoteMcpService | undefined;

/** A saved agent on this computer, or the Dispatcher. Quick runs can't have servers. */
export function isRemoteMcpAgent(agentId: string): boolean {
  const known = knownAgent(agentId);
  return isDispatcherAgentId(agentId) || (!!known && !('quick' in known && known.quick));
}

export function remoteMcpService(): RemoteMcpService {
  if (service) return service;
  const folder = (): string => path.join(getBaseDirPath(), 'remote-mcp');
  service = createRemoteMcpService({
    http: createRemoteHttp(),
    store: createRemoteMcpStore(() => path.join(folder(), 'servers.json')),
    secrets: createSecretStore(() => path.join(folder(), 'sign-ins')),
    openExternal: (url) => shell.openExternal(url),
    agentExists: isRemoteMcpAgent,
    wake: wakeForRemoteActivity,
    changed: (agentId) => {
      remoteToolsChanged(agentId);
      broadcastToAllWindows(IPC.REMOTE_MCP.CHANGED, agentId);
    },
    log: (message, meta) => appLog('core:mcp', 'info', message, { meta }),
  });
  setRemoteToolSource(service.toolSource);
  return service;
}

/** Starts the saved servers. Returns what stops them. */
export async function startRemoteMcp(): Promise<() => void> {
  const running = remoteMcpService();
  const onSuspend = () => running.suspend();
  const onResume = () => running.resume();
  powerMonitor.on('suspend', onSuspend);
  powerMonitor.on('resume', onResume);
  const offEvents = onAppEvent((event) => {
    if (event.type === 'agent.deleted') void running.forgetAgent(event.agentId).catch((err: unknown) => logFailure('core:mcp', 'Could not remove a deleted agent’s remote servers', err));
  });
  void running.start().catch((err: unknown) => logFailure('core:mcp', 'The remote MCP servers did not start', err));
  return () => {
    powerMonitor.removeListener('suspend', onSuspend);
    powerMonitor.removeListener('resume', onResume);
    offEvents();
    running.stop();
  };
}
