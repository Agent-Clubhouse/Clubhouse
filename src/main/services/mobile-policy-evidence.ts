/** Passive next-start evidence. No runtime probes, policy edits or approval decisions. */
import type { DurableAgentConfig } from '../../shared/types';
import { isLegacyFreeAgent, startableAccess } from '../../shared/agent-access';
import { codexLevelSettings, codexTerminalSettings } from '../../shared/codex-policy-settings';
import { executionPolicyReason, type AgentSandbox, type AgentApprovalPolicy } from '../../shared/execution-policy';
import { readAgentAccessForDisplay } from './free-agent-settings';

type Source = 'agent_override' | 'agent_access' | 'project_default' | 'app_default' | 'provider_default' | 'unavailable';
type Fact<T> = { state: 'known'; value: T; source: Source; applies: 'next_start' } | { state: 'unknown' | 'unavailable'; value: null; source: Source; applies: 'next_start' };
export function resolvedMobileExecutionPolicy(config: DurableAgentConfig, projectPath: string, runtime: 'chat' | 'terminal' | undefined) {
  const access = readAgentAccessForDisplay(config, projectPath);
  const supported = !!runtime && !executionPolicyReason('codex-cli', runtime, config);
  const level = access.state === 'ok' && runtime ? startableAccess(access.value, 'codex-cli', runtime) : undefined;
  const resolved = level && supported ? runtime === 'chat' ? codexLevelSettings(level, config)
    : codexTerminalSettings({ ...config, freeAgentMode: isLegacyFreeAgent(level), permissionMode: level === 'full_access' ? 'skip-all' : 'auto' }) : undefined;
  function fact<T extends AgentSandbox | AgentApprovalPolicy>(override: T | undefined, value: T | undefined): Fact<T> {
    if (!supported) return { state: 'unavailable', value: null, source: 'unavailable', applies: 'next_start' };
    if (override !== undefined) return { state: 'known', value: override, source: 'agent_override', applies: 'next_start' };
    if (access.state !== 'ok') return { state: 'unavailable', value: null, source: 'unavailable', applies: 'next_start' };
    if (value === undefined) return { state: 'unknown', value: null, source: 'provider_default', applies: 'next_start' };
    if (!access.policySource) return { state: 'unavailable', value: null, source: 'unavailable', applies: 'next_start' };
    return { state: 'known', value, source: access.policySource, applies: 'next_start' };
  }
  return {
    version: 1 as const,
    sandbox: fact(config.sandbox, resolved?.sandbox),
    approvalPolicy: fact(config.approvalPolicy, resolved?.approvalPolicy),
    runningSession: { state: 'unavailable' as const, reason: 'No verified running-session policy evidence is available.' },
  };
}
