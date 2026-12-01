/** Host-built, pre-effect human review/resolver. No grant request, native execution, route or capability. */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { DurableAgentConfig, WorktreeStatus } from '../../shared/types';
import type { DeleteAgentsReview, DeleteAgentReviewTarget } from '../../shared/delete-agents';
import type { DeletePatchOutputSummary, DeletePatchSelection } from '../../shared/delete-patch-command';
import { DELETE_PATCH_COMMAND } from '../../shared/delete-patch-command';
import { canonical } from '../../shared/canonical';
import { reviewApprovalView } from '../../shared/approval-routing';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { getBaseDirPath } from './base-dir';
import { projectRegistryMutationState } from './project-store';
import { agentConfigGeneration } from './agent-config';
import { isDispatcherIdentityAgentId, isDispatcherPath } from './dispatcher/dispatcher-service';
import { readReadOnlyPrimaryMetadata, createReadOnlyMetadataBudget } from './read-only-agent-target-witness';
import type { RegisteredPatchTarget, PatchTargetRef } from './delete-patch-preparation';
import type { PatchOutcomeTarget } from './delete-patch-outcomes';

export class DeletePatchPlanError extends Error { constructor(readonly code: string) { super(code); } }
const fail = (code = 'patch_plan_changed'): never => { throw new DeletePatchPlanError(code); };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max = 256): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !v.includes('\0');
const hash = (v: unknown) => createHash('sha256').update(canonical(v)).digest('hex');
const key = (ref: PatchTargetRef) => canonical([ref.projectId, ref.agentId]);
interface Project { id: string; path: string; name: string; displayName?: string }
interface Row { project: Project; config: DurableAgentConfig; registration: string }
interface Ports {
  /** Main-owned read only; the default native worktree reader is not wired by this checkpoint. */
  inspect(projectPath: string, agentId: string, excludedBranches: readonly string[], current: () => void): Promise<WorktreeStatus>;
}
function stamp(file: string): string {
  try { const s = fs.lstatSync(file, { bigint: true }); return `${s.dev}:${s.ino}:${s.mode}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'; throw error; }
}

export async function prepareHostDeletePatchPlan(rawSelection: DeletePatchSelection, originalCurrent: () => void, ports: Ports) {
  const authority = originalCurrent, inspect = ports.inspect.bind(ports);
  authority();
  if (!rawSelection || !text(rawSelection.projectId) || !text(rawSelection.agentId)
    || !['dispose', 'keep'].includes(rawSelection.helpers) || typeof rawSelection.force !== 'boolean') fail('patch_plan_invalid_selection');
  const selection = { projectId: rawSelection.projectId, agentId: rawSelection.agentId, helpers: rawSelection.helpers, force: rawSelection.force };
  const registry = projectRegistryMutationState(), configGeneration = agentConfigGeneration();
  if (registry.pending) fail();
  const budget = createReadOnlyMetadataBudget(), receipts: Array<{ current(): boolean }> = [], files = new Map<string, string>(), roots = new Map<string, string>();
  const pin = (file: string) => { if (!files.has(file)) files.set(file, stamp(file)); };
  const metadata = (root: string, file: 'projects.json' | '.clubhouse/agents.json') => {
    const real = fs.realpathSync(root); roots.set(root, real); pin(real);
    pin(root); pin(file === 'projects.json' ? path.join(root, file) : path.join(root, '.clubhouse'));
    pin(path.join(root, file)); pin(path.join(root, file + '.bak'));
    const read = readReadOnlyPrimaryMetadata(root, file, { budget }); receipts.push(read.receipt); return read.raw;
  };
  const current = () => {
    authority(); const state = projectRegistryMutationState();
    if (state.pending || state.generation !== registry.generation || agentConfigGeneration() !== configGeneration) fail();
    for (const [root, real] of roots) if (fs.realpathSync(root) !== real) fail();
    for (const [file, version] of files) if (stamp(file) !== version) fail();
  };
  const registryRaw = metadata(getBaseDirPath(), 'projects.json');
  const projectValues = Array.isArray(registryRaw) ? registryRaw : record(registryRaw) && registryRaw.version === 1 ? registryRaw.projects : undefined;
  if (!Array.isArray(projectValues) || projectValues.length > 31 || projectValues.some(p => !record(p) || !text(p.id) || !text(p.path, 4096)
    || !path.isAbsolute(p.path) || !text(p.name) || p.displayName !== undefined && !text(p.displayName))) fail('patch_plan_registry_unavailable');
  const projects = structuredClone(projectValues) as Project[];
  if (new Set(projects.map(p => p.id)).size !== projects.length || new Set(projects.map(p => fs.realpathSync(p.path))).size !== projects.length) fail('patch_plan_registry_ambiguous');
  const selectedProject = projects.find(p => p.id === selection.projectId);
  if (!selectedProject) fail('patch_plan_unregistered_target');
  const rows: Row[] = [];
  for (const project of projects) {
    const values = metadata(project.path, '.clubhouse/agents.json');
    if (!Array.isArray(values) || values.some(c => !record(c) || !text(c.id) || !text(c.name) || !text(c.createdAt)
      || c.parentAgentId !== undefined && !text(c.parentAgentId) || c.parentProjectPath !== undefined && (!text(c.parentProjectPath, 4096) || !path.isAbsolute(c.parentProjectPath))
      || c.worktreePath !== undefined && (!text(c.worktreePath, 4096) || !path.isAbsolute(c.worktreePath)) || c.branch !== undefined && !text(c.branch, 1024)
      || c.creation !== undefined && (!record(c.creation) || !text(c.creation.state)))) fail('patch_plan_agents_unavailable');
    for (const value of values as DurableAgentConfig[]) rows.push({ project, config: structuredClone(value), registration: hash([project, value]) });
    if (rows.length > 5000) fail('patch_plan_inventory_limit');
  }
  if (new Set(rows.map(r => r.config.id)).size !== rows.length) fail('patch_plan_agent_ambiguous');
  const root = rows.find(r => r.project.id === selection.projectId && r.config.id === selection.agentId);
  if (!root || isDisposedAgent(root.config)) fail('patch_plan_target_unavailable');
  const affected: Row[] = [root], visible: Row[] = [], seen = new Set([root.config.id]);
  for (let index = 0; index < affected.length; index++) {
    const parent = affected[index];
    for (const row of rows.filter(r => r.config.parentAgentId === parent.config.id)) {
      const parentPath = row.config.parentProjectPath ?? row.project.path;
      if (!projects.some(p => p.path === parentPath)) fail('patch_plan_helper_parent_unsupported');
      if (parentPath !== parent.project.path) continue;
      if (seen.has(row.config.id)) fail('patch_plan_helper_cycle');
      seen.add(row.config.id); affected.push(row);
      if (!isDisposedAgent(row.config)) visible.push(row);
      if (visible.length > 64) fail('patch_plan_helper_limit');
    }
  }
  const destructive = [root, ...(selection.helpers === 'dispose' ? visible : [])];
  if (destructive.length > 8) fail('patch_plan_target_limit');
  for (const row of [root, ...visible]) {
    if (row.config.creation?.state === 'creating' || isDispatcherPath(row.project.path) || isDispatcherIdentityAgentId(row.config.id)) fail('patch_plan_target_unsupported');
    if (destructive.includes(row) && (!text(row.config.worktreePath, 4096) || !path.isAbsolute(row.config.worktreePath)
      || !/^[a-f0-9]{40}$/.test(row.config.branchStartSha ?? ''))) fail('patch_plan_base_or_worktree_unsupported');
    // The native local release predicate treats explicit same-project parent paths differently. Refuse this ambiguous keep case.
    if (selection.helpers === 'keep' && row !== root && row.config.parentProjectPath === row.project.path) fail('patch_plan_helper_parent_unsupported');
  }
  const roleCurrent = () => {
    current(); for (const row of [root, ...visible]) if (isDispatcherIdentityAgentId(row.config.id)) fail('patch_plan_target_unsupported');
  };
  const branches = (row: Row) => destructive.filter(other => other.project.id === row.project.id).flatMap(other => other.config.branch ? [other.config.branch] : []).sort();
  const describe = async (row: Row): Promise<DeleteAgentReviewTarget> => {
    roleCurrent();
    const work = row.config.worktreePath ? structuredClone(await inspect(row.project.path, row.config.id, branches(row), roleCurrent)) : undefined;
    roleCurrent();
    if (row.config.worktreePath && (!work || !work.isValid || work.checkError || work.worktreeMissing || !Array.isArray(work.uncommittedFiles)
      || !Array.isArray(work.unpushedCommits) || !text(work.branch, 1024) || Buffer.byteLength(canonical(work)) > 32 * 1024
      || row.config.branch && work.branch !== row.config.branch)) fail('patch_plan_worktree_unavailable');
    return { project: row.project.path, agentId: row.config.id, name: row.config.name,
      ...(row.config.worktreePath && { worktreePath: row.config.worktreePath }), ...(row.config.branch && { branch: row.config.branch }), ...(work && { work }) };
  };
  const buildReview = async (): Promise<DeleteAgentsReview> => {
    const target = await describe(root), helperTargets: DeleteAgentReviewTarget[] = [];
    for (const row of visible) helperTargets.push(await describe(row));
    roleCurrent(); for (const receipt of receipts) if (!receipt.current()) fail(); roleCurrent();
    const review: DeleteAgentsReview = { items: [{ index: 0, requestedProject: root.project.displayName || root.project.name, requestedAgent: root.config.name,
      status: 'ready', target, worktree: 'delete', mode: 'save-patch', helpers: selection.helpers, force: selection.force, helperTargets }] };
    if (!reviewApprovalView({ requestId: '00000000-0000-4000-8000-000000000000', toolName: DELETE_PATCH_COMMAND, deleteReview: review })?.canonical) fail('patch_plan_review_limit');
    return review;
  };
  const review = await buildReview(), reviewVersion = canonical(review);
  const resolve = async (ref: PatchTargetRef): Promise<RegisteredPatchTarget | undefined> => {
    roleCurrent(); const row = destructive.find(r => r.project.id === ref.projectId && r.config.id === ref.agentId);
    if (!row) return undefined;
    return { root: row.config.worktreePath!, base: row.config.branchStartSha!, registration: row.registration, current: roleCurrent };
  };
  return {
    review: structuredClone(review), targets: destructive.map(row => ({ projectId: row.project.id, agentId: row.config.id })), resolve,
    /** Suggested descendant-before-parent order, not an effect permission or a substitute for local cascade guards. */
    removalOrder: [...(selection.helpers === 'dispose' ? [...visible].reverse() : []), root].map(row => ({ projectId: row.project.id, agentId: row.config.id })),
    /** Preparation-only view witness. It must not adopt metadata after the first owned effect. */
    current: roleCurrent,
    async assertReview() { if (canonical(await buildReview()) !== reviewVersion) fail('patch_plan_review_changed'); roleCurrent(); },
    /** Accept only the main-owned prepared summaries; this method is never a wire parser/effect permit. */
    bindPreparedOutputs(summaries: readonly DeletePatchOutputSummary[]): PatchOutcomeTarget[] {
      roleCurrent();
      if (summaries.length !== destructive.length || new Set(summaries.map(s => key(s.target))).size !== destructive.length) fail('patch_plan_outputs_mismatch');
      return destructive.map(row => {
        const ref = { projectId: row.project.id, agentId: row.config.id }, output = summaries.find(s => key(s.target) === key(ref));
        if (!output || output.base !== row.config.branchStartSha || !/^[a-f0-9]{40}$/.test(output.head) || !/^[a-f0-9]{64}$/.test(output.sourceVersion)) fail('patch_plan_outputs_mismatch');
        const membership = [{ projectPath: row.project.path, agentIds: [row.config.id] }];
        if (row === root && selection.helpers === 'keep') {
          const direct = visible.filter(child => child.config.parentAgentId === root.config.id && (child.config.parentProjectPath ?? child.project.path) === root.project.path);
          for (const child of direct) {
            let scope = membership.find(m => m.projectPath === child.project.path);
            if (!scope) { scope = { projectPath: child.project.path, agentIds: [] }; membership.push(scope); }
            scope.agentIds.push(child.config.id);
          }
        }
        for (const scope of membership) scope.agentIds.sort();
        return { target: ref, original: { projectPath: row.project.path, agentId: row.config.id, createdAt: row.config.createdAt,
          path: row.config.worktreePath!, branch: row.config.branch, head: output.head, registration: row.registration }, membership };
      });
    },
  };
}
