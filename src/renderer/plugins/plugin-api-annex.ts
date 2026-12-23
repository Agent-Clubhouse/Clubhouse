import type { PluginContext, AnnexAPI, Disposable } from '../../shared/plugin-types';
import { capRemotePtySize } from '../../shared/terminal-geometry';

/** The calls passed on as they are, and how many arguments each takes. Anything more a plugin sends is dropped. */
const PASSED_ON = {
  // Discovery & connection
  getSatellites: 0, scan: 0, connect: 2, disconnect: 1, retry: 1, getDiscovered: 0, pairWith: 2, forgetSatellite: 1, forgetAllSatellites: 0,
  // Remote agents
  agentSpawn: 2, agentKill: 2, agentWake: 3, agentCreateDurable: 3, agentDeleteDurable: 4, agentWorktreeStatus: 3, agentReorder: 3,
  // Remote PTY
  ptyInput: 3, ptyGetBuffer: 2, clipboardImage: 4,
  // Remote files, git & canvas
  fileTree: 3, fileRead: 3, gitOperation: 3, canvasMutation: 5,
  // Remote sessions
  sessionList: 4, sessionTranscript: 7, sessionSummary: 5,
  // Remote group projects
  gpGet: 2, gpUpdate: 3, gpBulletinDigest: 3, gpBulletinTopic: 5, gpBulletinAll: 4, gpBulletinPost: 5, gpShoulderTap: 5,
  gpDeleteMessage: 4, gpDeleteTopic: 3, gpSetTopicProtection: 4, gpInjectMessage: 3, gpSetPolling: 3,
} satisfies Partial<Record<keyof AnnexAPI, number>>;

export function createAnnexAPI(ctx: PluginContext): AnnexAPI {
  const passedOn = Object.fromEntries(Object.entries(PASSED_ON).map(([name, count]) => [name, (...args: unknown[]) => {
    const client = window.clubhouse.annexClient as unknown as Record<string, (...args: unknown[]) => unknown>;
    return client[name](...args.slice(0, count));
  }])) as unknown as Pick<AnnexAPI, keyof typeof PASSED_ON>;
  const subscribed = (dispose: () => void): Disposable => {
    const disposable = { dispose };
    ctx.subscriptions.push(disposable);
    return disposable;
  };
  return {
    ...passedOn,
    ptyResize(satelliteId, sessionId, cols, rows) {
      // Within the remote size limits (#4409); a size that isn't a whole pair requests nothing.
      const size = capRemotePtySize({ cols, rows });
      return size ? window.clubhouse.annexClient.ptyResize(satelliteId, sessionId, size.cols, size.rows) : Promise.resolve();
    },
    ptySpawnShell(satelliteId, sessionId, projectId, agentId, worktreeId) {
      if (worktreeId !== undefined) {
        return window.clubhouse.annexClient.ptySpawnShell(satelliteId, sessionId, projectId, agentId, worktreeId);
      }
      return agentId === undefined
        ? window.clubhouse.annexClient.ptySpawnShell(satelliteId, sessionId, projectId)
        : window.clubhouse.annexClient.ptySpawnShell(satelliteId, sessionId, projectId, agentId);
    },
    onSatellitesChanged: (callback) => subscribed(window.clubhouse.annexClient.onSatellitesChanged(callback as (sats: unknown[]) => void)),
    onDiscoveredChanged: (callback) => subscribed(window.clubhouse.annexClient.onDiscoveredChanged(callback as (services: unknown[]) => void)),
    onSatelliteEvent: (callback) => subscribed(window.clubhouse.annexClient.onSatelliteEvent(callback)),
  };
}
