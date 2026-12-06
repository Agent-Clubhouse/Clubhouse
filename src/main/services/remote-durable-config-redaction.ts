/**
 * Redacts saved values in DurableAgentConfig records before returning them
 * over Annex remote routes (#4666, #4667). Keeps non-secret fields intact and
 * never mutates the input record.
 */
import type { DurableAgentConfig } from '../../shared/types';
import { isSecretKey, REDACTED, redactSecretValues } from '../telemetry/diag-redaction';
import { isSecretEnvName } from './asset-catalog/validation';

function isSecretMcpFlag(flag: string): boolean {
  const stripped = flag.replace(/^--?/, '');
  return isSecretKey(flag) || isSecretKey(stripped) || isSecretEnvName(stripped);
}

export function redactMcpFlagValue(flag: string, value: string): string {
  if (!value) return value;
  if (isSecretMcpFlag(flag)) return REDACTED;
  return redactSecretValues(value);
}

export function redactMcpConfigsForRemote(
  mcpConfigs: Record<string, Record<string, string>> | undefined,
): Record<string, Record<string, string>> | undefined {
  if (!mcpConfigs) return mcpConfigs;
  const redacted: Record<string, Record<string, string>> = {};
  for (const [serverId, flags] of Object.entries(mcpConfigs)) {
    const cleanFlags: Record<string, string> = {};
    for (const [flag, val] of Object.entries(flags)) {
      cleanFlags[flag] = typeof val === 'string' ? redactMcpFlagValue(flag, val) : val;
    }
    redacted[serverId] = cleanFlags;
  }
  return redacted;
}

export function redactDurableConfigForRemote(config: DurableAgentConfig): DurableAgentConfig {
  const copy = structuredClone(config);
  if (copy.mcpConfigs) {
    copy.mcpConfigs = redactMcpConfigsForRemote(copy.mcpConfigs);
  }
  if (typeof copy.buildCommand === 'string') copy.buildCommand = redactSecretValues(copy.buildCommand);
  if (typeof copy.testCommand === 'string') copy.testCommand = redactSecretValues(copy.testCommand);
  if (typeof copy.lintCommand === 'string') copy.lintCommand = redactSecretValues(copy.lintCommand);
  if (typeof copy.mission === 'string') copy.mission = redactSecretValues(copy.mission);
  if (typeof copy.pendingTask === 'string') copy.pendingTask = redactSecretValues(copy.pendingTask);
  if (copy.handoff && typeof copy.handoff.note === 'string') {
    copy.handoff.note = redactSecretValues(copy.handoff.note);
  }
  if (copy.quickAgentDefaults && typeof copy.quickAgentDefaults.systemPrompt === 'string') {
    copy.quickAgentDefaults.systemPrompt = redactSecretValues(copy.quickAgentDefaults.systemPrompt);
  }
  return copy;
}
