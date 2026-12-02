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
import { agentConfigGeneration, flushAgentConfig, peekCachedDurableConfigs } from './agent-config';
import { isDispatcherIdentityAgentId, isDispatcherPath } from './dispatcher/dispatcher-service';
import { readReadOnlyPrimaryMetadata, createReadOnlyMetadataBudget } from './read-only-agent-target-witness';
import type { RegisteredPatchTarget, PatchTargetRef } from './delete-patch-preparation';
import type { PatchOutcomeTarget } from './delete-patch-outcomes';
import { inspectDeletePatchWorktree, type PatchInspection, type PatchInspectionTarget } from './delete-patch-worktree-read';
import { createDeletePatchMembershipReader, type PatchMembershipChange } from './delete-patch-membership';
import { captureOriginalPatchSourceSequence } from './delete-patch-sequence-source';
import type { PatchRemovalProgressReceipt } from './delete-patch-removal';
import { compareStoppedPatchRows, type StoppedPatchTarget } from './delete-patch-exit-rows';
import { captureDeletePatchNativeMetadata } from './delete-patch-native-metadata';

export class DeletePatchPlanError extends Error { constructor(readonly code: string) { super(code); } }
const fail = (code = 'patch_plan_changed'): never => { throw new DeletePatchPlanError(code); };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max = 256): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !v.includes('\0');
const hash = (v: unknown) => createHash('sha256').update(canonical(v)).digest('hex');
const key = (ref: PatchTargetRef) => canonical([ref.projectId, ref.agentId]);
function checkInspection(evidence: PatchInspection): void {
  const result: unknown = evidence.current();
  if (result && typeof (result as { then?: unknown }).then === 'function') {
    void Promise.resolve(result).catch(() => {}); // telemetry-exempt: a final inspection witness must be synchronous.
    fail('patch_plan_async_inspection');
  }
}
interface Project { id: string; path: string; name: string; displayName?: string }
interface Row { project: Project; config: DurableAgentConfig; registration: string }
interface Ports {
  /** Main-owned read only, already bound to original metadata instead of looking up another row. */
  inspect(original: Readonly<PatchInspectionTarget>, excludedBranches: readonly string[], current: () => void): Promise<PatchInspection>;
  /** Same original owner/host lifetime for read-only post-effect evidence; independent of preparation-byte disposal. */
  originalOwnerCurrent?(): void;
}
function stamp(file: string, namespace = false): string {
  try {
    const s = fs.lstatSync(file, { bigint: true });
    return namespace ? `${s.dev}:${s.ino}:${s.mode}:${s.uid}:${s.gid}:${s.birthtimeNs}` : `${s.dev}:${s.ino}:${s.mode}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'; throw error; }
}

export async function prepareHostDeletePatchPlan(rawSelection: DeletePatchSelection, originalCurrent: () => void, ports: Ports = { inspect: inspectDeletePatchWorktree }) {
  const authority = originalCurrent, ownerCurrent = ports.originalOwnerCurrent?.bind(ports) ?? authority, inspect = ports.inspect.bind(ports);
  authority();
  if (!rawSelection || !text(rawSelection.projectId) || !text(rawSelection.agentId)
    || !['dispose', 'keep'].includes(rawSelection.helpers) || typeof rawSelection.force !== 'boolean') fail('patch_plan_invalid_selection');
  const selection = { projectId: rawSelection.projectId, agentId: rawSelection.agentId, helpers: rawSelection.helpers, force: rawSelection.force };
  const registry = projectRegistryMutationState(), configGeneration = agentConfigGeneration();
  let membershipGeneration = configGeneration;
  if (registry.pending) fail();
  const budget = createReadOnlyMetadataBudget(), receipts: Array<{ current(): boolean }> = [], files = new Map<string, { value: string; namespace: boolean }>(), roots = new Map<string, string>();
  const agentMetadataFiles = new Set<string>();
  const pin = (file: string, namespace = false) => { if (!files.has(file)) files.set(file, { value: stamp(file, namespace), namespace }); };
  const metadata = (root: string, file: 'projects.json' | '.clubhouse/agents.json') => {
    const real = fs.realpathSync(root); roots.set(root, real); pin(real, true);
    pin(root, true); pin(file === 'projects.json' ? path.join(root, file) : path.join(root, '.clubhouse'), file !== 'projects.json');
    pin(path.join(root, file)); pin(path.join(root, file + '.bak'));
    if (file === '.clubhouse/agents.json') { agentMetadataFiles.add(path.join(root, file)); agentMetadataFiles.add(path.join(root, file + '.bak')); }
    const read = readReadOnlyPrimaryMetadata(root, file, { budget }); receipts.push(read.receipt); return read.raw;
  };
  const registrationCurrent = () => {
    ownerCurrent(); const state = projectRegistryMutationState();
    if (state.pending || state.generation !== registry.generation) fail();
    for (const [root, real] of roots) if (fs.realpathSync(root) !== real) fail();
    for (const [file, version] of files) if (!agentMetadataFiles.has(file) && stamp(file, version.namespace) !== version.value) fail();
  };
  const current = () => {
    authority(); registrationCurrent();
    if (agentConfigGeneration() !== membershipGeneration) fail();
    for (const [file, version] of files) if (stamp(file, version.namespace) !== version.value) fail();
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
  if ([root, ...visible].filter(row => row.config.worktreePath).length > 8) fail('patch_plan_worktree_limit');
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
  const transitionPathsWithoutInspection = new Set(destructive.map(row => row.project.path));
  if (selection.helpers === 'keep') for (const child of visible.filter(child => child.config.parentAgentId === root.config.id
    && (child.config.parentProjectPath ?? child.project.path) === root.project.path)) transitionPathsWithoutInspection.add(child.project.path);
  const membershipRegistrationCurrent = () => {
    registrationCurrent(); for (const row of [root, ...visible]) if (isDispatcherIdentityAgentId(row.config.id)) fail('patch_plan_target_unsupported');
    // Unchanged projects need observations, not reservations. Their ordinary
    // writers remain free to flush; any new membership retires this old plan.
    for (const project of projects.filter(project => !transitionPathsWithoutInspection.has(project.path))) {
      for (const file of [path.join(project.path, '.clubhouse/agents.json'), path.join(project.path, '.clubhouse/agents.json.bak')]) {
        const original = files.get(file); if (!original || stamp(file) !== original.value) fail();
      }
      const view = peekCachedDurableConfigs(project.path);
      if (view.state === 'too_large') fail();
      if (view.state === 'loaded' && canonical(view.agents) !== canonical(rows.filter(row => row.project.id === project.id).map(row => row.config))) fail();
    }
  };
  const branches = (row: Row) => destructive.filter(other => other.project.id === row.project.id).flatMap(other => other.config.branch ? [other.config.branch] : []).sort();
  const inspections = new Map<string, PatchInspection>();
  const rowKey = (row: Row) => key({ projectId: row.project.id, agentId: row.config.id });
  const describe = async (row: Row): Promise<DeleteAgentReviewTarget> => {
    roleCurrent();
    let work: WorktreeStatus | undefined;
    if (row.config.worktreePath) {
      const evidence = await inspect(Object.freeze({ projectPath: row.project.path, agentId: row.config.id, root: row.config.worktreePath,
        base: row.config.branchStartSha, registration: row.registration, branch: row.config.branch }), branches(row), roleCurrent);
      roleCurrent();
      if (!evidence || !/^[a-f0-9]{40}$/.test(evidence.head) || !/^[a-f0-9]{64}$/.test(evidence.sourceVersion) || typeof evidence.current !== 'function') fail('patch_plan_worktree_unavailable');
      const prior = inspections.get(rowKey(row));
      if (prior && (prior.head !== evidence.head || prior.sourceVersion !== evidence.sourceVersion)) fail('patch_plan_review_changed');
      checkInspection(prior ?? evidence); roleCurrent();
      if (!prior) inspections.set(rowKey(row), { work: structuredClone(evidence.work), head: evidence.head, sourceVersion: evidence.sourceVersion, current: evidence.current.bind(evidence) });
      work = structuredClone(evidence.work);
    }
    roleCurrent();
    if (row.config.worktreePath && (!work || !work.isValid || work.checkError || work.worktreeMissing || !Array.isArray(work.uncommittedFiles)
      || !Array.isArray(work.unpushedCommits) || typeof work.branch !== 'string' || work.branch.length > 1024 || work.branch.includes('\0') || Buffer.byteLength(canonical(work)) > 32 * 1024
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
    const inspection = inspections.get(rowKey(row))!;
    return { root: row.config.worktreePath!, base: row.config.branchStartSha!, registration: row.registration, current: roleCurrent,
      expectedHead: inspection.head, expectedSourceVersion: inspection.sourceVersion,
      assertReviewCurrent: () => { roleCurrent(); checkInspection(inspection); roleCurrent(); } };
  };
  /** Accept only the main-owned prepared summaries; never a wire parser/effect permit. */
  const bindPreparedOutputs = (summaries: readonly DeletePatchOutputSummary[]): PatchOutcomeTarget[] => {
      roleCurrent();
      if (summaries.length !== destructive.length || new Set(summaries.map(s => key(s.target))).size !== destructive.length) fail('patch_plan_outputs_mismatch');
      return destructive.map(row => {
        const ref = { projectId: row.project.id, agentId: row.config.id }, output = summaries.find(s => key(s.target) === key(ref));
        const inspected = inspections.get(rowKey(row))!;
        checkInspection(inspected); roleCurrent();
        if (!output || output.base !== row.config.branchStartSha || output.head !== inspected.head || output.sourceVersion !== inspected.sourceVersion) fail('patch_plan_outputs_mismatch');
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
  };
  const membershipTransitions = (targets: readonly PatchOutcomeTarget[]) => targets.map(target => ({ target, changes: target.membership.flatMap(scope => scope.agentIds.map(agentId => ({
    projectPath: scope.projectPath, agentId, kind: agentId === target.original.agentId && scope.projectPath === target.original.projectPath
      ? (target.target.agentId === root.config.id ? 'delete' : 'dispose') : 'release',
  } satisfies PatchMembershipChange))) }));
  const originalInventories = projects.map(project => ({ projectPath: project.path, agents: rows.filter(row => row.project.id === project.id).map(row => row.config) }));
  let membershipInventories = structuredClone(originalInventories);
  const stopped: StoppedPatchTarget[] = [];
  const originalCacheEntries = new Map<string, () => boolean>();
  const sameEntries = () => { for (const check of originalCacheEntries.values()) if (!check()) fail('patch_stopped_cache_replaced'); };
  const assertBeforeStops = () => {
    roleCurrent();
    for (const inventory of membershipInventories) {
      const view = peekCachedDurableConfigs(inventory.projectPath);
      if (transitionPathsWithoutInspection.has(inventory.projectPath) && view.state !== 'loaded') fail('patch_membership_pristine_cache_required');
      if (view.state === 'loaded') {
        if (canonical(view.agents) !== canonical(inventory.agents) || !view.current()) fail('patch_membership_pristine_cache_required');
        if (!originalCacheEntries.has(inventory.projectPath)) originalCacheEntries.set(inventory.projectPath, view.sameEntry);
      }
    }
    sameEntries();
    roleCurrent();
  };
  return {
    assertBeforeStops,
    /** Main-private stop receipt only. It may not be reconstructed from a controller DTO. */
    async acceptStoppedTarget(target: StoppedPatchTarget) {
      registrationCurrent(); sameEntries();
      if (!destructive.some(row => row.project.path === target.projectPath && row.config.id === target.agentId)
        || stopped.some(row => row.projectPath === target.projectPath && row.agentId === target.agentId)) fail('patch_stopped_rows_changed');
      await flushAgentConfig(target.projectPath); registrationCurrent(); sameEntries();
      const ownedFiles = new Set([path.join(target.projectPath, '.clubhouse/agents.json'), path.join(target.projectPath, '.clubhouse/agents.json.bak')]);
      for (const file of agentMetadataFiles) if (!ownedFiles.has(file) && stamp(file) !== files.get(file)!.value) fail();
      const exitBudget = createReadOnlyMetadataBudget();
      const samples = projects.map(project => ({ projectPath: project.path, read: readReadOnlyPrimaryMetadata(project.path, '.clubhouse/agents.json', { budget: exitBudget }) }));
      const actual = samples.map(sample => ({ projectPath: sample.projectPath, agents: sample.read.raw as DurableAgentConfig[] }));
      const accepted = compareStoppedPatchRows(originalInventories, actual, [...stopped, target]);
      const caches = accepted.filter(row => transitionPathsWithoutInspection.has(row.projectPath)).map(inventory => {
        const view = peekCachedDurableConfigs(inventory.projectPath);
        if (view.state !== 'loaded' || canonical(view.agents) !== canonical(inventory.agents) || !view.current()) fail('patch_membership_pristine_cache_required');
        return () => view.state === 'loaded' && view.current();
      });
      registrationCurrent(); sameEntries();
      for (const sample of samples) if (!sample.read.receipt.current()) fail();
      for (const check of caches) if (!check()) fail();
      membershipGeneration = agentConfigGeneration();
      for (const file of ownedFiles) files.set(file, { value: stamp(file), namespace: false });
      membershipInventories = accepted.map(row => ({ projectPath: row.projectPath, agents: structuredClone([...row.agents]) })); stopped.push({ ...target });
      assertBeforeStops();
    },
    review: structuredClone(review), targets: destructive.map(row => ({ projectId: row.project.id, agentId: row.config.id })), resolve,
    /** Suggested descendant-before-parent order, not an effect permission or a substitute for local cascade guards. */
    removalOrder: [...(selection.helpers === 'dispose' ? [...visible].reverse() : []), root].map(row => ({ projectId: row.project.id, agentId: row.config.id })),
    /** Preparation-only view witness. It must not adopt metadata after the first owned effect. */
    current: roleCurrent,
    async assertReview() { if (canonical(await buildReview()) !== reviewVersion) fail('patch_plan_review_changed'); roleCurrent(); },
    bindPreparedOutputs,
    /** Private native lifecycle binding, not a renderer-supplied path or a grant/approval DTO. */
    lifecycleParticipants() {
      roleCurrent(); return [root, ...visible].map(row => ({ projectId: row.project.id, projectPath: row.project.path, agentId: row.config.id, createdAt: row.config.createdAt,
        ...(row.config.worktreePath && { worktreePath: row.config.worktreePath }), ...(row.config.branch && { branch: row.config.branch }),
        ...(row.config.parentAgentId && { parentAgentId: row.config.parentAgentId }), ...(row.config.parentProjectPath && { parentProjectPath: row.config.parentProjectPath }) }));
    },
    /** Read-only post-effect evidence, separately pinned to the original registration and pre-effect rows. */
    createMembershipReader(summaries: readonly DeletePatchOutputSummary[]) {
      roleCurrent(); const targets = bindPreparedOutputs(summaries);
      const paths = new Set(targets.flatMap(target => target.membership.map(scope => scope.projectPath)));
      const inventories = membershipInventories.filter(project => paths.has(project.projectPath));
      const transitions = membershipTransitions(targets);
      const reader = createDeletePatchMembershipReader(inventories, transitions, membershipRegistrationCurrent);
      roleCurrent(); return reader;
    },
    /** Called by the coordinator after all-target retention/source capture, never from an unsubmitted preview. */
    createNativeMetadata(summaries: readonly DeletePatchOutputSummary[], originalMutationCurrent: () => void) {
      roleCurrent(); const targets = bindPreparedOutputs(summaries);
      const inventories = membershipInventories.filter(project => transitionPathsWithoutInspection.has(project.projectPath));
      const metadata = captureDeletePatchNativeMetadata(inventories, membershipTransitions(targets), membershipRegistrationCurrent, originalMutationCurrent);
      try { roleCurrent(); return metadata; } catch (error) { metadata.dispose(); throw error; }
    },
    /** Original source observations only; the caller still needs retained artifacts, task authority and metadata-write fences. */
    async captureSourceSequence(summaries: readonly DeletePatchOutputSummary[], originalObservations: () => readonly PatchRemovalProgressReceipt[]) {
      roleCurrent(); const targets = bindPreparedOutputs(summaries);
      // A worktree delete cannot also remove admitted project/app metadata namespaces, even through an alias.
      for (const target of targets) {
        const source = fs.realpathSync(target.original.path);
        if ([...roots.values()].some(admitted => admitted === source || admitted.startsWith(source + path.sep))) fail('patch_plan_registered_root_in_source');
      }
      const originals = targets.map(target => {
        const inspection = inspections.get(key(target.target))!;
        return { original: target.original, sourceVersion: inspection.sourceVersion,
          assertReviewCurrent: () => { roleCurrent(); checkInspection(inspection); roleCurrent(); } };
      });
      const sequence = await captureOriginalPatchSourceSequence(originals, membershipRegistrationCurrent, originalObservations);
      try { roleCurrent(); return sequence; } catch (error) { sequence.dispose(); throw error; }
    },
  };
}
