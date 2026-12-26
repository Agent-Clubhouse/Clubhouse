import type { Rectangle, WebContents } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { artifactHostInput } from '../services/agent-artifact/host-input';
import type { AgentArtifactManager } from '../services/agent-artifact/manager';
import { lazyService } from '../util/lazy-service';
import { handleWithEvent } from './handle';
import { assertHostSender } from './host-sender';
import { stringArg, numberArg, booleanArg, type ArgValidator } from './validation';

const id = stringArg({ maxLength: 256 });
const dimension: ArgValidator<number> = value => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 4096) throw new Error('agent-artifact:bounds');
  return value;
};
const viewport: ArgValidator<Rectangle | null> = value => {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 4) throw new Error('agent-artifact:bounds');
  const { x, y, width, height } = value as Rectangle;
  if (![x, y, width, height].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 16384) || !width || !height) throw new Error('agent-artifact:bounds');
  return { x, y, width, height };
};
const coordinate: ArgValidator<number> = value => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 8192) throw new Error('agent-artifact:anchor');
  return value;
};

const loadManager = lazyService(() => import(/* webpackChunkName: "agent-artifact-manager" */ '../services/agent-artifact/manager'));

function handleArtifact<Args extends unknown[]>(
  channel: string,
  args: { [K in keyof Args]: ArgValidator<Args[K]> },
  run: (manager: AgentArtifactManager, owner: WebContents, ...args: Args) => unknown,
): void {
  handleWithEvent(channel, args, (event, ...checked) => {
    const loaded = loadManager();
    // Keep frame and input dispatch synchronous once warm. A cold caller may
    // have navigated or closed while the chunk was loading.
    if (!(loaded instanceof Promise)) return run(loaded.agentArtifactManager(), event.sender, ...checked);
    return loaded.then(module => {
      assertHostSender(event, channel);
      return run(module.agentArtifactManager(), event.sender, ...checked);
    });
  });
}

export function registerAgentArtifactHandlers(): void {
  handleArtifact(IPC.AGENT_ARTIFACT.LIST, [], manager => manager.list());
  handleArtifact(IPC.AGENT_ARTIFACT.OPEN, [id, numberArg({ integer: true, min: 1 })], (manager, owner, artifact, version) => manager.open(owner, artifact, version));
  handleArtifact(IPC.AGENT_ARTIFACT.SET_BOUNDS, [id, viewport], (manager, owner, view, bounds) => manager.setBounds(owner, view, bounds));
  handleArtifact(IPC.AGENT_ARTIFACT.STATUS, [id], (manager, owner, view) => manager.status(owner, view));
  handleArtifact(IPC.AGENT_ARTIFACT.FRAME, [id, dimension, dimension], (manager, owner, view, width, height) => manager.frame(owner, view, width, height));
  handleArtifact(IPC.AGENT_ARTIFACT.INPUT, [id, artifactHostInput], (manager, owner, view, input) => manager.input(owner, view, input));
  handleArtifact(IPC.AGENT_ARTIFACT.CLOSE, [id], (manager, owner, view) => manager.close(owner, view));
  handleArtifact(IPC.AGENT_ARTIFACT.CONSENT, [id, booleanArg()], (manager, owner, view, enabled) => manager.consent(owner, view, enabled));
  handleArtifact(IPC.AGENT_ARTIFACT.OBSERVE, [id, coordinate, coordinate], (manager, owner, view, x, y) => manager.observe(owner, view, x, y));
  handleArtifact(IPC.AGENT_ARTIFACT.PREVIEW_COMMENT, [id, id, stringArg({ maxLength: 8192 })], (manager, owner, view, observationToken, comment) =>
    manager.preview(owner, view, { observationToken, comment }));
  handleArtifact(IPC.AGENT_ARTIFACT.PREVIEW_CHANGES, [id], (manager, owner, view) => manager.preview(owner, view));
  handleArtifact(IPC.AGENT_ARTIFACT.PINS, [id], (manager, owner, view) => manager.pins(owner, view));
  handleArtifact(IPC.AGENT_ARTIFACT.CONFIRM, [id], (manager, owner, token) => manager.confirmations.consume(owner.id, token));
  handleArtifact(IPC.AGENT_ARTIFACT.STORAGE, [], manager => manager.storage());
  handleArtifact(IPC.AGENT_ARTIFACT.CLEAR, [id], (manager, _owner, artifact) => manager.clear(artifact));
  handleArtifact(IPC.AGENT_ARTIFACT.DELETE_SNAPSHOTS, [id], (manager, _owner, artifact) => manager.deleteSnapshots(artifact));
}
