import { useMemo } from 'react';
import type { Agent } from '../../../../shared/types';
import { useEffectiveOrchestrators } from '../../../hooks/useEffectiveOrchestrators';
import { useModelOptions } from '../../../hooks/useModelOptions';
import { useOrchestratorStore } from '../../../stores/orchestratorStore';
import { effectiveOrchestratorOf } from '../effective-orchestrator';
import { buildOrchestratorOptions } from '../orchestrator-options';

/** The CLI an agent runs on, what it offers, and the CLIs it could change to. */
export function useAgentCli(agent: Agent, project: { orchestrator?: string } | undefined) {
  const allOrchestrators = useOrchestratorStore((s) => s.allOrchestrators);
  const availability = useOrchestratorStore((s) => s.availability);
  // Resolve orchestrators the same way AddAgentDialog does, so the selector
  // behaves consistently with agent creation.
  const { effectiveOrchestrators } = useEffectiveOrchestrators();
  const id = effectiveOrchestratorOf(agent, project, allOrchestrators);
  // Scope the model list to *this agent's* orchestrator, not the project default —
  // otherwise a Codex/Copilot agent is offered (and validated against) Claude's ids.
  const { options: models, loading: modelsLoading } = useModelOptions(id);
  // Always offer the agent's current orchestrator, even if it's disabled app-wide or
  // missing from this machine's settings (e.g. a worktree-synced agent from a
  // machine with other CLIs enabled). See buildOrchestratorOptions / #fix-orchestrator-selector AC #2.
  const options = useMemo(
    () => buildOrchestratorOptions(effectiveOrchestrators, allOrchestrators, id),
    [effectiveOrchestrators, allOrchestrators, id],
  );
  const info = allOrchestrators.find((o) => o.id === id);
  return {
    id,
    info,
    name: info?.displayName || 'this CLI',
    permissionsSupported: info?.capabilities?.permissions ?? false,
    options,
    availability,
    models,
    modelsLoading,
  };
}

export type AgentCli = ReturnType<typeof useAgentCli>;
