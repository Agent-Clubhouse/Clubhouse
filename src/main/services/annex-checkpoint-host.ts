import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CHECKPOINT_ERROR_PREFIX as PREFIX, CHECKPOINT_LIMITS, isCheckpointResult, isCheckpointTarget,
  type CheckpointChange, type CheckpointTarget, type CheckpointView, type CheckpointSummary } from '../../shared/remote-checkpoint-operation';
import type { RevertResult } from '../../shared/chat-checkpoints';
import { isRevision } from '../../shared/remote-host-operation';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { AnnexHostOperations, HostOperationError, type HostOperationAdapter } from './annex-host-operations';
import { resolveAgentConfigTarget } from './agent-config-reader';
import { captureReadOnlyAgentTargetWitness, captureReadOnlyProjectWitness, captureReadOnlyRoleTargetWitness } from './read-only-agent-target-witness';
import { peekProjectsChecked, projectRegistryMutationState } from './project-store';
import { peekDurableConfigsChecked } from './agent-config';
import { agentRegistry } from './agent-registry';
import { getAgentRuntime } from './agent-runtime';
import { knownQuickAgents, quickRuntimeIsCurrent } from './quick-agent-events';
import { getDispatcherAgentId, getDispatcherChatAgentId, getDispatcherPath, getDispatcherChatPath } from './dispatcher/dispatcher-service';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { readCheckpointOperation, applyCheckpointOperation, CheckpointOperationError } from './agent-runtime/checkpoint-tracker';

const fail = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const hash = (v: unknown): string => createHash('sha256').update(JSON.stringify(v)).digest('hex');
interface ResolvedTarget { signature: string; current(): boolean }
/** Pin the host's namespace, including a replaced same-named worktree, without accepting a caller path. */
function folderWitness(folder: string): ResolvedTarget {
  const read = () => {
    const canonical = fs.realpathSync(folder), stat = fs.statSync(canonical, { bigint: true });
    if (!stat.isDirectory()) return fail('target_unavailable');
    const git = path.join(canonical, '.git');
    let gitIdentity: unknown = null;
    try {
      const gitCanonical = fs.realpathSync(git), info = fs.statSync(gitCanonical, { bigint: true });
      if (info.isFile() && info.size > 8192n) return fail('target_unavailable');
      gitIdentity = [gitCanonical, `${info.dev}:${info.ino}`, info.isFile() ? hash(fs.readFileSync(gitCanonical)) : null];
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    return hash([canonical, `${stat.dev}:${stat.ino}`, gitIdentity]);
  };
  const signature = read();
  return { signature, current: () => { try { return read() === signature; } catch {
    // telemetry-exempt: a failed identity witness is a coded stale refusal, never a host path disclosure.
    return false;
  } } };
}
async function resolveTarget(target: CheckpointTarget, current: () => void): Promise<ResolvedTarget> {
  current();
  const epoch = projectRegistryMutationState();
  if (epoch.pending) return fail('stale');
  const registration = agentRegistry.get(target.agentId);
  if (!registration) return fail('target_unavailable');
  const pin = { projectPath: registration.projectPath, cwd: registration.cwd, orchestrator: registration.orchestrator, runtime: registration.runtime, nonce: registration.nonce };
  const runtime = getAgentRuntime(target.agentId);
  const quick = knownQuickAgents().get(target.agentId);
  let metadata: { current(): boolean }, record: unknown;
  if (quick) {
    const inventory = await peekProjectsChecked({ strict: true }); current();
    const matches = inventory.projects.filter(p => p.id === target.projectId && p.path === quick.projectPath);
    if (!inventory.readable || matches.length !== 1 || !quickRuntimeIsCurrent(quick, registration)) return fail('target_unavailable');
    const agents = await peekDurableConfigsChecked(matches[0].path, { strict: true }); current();
    if (!agents.readable || agents.agents.some(a => a.id === target.agentId)) return fail('target_unavailable');
    metadata = captureReadOnlyProjectWitness(matches[0]);
    record = [quick.agentId, quick.projectPath, quick.finishedAt ?? null];
  } else {
    const role = target.projectId === DISPATCHER_PROJECT_ID;
    const selected = await resolveAgentConfigTarget(target.agentId, role ? undefined : target.projectId, { strict: true }); current();
    if (selected.project.id !== target.projectId || selected.agent.id !== target.agentId || isDisposedAgent(selected.agent)
      || selected.agent.creation?.state === 'creating' || selected.project.path !== pin.projectPath
      || (pin.cwd ?? pin.projectPath) !== (selected.agent.worktreePath || selected.project.path)) return fail('target_unavailable');
    metadata = role ? captureReadOnlyRoleTargetWitness(selected, () =>
      target.agentId === getDispatcherAgentId() && selected.project.path === getDispatcherPath()
      || target.agentId === getDispatcherChatAgentId() && selected.project.path === getDispatcherChatPath()) : captureReadOnlyAgentTargetWitness(selected);
    record = selected;
  }
  const cwd = folderWitness(pin.cwd ?? pin.projectPath);
  const signature = hash([target, record, pin, cwd.signature]);
  const stillCurrent = () => {
    const now = projectRegistryMutationState(), reg = agentRegistry.get(target.agentId);
    return !now.pending && now.generation === epoch.generation && reg === registration && hash(reg && {
      projectPath: reg.projectPath, cwd: reg.cwd, orchestrator: reg.orchestrator, runtime: reg.runtime, nonce: reg.nonce,
    }) === hash(pin) && (pin.runtime !== 'chat' || getAgentRuntime(target.agentId) === runtime)
      && (!quick || knownQuickAgents().get(target.agentId) === quick && quickRuntimeIsCurrent(quick, reg)) && metadata.current() && cwd.current();
  };
  if (!stillCurrent()) return fail('stale');
  return { signature, current: stillCurrent };
}
const defaults = { resolve: resolveTarget, read: readCheckpointOperation, apply: applyCheckpointOperation, folder: folderWitness };
export type CheckpointHostDeps = typeof defaults;
export function createCheckpointHost(overrides: Partial<CheckpointHostDeps> = {}) {
  const deps = { ...defaults, ...overrides };
  const checked = (current: () => void, target: ResolvedTarget, root?: ResolvedTarget) => () => { current(); if (!target.current() || root && !root.current()) fail('stale'); };
  async function inspect(target: CheckpointTarget, current: () => void) {
    current();
    const resolved = await deps.resolve(target, current); checked(current, resolved)();
    const operation = await deps.read(target.agentId); checked(current, resolved)();
    const root = deps.folder(operation.root); checked(current, resolved, root)();
    if (operation.resultBytesBound > CHECKPOINT_LIMITS.resultBytes || (operation.maxPathLength ?? 0) > CHECKPOINT_LIMITS.pathChars
      || (operation.filesCount ?? 0) > 1000 || (operation.undoFilesCount ?? 0) > 1000) return fail('too_large');
    const revision = hash([resolved.signature, root.signature, operation.revision]);
    const turn = operation.turn ? { sessionId: operation.turn.sessionId, turnId: operation.turn.turnId, shared: operation.turn.shared === true, undoable: operation.canUndo } : null;
    const view: CheckpointView = { version: 1, target: structuredClone(target), revision, turn,
      canRevert: !!operation.turn?.end && (operation.filesCount ?? 0) > 0, canUndo: operation.canUndo };
    return { resolved, root, operation, view };
  }
  const adapter: HostOperationAdapter<CheckpointChange, CheckpointTarget, CheckpointSummary, RevertResult> = {
    parse(raw) {
      if (!object(raw) || !Object.keys(raw).every(k => ['target', 'revision', 'action', 'force'].includes(k)) || !isCheckpointTarget(raw.target)
        || !isRevision(raw.revision) || raw.action !== 'revert' && raw.action !== 'undo'
        || raw.force !== undefined && typeof raw.force !== 'boolean' || raw.action === 'undo' && raw.force === true) return fail('invalid');
      return { target: raw.target, revision: raw.revision, action: raw.action, ...(raw.force !== undefined && { force: raw.force }) } as CheckpointChange;
    },
    async prepare(request, current) {
      const before = await inspect(request.target, current);
      if (before.view.revision !== request.revision) return fail('stale');
      if (request.action === 'revert' ? !before.view.canRevert : !before.view.canUndo) return fail('unavailable');
      const summary: CheckpointSummary = { action: request.action, turnId: before.view.turn!.turnId, force: request.force === true,
        shared: before.view.turn!.shared, files: request.action === 'undo' ? before.operation.undoFilesCount ?? 0 : before.operation.filesCount ?? 0 };
      return { subject: structuredClone(request.target), summary, close: async () => undefined,
        async apply(fence) {
          let effectStarted = false;
          try {
            checked(fence, before.resolved, before.root)();
            const latest = await inspect(request.target, fence);
            if (latest.view.revision !== request.revision) return fail('stale');
            const result = await deps.apply(request.target.agentId, latest.operation.revision, request.action, request.force === true,
              checked(fence, before.resolved, before.root), () => { effectStarted = true; });
            if (!isCheckpointResult(result) || Buffer.byteLength(JSON.stringify(result)) > CHECKPOINT_LIMITS.resultBytes) return { applied: null, error: `${PREFIX}_outcome_unknown` };
            return { applied: true, result };
          } catch (error) {
            // telemetry-exempt: the original receipt records a bounded refusal or unknown outcome.
            if (effectStarted) return { applied: null, error: `${PREFIX}_outcome_unknown` };
            if (error instanceof HostOperationError) throw error;
            return fail(error instanceof CheckpointOperationError ? error.code : 'unavailable');
          }
        } };
    },
  };
  return { read: async (target: CheckpointTarget, current: () => void) => (await inspect(target, current)).view, adapter };
}
export function createAnnexCheckpoints(onSettled: () => void, overrides: Partial<CheckpointHostDeps> = {}) {
  const host = createCheckpointHost(overrides);
  return { read: host.read, operations: new AnnexHostOperations(PREFIX, host.adapter, { onSettled: receipt => { if (receipt.applied !== false) onSettled(); } }) };
}
