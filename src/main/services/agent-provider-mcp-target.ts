import { providerDescriptor } from '../../shared/providers/descriptors';
import { isAgentRunning } from './agent-system';
import { captureRegisteredAgentTarget } from './registered-agent-target';

/** Registered ordinary MCP target. */
export async function captureAgentProviderMcpTarget(projectPath: string, agentId: string) {
  const target = await captureRegisteredAgentTarget({
    prefix: 'agent_provider_mcp',
    refuseAgent: agent => agent.managed !== undefined ? 'managed' : undefined,
    refuseProvider: ({ id, conventions }) => {
      const supported = providerDescriptor(id)?.providerLocalMcpFile;
      return !supported || conventions.mcpConfigFile !== supported.relative
        || (supported.format === 'toml' ? conventions.settingsFormat !== supported.format
          : conventions.settingsFormat && conventions.settingsFormat !== supported.format) ? 'unsupported_format' : undefined;
    },
    conventions: ({ mcpConfigFile, settingsFormat }) => [mcpConfigFile, settingsFormat],
  }, projectPath, agentId);
  return { ...target, running: () => isAgentRunning(agentId) };
}
