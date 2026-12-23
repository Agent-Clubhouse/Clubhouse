import type { ContextWindowOptions } from '../../shared/context-window';
import { useReadFor } from './useRead';

/**
 * The context choices for an agent's CLI and model (#2660). Asks main only
 * while `enabled`, so a closed card or an awake agent reads nothing; main caches
 * any catalog that needs a process. Null while loading.
 */
export function useContextWindowOptions(enabled: boolean, projectPath: string | undefined, orchestrator: string | undefined, model: string | undefined): ContextWindowOptions | null {
  const active = enabled && (projectPath !== undefined || !!orchestrator);
  const options = useReadFor<ContextWindowOptions>(
    active, [projectPath, orchestrator, model],
    () => window.clubhouse.agent.getContextWindowOptions(projectPath ?? '', orchestrator, model),
    { configurable: false, state: 'unavailable', label: 'Context', reason: 'Couldn’t read this CLI’s context settings.' },
  );
  return active ? options : null;
}
