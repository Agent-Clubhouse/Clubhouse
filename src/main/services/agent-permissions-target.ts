/** Registered ordinary permission target. No instruction capability, provider probe or fallback path. */
import * as path from 'path';
import * as fs from 'fs';
import { isDeepStrictEqual } from 'util';
import { peekProjectsChecked, projectRegistryMutationState } from './project-store';
import { peekCachedDurableConfig, peekDurableConfigsChecked, readDurableRegistrationLease } from './agent-config';
import { captureReadOnlyAgentTargetWitness } from './read-only-agent-target-witness';
import { captureDisplayProvider } from './display-provider';
import { resolveOrchestrator } from './agent-system';
const fail = (reason = 'target_changed'): never => { throw new Error(`agent_permissions_${reason}`); };
export async function captureAgentPermissionsTarget(projectPath: string, agentId: string) {
  if (!path.isAbsolute(projectPath)) return fail();
  const generation = projectRegistryMutationState(); if (generation.pending) return fail();
  const registry = await peekProjectsChecked({ strict: true }), projects = registry.projects.filter(project => project.path === projectPath);
  if (!registry.readable || projects.length !== 1) return fail();
  const project = projects[0], primary = await peekDurableConfigsChecked(project.path, { strict: true }), rows = primary.agents.filter(agent => agent.id === agentId);
  if (!primary.readable || rows.length !== 1 || !rows[0].createdAt || rows[0].disposedAt || rows[0].creation !== undefined) return fail();
  const agent = structuredClone(rows[0]);
  if (agent.worktreePath !== undefined && (typeof agent.worktreePath !== 'string' || !path.isAbsolute(agent.worktreePath))) return fail();
  const root = agent.worktreePath ?? project.path, anchor = fs.realpathSync(root), rootStat = fs.lstatSync(anchor, { bigint: true });
  if (!rootStat.isDirectory()) return fail();
  const witness = captureReadOnlyAgentTargetWitness({ project, agent }), selected = captureDisplayProvider({ project, agent });
  if (selected.selection.state !== 'ok' || !selected.provider) return fail();
  const provider = await resolveOrchestrator(project.path, agent.orchestrator);
  if (provider !== selected.provider || provider.id !== selected.selection.value) return fail();
  const conventions = JSON.stringify(provider.conventions);
  const registration = await readDurableRegistrationLease(project.path, agent.id, agent.createdAt); if (!registration) return fail();
  let active = true;
  const publicationCurrent = () => {
    const latest = projectRegistryMutationState(), cached = peekCachedDurableConfig(project.path, agent.id), nowRoot = fs.lstatSync(anchor, { bigint: true });
    if (fs.realpathSync(root) !== anchor || nowRoot.dev !== rootStat.dev || nowRoot.ino !== rootStat.ino || latest.pending || latest.generation !== generation.generation
      || !witness.current() || !selected.receipt.current() || JSON.stringify(provider.conventions) !== conventions || cached && !isDeepStrictEqual(cached, agent)) return fail();
  };
  const current = () => { if (!active || !registration.isCurrent()) return fail(); publicationCurrent(); };
  const close = async () => { if (active) { active = false; await registration.close(); } };
  try { current(); return { project, agent, root: anchor, provider, current, publicationCurrent, close,
    scope: anchor === fs.realpathSync(project.path) ? 'shared-project-root' as const : 'agent-worktree' as const }; }
  catch (error) { await close(); throw error; }
}
