/** Passive saved launch metadata only. No provider resolution, recovery or activation. */
import * as fs from 'fs';
import * as path from 'path';
import { peekProjectsChecked, projectRegistryMutationState } from './project-store';
import { peekDurableConfigsChecked, readDurableRegistrationLease } from './agent-config';
import { captureReadOnlyAgentTargetWitness } from './read-only-agent-target-witness';
import { captureInstructionDisplayWitness } from './instruction-display-witness';
import { readMcpCatalog, readDefaultMcps, readLaunchWrapper } from './agent-settings-service';
import { HostOperationError } from './annex-host-operations';
import { LAUNCH_CATALOG_LIMITS, LAUNCH_CATALOG_PREFIX as PREFIX, isAgentLaunchCatalogTarget, isAgentLaunchCatalogView, isLaunchCatalogIds, launchCatalogFits,
  type AgentLaunchCatalogTarget, type AgentLaunchCatalogView } from '../../shared/remote-agent-launch-catalog';
const fail = (reason = 'unavailable'): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };

export async function captureAgentLaunchCatalog(target: AgentLaunchCatalogTarget, authorized: () => void) {
  authorized(); if (!isAgentLaunchCatalogTarget(target)) return fail('invalid');
  const generation = projectRegistryMutationState(); if (generation.pending) return fail('target_unavailable');
  const registry = await peekProjectsChecked({ strict: true }); authorized();
  const projects = registry.projects.filter(p => p.id === target.projectId);
  if (!registry.readable || projects.length !== 1) return fail('target_unavailable');
  const project = projects[0], primary = await peekDurableConfigsChecked(project.path, { strict: true }); authorized();
  const rows = primary.agents.filter(a => a.id === target.agentId);
  if (!primary.readable || rows.length !== 1 || !rows[0].createdAt || rows[0].disposedAt || rows[0].creation !== undefined) return fail('target_unavailable');
  const agent = rows[0];
  if (agent.mcpIds !== undefined && !isLaunchCatalogIds(agent.mcpIds)) return fail();
  const registration = await readDurableRegistrationLease(project.path, agent.id, agent.createdAt);
  if (!registration) return fail('target_unavailable');
  try {
    authorized();
    const witness = captureReadOnlyAgentTargetWitness({ project, agent });
    const source = captureInstructionDisplayWitness(project.path, '.clubhouse/settings.json');
    const backup = captureInstructionDisplayWitness(project.path, '.clubhouse/settings.json.bak');
    try { if (fs.statSync(path.join(project.path, '.clubhouse/settings.json')).size > LAUNCH_CATALOG_LIMITS.sourceBytes) return fail('too_large'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const publicationCurrent = () => {
      authorized(); const latest = projectRegistryMutationState();
      if (latest.pending || latest.generation !== generation.generation || !witness.current() || !source.current() || !backup.current()) return fail('target_changed');
    };
    publicationCurrent();
    const [catalog, defaultMcpIds, wrapper] = await Promise.all([readMcpCatalog(project.path, { strict: true }), readDefaultMcps(project.path, { strict: true }), readLaunchWrapper(project.path, { strict: true })]);
    publicationCurrent(); if (!registration.isCurrent()) return fail('target_changed');
    const agentMcpIds = agent.mcpIds ?? null;
    const data: AgentLaunchCatalogView = { version: 1, target: structuredClone(target), editable: false, wrapperConfigured: !!wrapper,
      catalog, defaultMcpIds, agentMcpIds, nextStartMcpIds: agentMcpIds ?? defaultMcpIds };
    if (!launchCatalogFits(data)) return fail('too_large');
    if (!isAgentLaunchCatalogView(data, target)) return fail();
    return { data, assertRecoveryCurrent: publicationCurrent };
  } finally { await registration.close(); }
}
const defaults = { capture: captureAgentLaunchCatalog };
export function createAnnexAgentLaunchCatalog(overrides: Partial<typeof defaults> = {}) {
  const deps = { ...defaults, ...overrides };
  return { async read(target: AgentLaunchCatalogTarget, current: () => void) {
    try { return await deps.capture(target, current); }
    catch (error) { if (error instanceof HostOperationError) throw error; return fail(); }
  } };
}
