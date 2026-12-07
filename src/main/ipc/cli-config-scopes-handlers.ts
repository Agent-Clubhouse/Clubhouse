import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { addressFromNamespacedId } from '../../shared/agent-address';
import { isSafeRemoteConfigId } from '../../shared/remote-agent-config-parity';
import type { CliConfigProvider, CliConfigScopes } from '../../shared/cli-config-scopes';
import { readCliConfigScopes } from '../services/cli-config-scopes';
import { peekProjectsChecked, projectRegistryMutationState } from '../services/project-store';
import { peekDurableConfigsChecked } from '../services/agent-config';
import { captureReadOnlyAgentTargetWitness } from '../services/read-only-agent-target-witness';
import { readOnlyWorktreeFile } from '../services/read-only-worktree-file';
import { withHostValidatedArgs, stringArg } from './validation';

/** Selected-agent CLI config scopes read. Local reads never accept a caller-supplied provider, file or directory; remote targets proxy over Annex. */
export function registerCliConfigScopesHandlers(): void {
  ipcMain.handle(IPC.AGENT.READ_CLI_CONFIG_SCOPES, withHostValidatedArgs(
    [stringArg({ maxLength: 4096 }), stringArg({ maxLength: 512 })], async (event, projectPath, agentId): Promise<CliConfigScopes> => {
      if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || event.sender.isDestroyed()) return { status: 'unavailable', scopes: [] };
      let retired = false;
      const retire = () => { retired = true; };
      event.sender.on('did-start-navigation', retire); event.sender.once('destroyed', retire);
      try {
        if (projectPath.startsWith('remote||') || agentId.startsWith('remote||')) {
          const project = addressFromNamespacedId(projectPath);
          const agent = addressFromNamespacedId(agentId);
          if (
            !projectPath.startsWith('remote||') || !agentId.startsWith('remote||')
            || !project?.machine || !agent?.machine
            || project.machine !== agent.machine
            || project.machine.length > 256
            || !isSafeRemoteConfigId(project.agentId)
            || !isSafeRemoteConfigId(agent.agentId)
          ) {
            throw new Error('unavailable');
          }
          const result = await (await import('../services/annex-client')).remoteAgentSettings.readCliConfigScopes(
            project.machine,
            project.agentId,
            agent.agentId,
          );
          if (retired || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame) throw new Error('unavailable');
          return result;
        }
        const generation = projectRegistryMutationState();
        if (generation.pending) throw new Error('unavailable');
        const registry = await peekProjectsChecked({ strict: true });
        const projects = registry.projects.filter(project => project.path === projectPath);
        if (!registry.readable || projects.length !== 1) throw new Error('unavailable');
        const primary = await peekDurableConfigsChecked(projectPath, { strict: true });
        const agents = primary.agents.filter(agent => agent.id === agentId);
        if (!primary.readable || agents.length !== 1 || agents[0].creation || agents[0].disposedAt || !agents[0].createdAt) throw new Error('unavailable');
        const witness = captureReadOnlyAgentTargetWitness({ project: projects[0], agent: agents[0] });
        const current = () => {
          const latest = projectRegistryMutationState();
          if (retired || event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame || latest.pending || latest.generation !== generation.generation || !witness.current()) throw new Error('unavailable');
        };
        // Mirror the saved agent/project/legacy/default choice without the permissive runtime reader.
        let provider: string | undefined = agents[0].orchestrator || projects[0].orchestrator;
        const legacyChoice = async () => {
          const source = await readOnlyWorktreeFile(projectPath, '.clubhouse/settings.json', 256 * 1024);
          if (source.state === 'missing') return { signature: 'missing', provider: 'claude-code' };
          if (source.state !== 'ok') throw new Error('unavailable');
          const text = new TextDecoder('utf-8', { fatal: true }).decode(source.bytes), value: unknown = JSON.parse(text);
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('unavailable');
          const chosen = (value as { orchestrator?: unknown }).orchestrator;
          if (chosen && typeof chosen !== 'string') throw new Error('unavailable');
          return { signature: text, provider: typeof chosen === 'string' && chosen ? chosen : 'claude-code' };
        };
        const legacy = provider ? undefined : await legacyChoice();
        provider = provider || legacy?.provider; current();
        if (!['claude-code', 'codex-cli', 'copilot-cli'].includes(provider)) return { status: 'unsupported', scopes: [] };
        const result = await readCliConfigScopes(provider as CliConfigProvider); current();
        if (legacy && (await legacyChoice()).signature !== legacy.signature) throw new Error('unavailable');
        current();
        return result;
      } catch {
        // telemetry-exempt: bounded failure is displayed in the scope view; native paths/values/errors are never logged.
        return { status: 'unavailable', scopes: [] };
      } finally {
        event.sender.removeListener('did-start-navigation', retire); event.sender.removeListener('destroyed', retire);
      }
    },
    IPC.AGENT.READ_CLI_CONFIG_SCOPES,
  ));
}
