import type { Rectangle, WebContents } from 'electron';
import { AGENT_ARTIFACT_COMMENT_CAPS, type AgentArtifactCommentOptions, type AgentArtifactDraftWrite } from '../../shared/agent-artifact-types';
import { closedRecord, either, isBoolean, line, listOf, text, whole } from '../../shared/shapes';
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
const optionalAudience: ArgValidator<'dispatcher' | undefined> = value => {
  if (value === undefined) return undefined;
  if (value === 'dispatcher') return 'dispatcher';
  throw new Error('agent-artifact:envelope');
};
const ALLOWED_COMMENT_OPTION_KEYS = new Set(['mentions', 'assignToDispatcher', 'authorName']);
const optionalCommentOptions: ArgValidator<AgentArtifactCommentOptions | undefined> = value => {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('agent-artifact:comment');
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_COMMENT_OPTION_KEYS.has(key)) throw new Error('agent-artifact:comment');
  }
  const out: AgentArtifactCommentOptions = {};
  if (record.mentions !== undefined) {
    if (!Array.isArray(record.mentions) || record.mentions.length > AGENT_ARTIFACT_COMMENT_CAPS.mentionsPerMessage) {
      throw new Error('agent-artifact:comment-budget');
    }
    const mentions: string[] = [];
    for (const item of record.mentions) {
      if (typeof item !== 'string' || !item || item.length > 256) throw new Error('agent-artifact:comment');
      mentions.push(item);
    }
    out.mentions = mentions;
  }
  if (record.assignToDispatcher !== undefined) {
    if (typeof record.assignToDispatcher !== 'boolean') throw new Error('agent-artifact:comment');
    out.assignToDispatcher = record.assignToDispatcher;
  }
  if (record.authorName !== undefined) {
    if (typeof record.authorName !== 'string' || Buffer.byteLength(record.authorName, 'utf8') > 256) {
      throw new Error('agent-artifact:comment');
    }
    out.authorName = record.authorName;
  }
  return out;
};

// Keep draft text out of diagnostics. No page data, sender, recipient list or delivery state
// crosses this boundary from a caller. The manager verifies mention spans and view ownership.
const isPick = closedRecord({ agentId: line(256), name: text(256, 1), start: whole(0, 1999) });
const draftFields = {
  text: text(2000),
  picks: listOf(isPick, AGENT_ARTIFACT_COMMENT_CAPS.mentionsPerMessage),
  assignToDispatcher: isBoolean,
};
const isDraftWrite = either(
  closedRecord({ ...draftFields, id: line(256), revision: line(256) }),
  either(closedRecord({ ...draftFields, observationToken: line(256) }), closedRecord({ ...draftFields, threadId: line(256) })),
);
const draftWrite: ArgValidator<AgentArtifactDraftWrite> = value => {
  if (!isDraftWrite(value) || (!('id' in value) && !value.text.length)
    || Object.keys(value.picks).length !== value.picks.length) throw new Error('agent-artifact:comment');
  return value;
};

const loadManager = lazyService(() => import(/* webpackChunkName: "agent-artifact-manager" */ '../services/agent-artifact/manager'));

async function dispatcherArtifacts(manager: AgentArtifactManager) {
  const [{ listDispatcherArtifacts }, { getDispatcherChatAgentId }] = await Promise.all([
    import('../services/agent-artifact/dispatcher-visibility'), import('../services/dispatcher/dispatcher-service'),
  ]);
  return listDispatcherArtifacts(manager, getDispatcherChatAgentId());
}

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
  handleArtifact(IPC.AGENT_ARTIFACT.LIST, [optionalAudience], (manager, _owner, audience) => audience ? dispatcherArtifacts(manager) : manager.list());
  handleArtifact(IPC.AGENT_ARTIFACT.OPEN, [id, numberArg({ integer: true, min: 1 })], (manager, owner, artifact, version) => manager.open(owner, artifact, version));
  handleArtifact(IPC.AGENT_ARTIFACT.SET_BOUNDS, [id, viewport], (manager, owner, view, bounds) => manager.setBounds(owner, view, bounds));
  handleArtifact(IPC.AGENT_ARTIFACT.STATUS, [id], (manager, owner, view) => manager.status(owner, view));
  handleArtifact(IPC.AGENT_ARTIFACT.FRAME, [id, dimension, dimension], (manager, owner, view, width, height) => manager.frame(owner, view, width, height));
  handleArtifact(IPC.AGENT_ARTIFACT.INPUT, [id, artifactHostInput], (manager, owner, view, input) => manager.input(owner, view, input));
  handleArtifact(IPC.AGENT_ARTIFACT.CLOSE, [id], (manager, owner, view) => manager.close(owner, view));
  handleArtifact(IPC.AGENT_ARTIFACT.CONSENT, [id, booleanArg()], (manager, owner, view, enabled) => manager.consent(owner, view, enabled));
  handleArtifact(IPC.AGENT_ARTIFACT.OBSERVE, [id, coordinate, coordinate], (manager, owner, view, x, y) => manager.observe(owner, view, x, y));
  handleArtifact(IPC.AGENT_ARTIFACT.DRAFTS, [id], (manager, owner, view) => manager.drafts(owner, view));
  handleArtifact(IPC.AGENT_ARTIFACT.SAVE_DRAFT, [id, draftWrite], (manager, owner, view, input) => manager.saveDraft(owner, view, input));
  handleArtifact(IPC.AGENT_ARTIFACT.REMOVE_DRAFT, [id, id, id], (manager, owner, view, draftId, revision) => manager.removeDraft(owner, view, draftId, revision));
  handleArtifact(IPC.AGENT_ARTIFACT.PREVIEW_DRAFT, [id, id, id], (manager, owner, view, draftId, revision) => manager.previewDraft(owner, view, draftId, revision));
  handleArtifact(IPC.AGENT_ARTIFACT.PREVIEW_COMMENT, [id, id, stringArg({ maxLength: 8192 }), optionalCommentOptions], (manager, owner, view, observationToken, comment, options) =>
    manager.preview(owner, view, options === undefined ? { observationToken, comment } : { observationToken, comment, options }));
  handleArtifact(IPC.AGENT_ARTIFACT.PREVIEW_REPLY, [id, id, stringArg({ maxLength: 8192 }), optionalCommentOptions], (manager, owner, view, threadId, comment, options) =>
    manager.previewReply(owner, view, threadId, comment, options));
  handleArtifact(IPC.AGENT_ARTIFACT.PREVIEW_CHANGES, [id], (manager, owner, view) => manager.preview(owner, view));
  handleArtifact(IPC.AGENT_ARTIFACT.MENTION_TARGETS, [], manager => manager.mentionTargets());
  handleArtifact(IPC.AGENT_ARTIFACT.PINS, [id], (manager, owner, view) => manager.pins(owner, view));
  handleArtifact(IPC.AGENT_ARTIFACT.CONFIRM, [id], (manager, owner, token) => manager.confirmations.consume(owner.id, token));
  handleArtifact(IPC.AGENT_ARTIFACT.STORAGE, [], manager => manager.storage());
  handleArtifact(IPC.AGENT_ARTIFACT.CLEAR, [id], (manager, _owner, artifact) => manager.clear(artifact));
  handleArtifact(IPC.AGENT_ARTIFACT.DELETE_SNAPSHOTS, [id], (manager, _owner, artifact) => manager.deleteSnapshots(artifact));
}
