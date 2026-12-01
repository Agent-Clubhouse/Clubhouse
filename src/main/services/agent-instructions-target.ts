/** Main-only ordinary instruction target. No provider probe, fallback root or managed delivery. */
import * as path from 'path';
import * as fs from 'fs';
import { isDeepStrictEqual } from 'util';
import { peekProjectsChecked, projectRegistryMutationState } from './project-store';
import { peekCachedDurableConfig, peekDurableConfigsChecked, readDurableRegistrationLease } from './agent-config';
import { captureReadOnlyAgentTargetWitness } from './read-only-agent-target-witness';
import { captureDisplayProvider } from './display-provider';
import { isAgentRunning, resolveOrchestrator } from './agent-system';

const fail = (): never => { throw new Error('agent_instructions_target_changed'); };
export async function captureAgentInstructionsTarget(projectPath: string, agentId: string, requestedRoot?: string, mutable = false) {
  const generation = projectRegistryMutationState();
  if (generation.pending) return fail();
  const registry = await peekProjectsChecked({ strict: true });
  const matches = registry.projects.filter(project => project.path === projectPath);
  if (!registry.readable || matches.length !== 1) return fail();
  const project = matches[0], primary = await peekDurableConfigsChecked(project.path, { strict: true });
  const rows = primary.agents.filter(agent => agent.id === agentId);
  if (!primary.readable || rows.length !== 1 || !rows[0].createdAt || rows[0].disposedAt || rows[0].creation !== undefined || rows[0].managed !== undefined) return fail();
  const agent = structuredClone(rows[0]), root = agent.worktreePath || project.path;
  if (requestedRoot !== undefined && path.resolve(requestedRoot) !== path.resolve(root)) return fail();
  const anchor = fs.realpathSync(root), rootStat = fs.lstatSync(anchor, { bigint: true });
  if (!rootStat.isDirectory()) return fail();
  const witness = captureReadOnlyAgentTargetWitness({ project, agent });
  const selectedProvider = captureDisplayProvider({ project, agent });
  if (selectedProvider.selection.state !== 'ok' || !selectedProvider.provider) return fail();
  const provider = await resolveOrchestrator(project.path, agent.orchestrator);
  if (provider.id !== selectedProvider.selection.value || !provider.inspectInstructions || !provider.instructionsPathOf) return fail();
  const registration = await readDurableRegistrationLease(project.path, agent.id, agent.createdAt);
  if (!registration) return fail();
  let active = true;
  const current = () => {
    const latest = projectRegistryMutationState(), cached = peekCachedDurableConfig(project.path, agent.id), nowRoot = fs.lstatSync(anchor, { bigint: true });
    if (!active || fs.realpathSync(root) !== anchor || nowRoot.dev !== rootStat.dev || nowRoot.ino !== rootStat.ino || latest.pending || latest.generation !== generation.generation || !witness.current() || !selectedProvider.receipt.current()
      || !registration.isCurrent() || cached && !isDeepStrictEqual(cached, agent)) return fail();
    if (mutable && isAgentRunning(agent.id)) throw new Error('agent_instructions_agent_running');
  };
  const close = async () => { if (active) { active = false; await registration.close(); } };
  try { current(); return { project, agent, root, provider, current, close,
    scope: anchor === fs.realpathSync(project.path) ? 'shared-project-root' as const : 'agent-worktree' as const }; }
  catch (error) { await close(); throw error; }
}
