/** An agent's own MCP server definitions in its provider's file, changed from another computer. */
import { parseMcpJson } from '../../shared/mcp-config';
import { validateCodexMcpReplacement } from '../../shared/codex-mcp-edit';
import { providerDescriptor } from '../../shared/providers/descriptors';
import { captureAgentProviderMcpFile, ProviderMcpWriteError } from './agent-provider-mcp-files';
import { HostOperationError } from './annex-host-operations';
import { agentFileHost, readProjects, requireStopped, type AgentFileProjects } from './annex-agent-file-host';
import { AGENT_PROVIDER_MCP_ERROR_PREFIX as PREFIX, isAgentProviderMcpChange, isAgentProviderMcpTarget, isAgentProviderMcpView, providerMcpMessageFits,
  type AgentProviderMcpTarget, type AgentProviderMcpView, type AgentProviderMcpSummary, type AgentProviderMcpResult } from '../../shared/remote-agent-provider-mcp';

type Source = Awaited<ReturnType<typeof captureAgentProviderMcpFile>>;

function checkFormat(source: Source, content: string): void {
  const toml = providerDescriptor(source.provider)?.providerLocalMcpFile?.format === 'toml';
  try { if (toml) validateCodexMcpReplacement(source.content, content); else parseMcpJson(content); }
  catch { throw new HostOperationError(`${PREFIX}_${toml ? 'invalid_toml' : 'invalid_json'}`); }
}

export function createAnnexAgentProviderMcp(overrides: { projects?: AgentFileProjects; capture?: typeof captureAgentProviderMcpFile } = {}) {
  const open = overrides.capture ?? captureAgentProviderMcpFile;
  const { read, operations } = agentFileHost<AgentProviderMcpTarget, AgentProviderMcpView, AgentProviderMcpSummary, AgentProviderMcpResult, Source>({
    prefix: PREFIX, projects: overrides.projects ?? readProjects, readOnly: 'agent_running',
    open: (projectPath, target, current) => open(projectPath, target.agentId, current),
    isTarget: isAgentProviderMcpTarget, isChange: isAgentProviderMcpChange, isView: isAgentProviderMcpView,
    fits: providerMcpMessageFits,
    check(source, content) { requireStopped(PREFIX, source); checkFormat(source, content); },
    async write(source, content, fence) {
      requireStopped(PREFIX, source);
      try { return { applied: true, result: await source.replace(content, fence) }; }
      catch (error) {
        if (!(error instanceof ProviderMcpWriteError)) throw error;
        // The writer knows what it created. It is only certain that nothing happened when it says so for both.
        const { directoriesCreated, fileWritten, cleanupFailed } = error;
        return { applied: directoriesCreated === false && fileWritten === false ? false : null, error: error.code,
          result: { saved: false, directoriesCreated, fileWritten, cleanupFailed } };
      }
    },
  });
  return { read, operations };
}
