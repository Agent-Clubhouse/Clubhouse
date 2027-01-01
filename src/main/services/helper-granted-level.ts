/**
 * The level each helper last started at while its orchestrator was running
 * (#6894), so a helper woken while it isn't comes back at that level rather
 * than at Ask first. Only the launch path writes it, once such a start
 * succeeds, and never above the orchestrator's saved level, so it holds no more
 * than Clubhouse already granted. It is kept in userData, not in the project's
 * agents.json, which an agent working in the project can edit.
 */
import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { isAccessLevel, legacyLaunchFor, type AccessLevel } from '../../shared/agent-access';
import { APPROVAL_POLICIES, SANDBOX_MODES, validateStoredExecutionPolicy, type ExecutionPolicy } from '../../shared/execution-policy';
import { lowerFiveLevel } from '../../shared/orchestration-policy';
import type { DurableAgentConfig } from '../../shared/types';
import { isRecord } from '../../shared/records';
import type { LaunchAccess } from './agent-registry';
import { agentAccess } from './free-agent-settings';
import { logFailure } from './log-failure';
import { outsideRemoteManagementCall } from './remote-management-authority';
import { createSettingsStore } from './settings-store';

/** What the orchestrator had when it was running: the limits its helper started under. */
export interface OrchestratorAtGrant {
  parentAgentId: string;
  /** The orchestrator's saved level then: the most that is recorded. */
  parentSaved: AccessLevel;
  /** The sandbox and approval policy it ran with, which its helper inherits. */
  parentPolicy?: ExecutionPolicy;
}

export interface HelperGrant extends OrchestratorAtGrant {
  /** The level the helper started at. */
  access: AccessLevel;
}

type StoredGrant = Omit<HelperGrant, 'parentSaved'>;
interface StoredGrants { version: 1; helpers: Record<string, StoredGrant> }

function policyOf(value: unknown): ExecutionPolicy | undefined {
  if (!isRecord(value)) return undefined;
  const policy = {
    ...(value.sandbox !== undefined && { sandbox: value.sandbox }),
    ...(value.approvalPolicy !== undefined && { approvalPolicy: value.approvalPolicy }),
  } as ExecutionPolicy;
  validateStoredExecutionPolicy(policy);
  return Object.keys(policy).length ? policy : undefined;
}

/** Drops what can't be read whole: that helper then starts as one with no grant. */
function sanitize(helpers: unknown): StoredGrants['helpers'] {
  if (!isRecord(helpers)) return {};
  return Object.fromEntries(Object.entries(helpers).flatMap(([id, grant]) => {
    if (!isRecord(grant) || typeof grant.parentAgentId !== 'string' || !isAccessLevel(grant.access)) return [];
    try {
      const parentPolicy = policyOf(grant.parentPolicy);
      return [[id, {
        parentAgentId: grant.parentAgentId, access: grant.access,
        ...(parentPolicy && { parentPolicy }),
      }]];
    } catch {
      // telemetry-exempt: an unknown policy is never trusted; the helper falls back to Ask first.
      return [];
    }
  }));
}

const store = createSettingsStore<StoredGrants>(
  // Spelled out: the settings audit inventory names stores by this literal.
  'helper-granted-levels.json',
  { version: 1, helpers: {} },
  (raw) => ({ version: 1, helpers: sanitize(raw.helpers) }),
  { skipUnchangedUpdates: true },
);

/** The orchestrator's side of a grant, read while it runs; `startedWith` is what it was started with. */
export function orchestratorAtGrant(
  saved: DurableAgentConfig,
  startedWith: LaunchAccess | undefined,
  projectPath?: string,
): OrchestratorAtGrant {
  const parentPolicy = policyOf(startedWith);
  return { parentAgentId: saved.id, parentSaved: agentAccess(saved, projectPath), ...(parentPolicy && { parentPolicy }) };
}

/** Per field, the stricter of two policies; a field only one of them sets holds. */
export function strictestPolicy(a: ExecutionPolicy | undefined, b: ExecutionPolicy | undefined): ExecutionPolicy | undefined {
  const sandbox = SANDBOX_MODES.find((mode) => mode === a?.sandbox || mode === b?.sandbox);
  const approvalPolicy = APPROVAL_POLICIES.find((mode) => mode === a?.approvalPolicy || mode === b?.approvalPolicy);
  if (!sandbox && !approvalPolicy) return undefined;
  return { ...(sandbox && { sandbox }), ...(approvalPolicy && { approvalPolicy }) };
}

/**
 * What a stopped orchestrator counts as for this helper: the level the helper
 * was last started at, lowered by a level, sandbox or approval policy saved
 * on the orchestrator that is stricter. Never raised by one. Undefined with no
 * grant from this orchestrator; another's is forgotten, so a helper moved away
 * and back doesn't pick up where it was.
 */
export function stoppedOrchestratorLimits(
  helperId: string,
  saved: DurableAgentConfig,
  projectPath?: string,
): { launch: LaunchAccess; policy?: ExecutionPolicy } | undefined {
  const grant = store.get().helpers[helperId];
  if (!grant) return undefined;
  if (grant.parentAgentId !== saved.id) {
    void forgetHelperGrant(helperId);
    return undefined;
  }
  const access = lowerFiveLevel(grant.access, agentAccess(saved, projectPath));
  const policy = strictestPolicy(grant.parentPolicy, policyOf(saved));
  return { launch: { ...legacyLaunchFor(access), access }, ...(policy && { policy }) };
}

/**
 * A write that failed left the older file, which can say more than is granted
 * now. Removing it needs no space, and costs only that a helper woken after a
 * restart gets Ask first until it next starts under a running orchestrator.
 *
 * The record is of a start that already happened, so it is written outside any
 * remote management call: inside one, the store puts the older value back in
 * memory when a write fails, and the next save would write it out again.
 */
async function writeGrants(change: (current: StoredGrants) => StoredGrants, helperId: string): Promise<void> {
  try {
    await outsideRemoteManagementCall(() => store.update(change));
  } catch (err) {
    // telemetry-exempt: logged; the start goes on.
    logFailure('core:orchestration', 'Could not save a helper\'s granted level', err, { agentId: helperId });
    try {
      await fs.promises.rm(path.join(app.getPath('userData'), 'helper-granted-levels.json'), { force: true });
    } catch (removeError) {
      // telemetry-exempt: logged; this run still holds the new value in memory.
      logFailure('core:orchestration', 'Could not remove the out-of-date helper levels', removeError, { agentId: helperId });
    }
  }
}

function forgetHelperGrant(helperId: string): Promise<void> {
  return writeGrants((current) => {
    if (!(helperId in current.helpers)) return current;
    const { [helperId]: _gone, ...helpers } = current.helpers;
    return { version: 1, helpers };
  }, helperId);
}

/** Records what a running orchestrator started a helper with, never above that orchestrator's saved level. */
export function saveHelperGrant(helperId: string, { parentSaved, access, ...from }: HelperGrant): Promise<void> {
  const grant: StoredGrant = { ...from, access: lowerFiveLevel(access, parentSaved) };
  // Always a new object, so a write that failed earlier is tried again.
  return writeGrants((current) => ({ version: 1, helpers: { ...current.helpers, [helperId]: grant } }), helperId);
}
