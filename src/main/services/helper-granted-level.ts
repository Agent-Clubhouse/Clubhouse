/**
 * The level each helper last started at while its orchestrator was running
 * (#6894), so a helper woken while it isn't comes back at that level rather
 * than at Ask first. Only the launch path writes it, once such a start
 * succeeds, so it never holds more than Clubhouse already granted. It is kept in userData, not in the project's agents.json, which an
 * agent working in the project can edit.
 */
import { ACCESS_LEVELS, accessFromLaunch, isAccessLevel, legacyLaunchFor, type AccessLevel } from '../../shared/agent-access';
import { APPROVAL_POLICIES, SANDBOX_MODES, validateStoredExecutionPolicy, type ExecutionPolicy } from '../../shared/execution-policy';
import { lowerFiveLevel } from '../../shared/orchestration-policy';
import type { DurableAgentConfig } from '../../shared/types';
import { isRecord } from '../../shared/records';
import type { LaunchAccess } from './agent-registry';
import { logFailure } from './log-failure';
import { createSettingsStore } from './settings-store';

/** What the orchestrator had when it was running: the limits its helper started under. */
export interface OrchestratorAtGrant {
  parentAgentId: string;
  /** The orchestrator's saved level then (see `orchestratorAtGrant`). Lowered below this, it lowers the grant. */
  parentSaved: AccessLevel;
  /** The sandbox and approval policy it ran with, which its helper inherits. */
  parentPolicy?: ExecutionPolicy;
}

export interface HelperGrant extends OrchestratorAtGrant {
  /** The level the helper started at. */
  access: AccessLevel;
}

interface StoredGrants { version: 1; helpers: Record<string, HelperGrant> }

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
    if (!isRecord(grant) || typeof grant.parentAgentId !== 'string'
      || !isAccessLevel(grant.access) || !isAccessLevel(grant.parentSaved)) return [];
    try {
      const parentPolicy = policyOf(grant.parentPolicy);
      return [[id, {
        parentAgentId: grant.parentAgentId, access: grant.access, parentSaved: grant.parentSaved,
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

const savedLevel = (config: DurableAgentConfig): AccessLevel =>
  accessFromLaunch({ access: config.access, freeAgentMode: config.freeAgentMode });

/**
 * The orchestrator's side of a grant, read while it runs; `startedWith` is what
 * it was started with. A saved level already below that was lowered since it
 * started, so the higher of the two is kept: the lowering then counts. A level
 * raised from the chat menu is above both and changes neither.
 */
export function orchestratorAtGrant(saved: DurableAgentConfig, startedWith: LaunchAccess | undefined): OrchestratorAtGrant {
  const parentPolicy = policyOf(startedWith);
  const level = savedLevel(saved);
  const started = saved.access !== undefined && startedWith ? accessFromLaunch(startedWith) : level;
  return {
    parentAgentId: saved.id,
    parentSaved: ACCESS_LEVELS.indexOf(started) > ACCESS_LEVELS.indexOf(level) ? started : level,
    ...(parentPolicy && { parentPolicy }),
  };
}

function stricter<T>(order: readonly T[], saved: T, granted: T | undefined): T {
  return granted !== undefined && order.indexOf(granted) < order.indexOf(saved) ? granted : saved;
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
): { launch: LaunchAccess; policy?: ExecutionPolicy } | undefined {
  const grant = store.get().helpers[helperId];
  if (!grant) return undefined;
  if (grant.parentAgentId !== saved.id) {
    void forgetHelperGrant(helperId);
    return undefined;
  }
  const now = savedLevel(saved);
  const lowered = ACCESS_LEVELS.indexOf(now) < ACCESS_LEVELS.indexOf(grant.parentSaved);
  const access = lowered ? lowerFiveLevel(grant.access, now) : grant.access;
  const { sandbox, approvalPolicy } = policyOf(saved) ?? {};
  const policy: ExecutionPolicy = { ...grant.parentPolicy };
  if (sandbox) policy.sandbox = stricter(SANDBOX_MODES, sandbox, policy.sandbox);
  if (approvalPolicy) policy.approvalPolicy = stricter(APPROVAL_POLICIES, approvalPolicy, policy.approvalPolicy);
  return {
    launch: { ...legacyLaunchFor(access), access },
    ...(Object.keys(policy).length && { policy }),
  };
}

async function forgetHelperGrant(helperId: string): Promise<void> {
  try {
    await store.update((current) => {
      if (!(helperId in current.helpers)) return current;
      const { [helperId]: _gone, ...helpers } = current.helpers;
      return { version: 1, helpers };
    });
  } catch (err) {
    // telemetry-exempt: logged; the record names another orchestrator, so this start doesn't use it.
    logFailure('core:orchestration', 'Could not forget a helper\'s old granted level', err, { agentId: helperId });
  }
}

/** Saves what a running orchestrator started a helper with. A failed save only costs the next resume, so the start goes on. */
export async function saveHelperGrant(helperId: string, grant: HelperGrant): Promise<void> {
  try {
    await store.update((current) => (JSON.stringify(current.helpers[helperId]) === JSON.stringify(grant)
      ? current
      : { version: 1, helpers: { ...current.helpers, [helperId]: grant } }));
  } catch (err) {
    // telemetry-exempt: logged; without the record the helper resumes at Ask first, never higher.
    logFailure('core:orchestration', 'Could not save a helper\'s granted level', err, { agentId: helperId });
  }
}
