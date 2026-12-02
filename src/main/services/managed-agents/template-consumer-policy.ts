/** Shared resulting-consumer calculation; caller owns its actual human or agent authority. */
import type { DurableAgentConfig } from '../../../shared/types';
import type { ManagedTemplateSettings } from '../../../shared/managed-agents-types';
import type { AccessLevel } from '../../../shared/agent-access';
import { accessWithResolvedExecutionPolicy, validateStoredExecutionPolicy } from '../../../shared/execution-policy';
export function requiredTemplateConsumerPolicy(agent: DurableAgentConfig, settings: ManagedTemplateSettings, resultingAccess: AccessLevel): AccessLevel {
  validateStoredExecutionPolicy(agent);
  const after = { ...agent };
  for (const key of ['sandbox', 'approvalPolicy'] as const) {
    if (settings[key] === null) delete after[key];
    else if (settings[key] !== undefined) Object.assign(after, { [key]: settings[key] });
  }
  return accessWithResolvedExecutionPolicy(resultingAccess, after, true);
}
