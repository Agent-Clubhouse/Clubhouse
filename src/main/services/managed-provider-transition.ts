import type { ManagedCompatibilityReceipt, ManagedPluginCarryOverDiff } from '../../shared/managed-agents-types';
import { compatibilityReceipt, pluginCarryOverDiff } from './managed-agents/compatibility';
import { delivered } from './managed-agents/delivery-records';
import { assertManagedProviderPlatform } from './managed-provider-platform';
/** Managed native-instruction preparation for guided provider changes (#3731, #5886).
 * This is not a running-delivery receipt. The read-only Codex terminal lane has
 * no skills and pre-writes only an absent AGENTS.md (MCPs arrive through launch
 * flags). Managed chat agents, agents with managed skills, and non-Codex targets
 * use managed-at-wake delivery via deliverManagedSetup without touching worktree
 * files during preview or apply. No existing file is overwritten, moved or
 * adopted by this transaction. */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as sync from 'node:fs';
import * as path from 'node:path';
import type { DurableAgentConfig, ManagedProviderTransition } from '../../shared/types';
import { providerDescriptor } from '../../shared/providers/descriptors';
import type { OrchestratorProvider } from '../orchestrators/types';
import { MobileControlError } from './mobile-control';
import { instructionsFileRel, managedGrantedSkillIds, renderManagedInstructions, resolveManagedSetup } from './managed-agents/delivery';
import { assertNoAmbientNativeInputsSync, inspectNativeInputs } from './managed-agents/native-preflight';
import { ManagedStartRefused } from './managed-agents/start-refused';
import { assetCatalogDir } from './asset-catalog/store';
import { getSettings as getChatRuntimeSettings, isChatEnabled } from './chat-runtime-settings';
import { resolveLaunchPlan } from '../../shared/agent-launch-plan';
import type { AgentRuntimeMode } from '../../shared/chat';
import { readLaunchWrapper, readProjectAgentDefaults } from './agent-settings-service';
import { readProviderSelectionCatalog, resolveProviderSelectionCatalog } from './provider-selection-catalog';
import { agentRegistry } from './agent-registry';
import { sameExactFileIdentity, statTimeMilliseconds, type ExactFileIdentity } from '../util/exact-file-identity';
import { stringifyWithExactIntegers } from '../util/exact-json';

const digest = (v: unknown) => createHash('sha256').update(stringifyWithExactIntegers(v)).digest('hex');
const refuse = (code: string): never => { throw new MobileControlError(code); };
const MAX_BYTES = 2 * 1024 * 1024;
interface FileState extends ExactFileIdentity { size: number; mtime: number; ctime: number; mode: number; text: string }
interface RootState extends ExactFileIdentity { real: string }
export type ManagedProviderDelivery = 'read_only_managed' | 'managed_at_wake';
export interface ManagedProviderPlan {
  delivery: ManagedProviderDelivery;
  fingerprint: string;
  blocked: string | null;
  /** Private witness: only an explicit reviewed Apply may replace a stale marker. */
  markerStale: boolean;
  root: RootState;
  sourceRel: string;
  targetRel: string;
  sourcePath: string;
  targetPath: string;
  source: FileState | null;
  target: FileState | null;
  instructions: string;
  composition: string;
  launchFingerprint: string;
  catalogFiles: string[];
  catalogEvidence: string[];
  grantedSkillIds: string[];
  compatibility?: ManagedCompatibilityReceipt;
  sourceCompatibility?: ManagedCompatibilityReceipt;
  carryOver?: ManagedPluginCarryOverDiff;
}
function assertPlanIdentity(plan: ManagedProviderPlan): void {
  if (!sameExactFileIdentity(plan.root, plan.root)
    || (plan.source !== null && !sameExactFileIdentity(plan.source, plan.source))
    || (plan.target !== null && !sameExactFileIdentity(plan.target, plan.target))) return refuse('stale_state');
}
function fileStateSync(file: string): FileState | null {
  let fd: number | undefined;
  try {
    fd = sync.openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = sync.fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.size > BigInt(MAX_BYTES)) return refuse('managed_instructions_unreadable');
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    const size = sync.readSync(fd, bytes, 0, bytes.length, 0);
    const after = sync.fstatSync(fd, { bigint: true });
    const named = sync.lstatSync(file, { bigint: true });
    if (named.isSymbolicLink() || !sameExactFileIdentity(st, named) || !sameExactFileIdentity(st, after) || st.size !== BigInt(size) || after.size !== BigInt(size) || st.mtimeNs !== after.mtimeNs || st.ctimeNs !== after.ctimeNs) return refuse('stale_state');
    return { dev: st.dev, ino: st.ino, size, mtime: statTimeMilliseconds(st.mtimeNs), ctime: statTimeMilliseconds(st.ctimeNs), mode: Number(st.mode), text: bytes.subarray(0, size).toString('utf8') };
  } catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null; throw err; }
  finally { if (fd !== undefined) sync.closeSync(fd); }
}
function rootStateSync(cwd: string): RootState {
  const st = sync.lstatSync(cwd, { bigint: true });
  if (!st.isDirectory() || st.isSymbolicLink() || !sameExactFileIdentity(st, st)) return refuse('managed_workspace_unsupported');
  return { real: sync.realpathSync(cwd), dev: st.dev, ino: st.ino };
}
/** Unknown/unreadable never means empty. No skills directory is created. */
function assertNoAmbientSkills(root: string): void {
  for (const rel of ['.agents/skills', '.codex/skills']) {
    let at = root;
    for (const part of rel.split('/')) {
      at = path.join(at, part);
      try {
        const st = sync.lstatSync(at, { bigint: true });
        if (!st.isDirectory() || st.isSymbolicLink() || !sameExactFileIdentity(st, st)) return refuse('managed_delivery_unsupported');
      } catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') break; throw err; }
    }
    try { if (sync.readdirSync(path.join(root, rel)).length) return refuse('managed_delivery_unsupported'); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  }
  if (fileStateSync(path.join(root, 'AGENTS.override.md'))) return refuse('managed_delivery_unsupported');
}
function launchSettingsEvidence(projectPath: string): string {
  // Existing forgiving settings readers cannot distinguish unreadable from absent.
  const file = fileStateSync(path.join(projectPath, '.clubhouse', 'settings.json'));
  const raw = file ? JSON.parse(file.text) : {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.launchWrapper || raw.agentDefaults?.commandPrefix) return refuse('managed_delivery_unsupported');
  return digest([file, file ? null : fileStateSync(path.join(projectPath, '.clubhouse', 'settings.json.bak'))]);
}
function nativeFingerprint(root: RootState, target: FileState | null) { return digest([root, target]); }
function assertIsolated(rows: readonly DurableAgentConfig[], root: RootState, agentId: string): void {
  const peers = [...rows.filter((row) => row.id !== agentId).flatMap((row) => row.worktreePath ? [row.worktreePath] : []),
    ...[...agentRegistry.getAllRegistrations()].filter(([id]) => id !== agentId).flatMap(([, row]) => row.cwd ? [row.cwd] : [])];
  for (const peer of peers) {
    try { if (sync.realpathSync(peer) === root.real) return refuse('managed_workspace_shared'); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  }
}
function nativeSettingsEvidence(root: string): string {
  const dir = path.join(root, '.codex');
  try { const st = sync.lstatSync(dir, { bigint: true }); if (!st.isDirectory() || st.isSymbolicLink() || !sameExactFileIdentity(st, st)) return refuse('managed_delivery_unsupported'); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
  return digest([fileStateSync(path.join(dir, 'config.toml')), fileStateSync(path.join(dir, 'hooks.json'))]);
}
function splitSafeRelPath(rel: string): string[] {
  const normalized = rel.replace(/\\/g, '/');
  if (!normalized || normalized.includes('\0') || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return refuse('managed_transition_unsupported');
  const parts = normalized.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return refuse('managed_transition_unsupported');
  return parts;
}
function fileStateRelSync(rootReal: string, rel: string): FileState | null {
  const parts = splitSafeRelPath(rel);
  const parents: Array<{ dir: string; st: sync.BigIntStats }> = [];
  let dir = rootReal;
  for (let i = 0; i < parts.length - 1; i++) {
    dir = path.join(dir, parts[i]);
    try {
      const st = sync.lstatSync(dir, { bigint: true });
      if (!st.isDirectory() || st.isSymbolicLink() || !sameExactFileIdentity(st, st)) return refuse('managed_instructions_unreadable');
      parents.push({ dir, st });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }
  const file = fileStateSync(path.join(dir, parts[parts.length - 1]));
  for (const { dir: parentDir, st: before } of parents) {
    let after: sync.BigIntStats;
    try { after = sync.lstatSync(parentDir, { bigint: true }); }
    catch { return refuse('stale_state'); }
    if (!after.isDirectory() || after.isSymbolicLink() || !sameExactFileIdentity(before, after)) return refuse('stale_state');
  }
  return file;
}
async function readRelFile(rootReal: string, rel: string): Promise<FileState | null> {
  const parts = splitSafeRelPath(rel);
  const parents: Array<{ dir: string; st: sync.BigIntStats }> = [];
  let dir = rootReal;
  for (let i = 0; i < parts.length - 1; i++) {
    dir = path.join(dir, parts[i]);
    try {
      const st = await fs.lstat(dir, { bigint: true });
      if (!st.isDirectory() || st.isSymbolicLink() || !sameExactFileIdentity(st, st)) return refuse('managed_instructions_unreadable');
      parents.push({ dir, st });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }
  const file = await readFile(path.join(dir, parts[parts.length - 1]));
  for (const { dir: parentDir, st: before } of parents) {
    let after: sync.BigIntStats;
    try { after = await fs.lstat(parentDir, { bigint: true }); }
    catch { return refuse('stale_state'); }
    if (!after.isDirectory() || after.isSymbolicLink() || !sameExactFileIdentity(before, after)) return refuse('stale_state');
  }
  return file;
}
function assertManagedDeliveryBase(projectPath: string, agent: DurableAgentConfig, resolved: Awaited<ReturnType<typeof resolveManagedSetup>>): string {
  if (resolved.mcps.some((m) => m.droppedEnvValues.length) || agent.agentFile || agent.agentSource) {
    return refuse('managed_delivery_unsupported');
  }
  return launchSettingsEvidence(projectPath);
}
/** The launch plan's Chat / CLI preference for this CLI (#5462). The lane applies its own
 * refusals, so only the CLI and the saved override go in and only the mode is read. */
function preferredRuntime(providerId: string, runtimeMode: AgentRuntimeMode | undefined): AgentRuntimeMode {
  const chatEnabled = isChatEnabled();
  return resolveLaunchPlan({ orchestrator: providerId, runtimeMode }, {
    request: { kind: 'durable' },
    chatEnabled,
    providerRuntime: chatEnabled ? getChatRuntimeSettings() : {}, // Not read with Chat off.
    legacyPermissionMode: 'auto', // Only decides access, which isn't read here.
  }).runtime.mode;
}
/** Whether a managed durable agent uses the pre-write read-only Codex terminal lane (no skills, flat target path). */
export function usesReadOnlyManagedLane(
  agent: Pick<DurableAgentConfig, 'runtimeMode' | 'contextWindow' | 'managed'>,
  provider: Pick<OrchestratorProvider, 'id' | 'conventions' | 'buildMcpArgs'>,
  skillCount: number = (agent.managed?.skills.length ?? 0) + managedGrantedSkillIds(agent as DurableAgentConfig).length,
): boolean {
  if (!providerDescriptor(provider.id)?.supportsReadOnlyManagedMcpArgs
    || provider.conventions.settingsFormat !== 'toml'
    || !provider.buildMcpArgs
    || skillCount !== 0
    || preferredRuntime(provider.id, agent.runtimeMode) !== 'terminal'
    || !!agent.contextWindow) return false;
  return splitSafeRelPath(instructionsFileRel(provider as OrchestratorProvider)).length === 1;
}
function assertReadOnlyLane(projectPath: string, agent: DurableAgentConfig, provider: OrchestratorProvider, resolved: Awaited<ReturnType<typeof resolveManagedSetup>>, root: RootState): void {
  if (resolved.missing.length) return refuse('managed_parts_missing');
  if (resolved.pluginProjection?.blocked) return refuse('plugin_projection_blocked');
  if (!providerDescriptor(provider.id)?.supportsReadOnlyManagedMcpArgs || provider.conventions.settingsFormat !== 'toml' || !provider.buildMcpArgs
    || resolved.skills.length || resolved.mcps.some((m) => m.droppedEnvValues.length)
    || preferredRuntime(provider.id, agent.runtimeMode) !== 'terminal'
    || agent.contextWindow || agent.agentFile || agent.agentSource) return refuse('managed_delivery_unsupported');
  assertNoAmbientSkills(root.real);
  assertNoAmbientNativeInputsSync(root.real, provider.id);
  launchSettingsEvidence(projectPath);
}
async function rootState(cwd: string): Promise<RootState> {
  const st = await fs.lstat(cwd, { bigint: true });
  if (!st.isDirectory() || st.isSymbolicLink() || !sameExactFileIdentity(st, st)) return refuse('managed_workspace_unsupported');
  return { real: await fs.realpath(cwd), dev: st.dev, ino: st.ino };
}
/** Plain files only; distinguish absent from empty, and bind identity as well as bytes. */
async function readFile(file: string): Promise<FileState | null> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = await handle.stat({ bigint: true });
    if (!st.isFile() || st.size > BigInt(MAX_BYTES)) return refuse('managed_instructions_unreadable');
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let used = 0;
    while (used < bytes.length) {
      const read = await handle.read(bytes, used, bytes.length - used, used);
      if (!read.bytesRead) break;
      used += read.bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (used > MAX_BYTES || after.size !== BigInt(used) || st.size !== after.size || st.mtimeNs !== after.mtimeNs || st.ctimeNs !== after.ctimeNs) return refuse('stale_state');
    const named = await fs.lstat(file, { bigint: true });
    if (named.isSymbolicLink() || !sameExactFileIdentity(named, st) || !sameExactFileIdentity(st, after)) return refuse('stale_state');
    return { dev: st.dev, ino: st.ino, size: used, mtime: statTimeMilliseconds(st.mtimeNs), ctime: statTimeMilliseconds(st.ctimeNs), mode: Number(st.mode), text: bytes.subarray(0, used).toString('utf8') };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  } finally { await handle?.close(); }
}
export async function previewManagedProviderTransition(projectPath: string, agent: DurableAgentConfig, current: OrchestratorProvider, provider: OrchestratorProvider,
  options: { reestablishMarker?: boolean } = {}): Promise<ManagedProviderPlan> {
  assertManagedProviderPlatform();
  if (!agent.managed || !agent.worktreePath || path.resolve(agent.worktreePath) === path.resolve(projectPath)) return refuse('managed_workspace_unsupported');
  const sourceRel = instructionsFileRel(current);
  const targetRel = instructionsFileRel(provider);
  const sourceParts = splitSafeRelPath(sourceRel);
  const targetParts = splitSafeRelPath(targetRel);
  const root = await rootState(agent.worktreePath);
  const { peekDurableConfigsChecked } = await import('./agent-config');
  const inventory = await peekDurableConfigsChecked(projectPath, { strict: true });
  if (!inventory.readable) return refuse('managed_workspace_unverified');
  assertIsolated(inventory.agents, root, agent.id);
  const sourcePath = path.join(root.real, ...sourceParts);
  const targetPath = path.join(root.real, ...targetParts);
  const { managedAgents } = await import('./managed-agents');
  const grantedSkillIds = [...managedGrantedSkillIds(agent)].sort();
  const resolved = await resolveManagedSetup(managedAgents(), agent.managed, agent, { projectPath, provider });
  const sourceResolved = await resolveManagedSetup(managedAgents(), agent.managed, agent, { projectPath, provider: current });
  const materialized = delivered.get(agent.id)?.pluginProjection;
  const running = [...agentRegistry.getAllRegistrations()].some(([id]) => id === agent.id);
  const compatibility = compatibilityReceipt({ desired: resolved.pluginProjection, materialized, running });
  const sourceCompatibility = compatibilityReceipt({ desired: sourceResolved.pluginProjection, materialized, running });
  const carryOver = sourceResolved.pluginProjection && resolved.pluginProjection
    ? pluginCarryOverDiff(sourceResolved.pluginProjection, resolved.pluginProjection) : undefined;
  const effectiveAgent = current.id === provider.id ? agent : { ...agent, contextWindow: undefined };
  const launchEvidence = assertManagedDeliveryBase(projectPath, effectiveAgent, resolved);
  const delivery: ManagedProviderDelivery = usesReadOnlyManagedLane(effectiveAgent, provider, resolved.skills.length)
    ? 'read_only_managed'
    : 'managed_at_wake';
  if (delivery === 'read_only_managed') assertNoAmbientSkills(root.real);
  const readOnlyPreflight = delivery === 'read_only_managed' ? await inspectNativeInputs(root.real, provider.id) : null;
  const sourceInstructions = await renderManagedInstructions(projectPath, agent, sourceResolved, current.id);
  const instructions = await renderManagedInstructions(projectPath, agent, resolved, provider.id);
  const composition = digest(resolved);
  const catalogFiles = [...new Set([path.join(assetCatalogDir(), 'catalog.json'), ...[...resolved.blocks, ...resolved.skills, ...resolved.mcps].filter(p => !('pluginId' in p && p.pluginId)).map((p) => path.join(assetCatalogDir(), 'revisions', p.id, `${p.revision}.json`)),
    ...(resolved.pluginProjection?.plugins ?? []).map(p => path.join(assetCatalogDir(), 'revisions', p.id, `${p.revision}.json`)),
    ...(resolved.pluginProjection?.constituents ?? []).map(p => path.join(assetCatalogDir(), 'revisions', p.constituentAssetId, `${p.constituentRevision}.json`))])];
  const catalogEvidence = catalogFiles.map((file) => digest(fileStateSync(file)));
  const [source, target] = await Promise.all([readRelFile(root.real, sourceRel), readRelFile(root.real, targetRel)]);
  const markerStale = !!agent.providerTransition && current.id === provider.id
    && (delivery !== 'read_only_managed'
      || agent.providerTransition.composition !== composition
      || agent.providerTransition.nativeFingerprint !== nativeFingerprint(root, target));
  const blocked = markerStale && !options.reestablishMarker ? 'managed_transition_stale'
    : resolved.missing.length ? 'managed_parts_missing'
    : resolved.pluginProjection?.blocked ? 'plugin_projection_blocked'
    : readOnlyPreflight && readOnlyPreflight.findings.length > 0 ? 'native_input_unisolated'
    : delivery === 'read_only_managed' && source?.text !== sourceInstructions ? 'managed_source_conflict'
      : delivery === 'read_only_managed' && target !== null && target.text !== instructions ? 'managed_target_conflict' : null;
  const launchFingerprint = delivery === 'read_only_managed'
    ? digest([launchEvidence, nativeSettingsEvidence(root.real)])
    : digest([launchEvidence]);
  const fingerprint = digest({ delivery, root, sourceRel, targetRel, source, target, composition, instructions, ...(sourceInstructions !== instructions && { sourceInstructions }), blocked, launchFingerprint, catalogEvidence, grantedSkillIds, compatibility, sourceCompatibility, carryOver });
  return { delivery, fingerprint, blocked, markerStale, root, sourceRel, targetRel, sourcePath, targetPath, source, target, composition, instructions, launchFingerprint, catalogFiles, catalogEvidence, grantedSkillIds, compatibility, sourceCompatibility, carryOver };
}

export function providerSettingsCommitFence(projectPath: string): () => void {
  const witness = launchSettingsEvidence(projectPath);
  return () => { if (launchSettingsEvidence(projectPath) !== witness) return refuse('stale_state'); };
}
export function managedProviderCommitFence(
  projectPath: string,
  plan: ManagedProviderPlan,
  options: { allowDeliveredInstructions?: boolean } = {},
): (agent: DurableAgentConfig) => void {
  assertManagedProviderPlatform();
  return (agent) => {
    assertManagedProviderPlatform();
    assertPlanIdentity(plan);
    const delivery: ManagedProviderDelivery = plan.delivery ?? 'read_only_managed';
    if (delivery === 'read_only_managed') {
      if (managedGrantedSkillIds(agent).length || agent.managed?.skills.length) return refuse('stale_state');
    } else if (digest([...managedGrantedSkillIds(agent)].sort()) !== digest(plan.grantedSkillIds)) {
      return refuse('stale_state');
    }
    const primary = fileStateSync(path.join(projectPath, '.clubhouse', 'agents.json'));
    const rows: unknown = primary ? JSON.parse(primary.text) : null;
    if (!Array.isArray(rows)) return refuse('managed_workspace_unverified');
    assertIsolated(rows, plan.root, agent.id);
    const matches = rows.filter((row) => row && typeof row === 'object' && row.id === agent.id);
    const withoutSleep = (row: DurableAgentConfig) => { const copy = { ...row }; delete copy.lastSleep; return copy; };
    if (matches.length !== 1 || digest(withoutSleep(matches[0])) !== digest(withoutSleep(agent))) return refuse('stale_state');
    if (delivery === 'read_only_managed') {
      assertNoAmbientSkills(plan.root.real);
      assertNoAmbientNativeInputsSync(plan.root.real, 'codex-cli');
      const currentSource = plan.sourceRel ? fileStateRelSync(plan.root.real, plan.sourceRel) : fileStateSync(plan.sourcePath);
      if (digest(rootStateSync(plan.root.real)) !== digest(plan.root) || digest(currentSource) !== digest(plan.source)
        || digest(fileStateSync(plan.targetPath)) !== digest(plan.target)
        || digest([launchSettingsEvidence(projectPath), nativeSettingsEvidence(plan.root.real)]) !== plan.launchFingerprint
        || plan.catalogFiles.some((file, i) => digest(fileStateSync(file)) !== plan.catalogEvidence[i])) return refuse('stale_state');
      return;
    }
    const currentSource = fileStateRelSync(plan.root.real, plan.sourceRel);
    const currentTarget = fileStateRelSync(plan.root.real, plan.targetRel);
    const instructionsDrifted = !options.allowDeliveredInstructions
      && (digest(currentSource) !== digest(plan.source) || digest(currentTarget) !== digest(plan.target));
    if (digest(rootStateSync(plan.root.real)) !== digest(plan.root)
      || instructionsDrifted
      || digest([launchSettingsEvidence(projectPath)]) !== plan.launchFingerprint
      || plan.catalogFiles.some((file, i) => digest(fileStateSync(file)) !== plan.catalogEvidence[i])) return refuse('stale_state');
  };
}

export function managedProviderMarker(agentId: string, plan: ManagedProviderPlan): ManagedProviderTransition {
  assertManagedProviderPlatform();
  if ((plan.delivery ?? 'read_only_managed') !== 'read_only_managed' || !plan.target || plan.target.text !== plan.instructions || plan.blocked) return refuse('managed_instructions_unprepared');
  assertPlanIdentity(plan);
  return { version: 2, agentId, provider: 'codex-cli', delivery: 'read_only_managed', composition: plan.composition, nativeFingerprint: nativeFingerprint(plan.root, plan.target) };
}

/** Every start/resume/restart reaches this before legacy cleanup. No native
 * managed output is written. A synchronous closure rechecks evidence at the
 * actual PTY creation boundary, after cwd and command preparation awaits. */
export async function managedProviderStartGuard(projectPath: string, agent: DurableAgentConfig, provider: OrchestratorProvider, cwd: string, current: () => Readonly<DurableAgentConfig> | null): Promise<() => void> {
  assertManagedProviderPlatform();
  const marker = agent.providerTransition;
  if (!marker || marker.version !== 2 || marker.agentId !== agent.id || marker.provider !== provider.id || marker.delivery !== 'read_only_managed'
    || agent.orchestrator !== provider.id || !agent.managed || !agent.worktreePath || path.resolve(cwd) !== path.resolve(agent.worktreePath)) return refuse('managed_transition_stale');
  const root = await rootState(cwd);
  if (root.real === await fs.realpath(projectPath)) return refuse('managed_workspace_unsupported');
  const catalogPath = path.join(assetCatalogDir(), 'catalog.json');
  const catalogBefore = digest(fileStateSync(catalogPath));
  const { managedAgents } = await import('./managed-agents');
  const settings = launchSettingsEvidence(projectPath);
  const nativeSettings = nativeSettingsEvidence(root.real);
  await readProjectAgentDefaults(projectPath, { strict: true });
  await readLaunchWrapper(projectPath, { strict: true });
  if (launchSettingsEvidence(projectPath) !== settings) return refuse('managed_transition_stale');
  const resolved = await resolveManagedSetup(managedAgents(), agent.managed, agent, { projectPath, provider });
  assertReadOnlyLane(projectPath, agent, provider, resolved, root);
  const preflight = await inspectNativeInputs(root.real, provider.id);
  if (preflight.findings.length > 0) {
    throw new ManagedStartRefused(
      'native_input_unisolated',
      preflight.refusalMessage ?? `Managed launch on the read-only ${provider.id} lane refused because unreviewed native executable inputs are present in the worktree.`,
    );
  }
  const text = await renderManagedInstructions(projectPath, agent, resolved, provider.id);
  const targetPath = path.join(root.real, instructionsFileRel(provider));
  const target = await readFile(targetPath);
  if (target?.text !== text || digest(resolved) !== marker.composition || nativeFingerprint(root, target) !== marker.nativeFingerprint) return refuse('managed_transition_stale');
  const catalogFiles = [catalogPath, ...[...resolved.blocks, ...resolved.skills, ...resolved.mcps].map((p) => path.join(assetCatalogDir(), 'revisions', p.id, `${p.revision}.json`))];
  const catalogEvidence = catalogFiles.map((file) => digest(fileStateSync(file)));
  if (digest(fileStateSync(catalogPath)) !== catalogBefore) return refuse('managed_transition_stale');
  const resolvedAgain = await resolveManagedSetup(managedAgents(), agent.managed, agent, { projectPath, provider });
  if (digest(resolvedAgain) !== marker.composition || catalogFiles.some((file, i) => digest(fileStateSync(file)) !== catalogEvidence[i])) return refuse('managed_transition_stale');
  const selection = await readProviderSelectionCatalog(provider, agent.model, agent.effort, !!agent.model && agent.model !== 'default');
  if (selection.blocked) return refuse(selection.blocked);
  const configFingerprint = (value: Readonly<DurableAgentConfig> | null) => {
    if (!value) return '';
    const copy = { ...value }; delete copy.lastSleep;
    return digest(copy);
  };
  const config = configFingerprint(agent);
  const savedConfig = () => {
    const raw = fileStateSync(path.join(projectPath, '.clubhouse', 'agents.json'));
    if (!raw) return null;
    const rows: unknown = JSON.parse(raw.text);
    if (!Array.isArray(rows)) return null;
    assertIsolated(rows, root, agent.id);
    const matches = rows.filter((row) => row && typeof row === 'object' && row.id === agent.id);
    return matches.length === 1 ? matches[0] as DurableAgentConfig : null;
  };
  if (configFingerprint(savedConfig()) !== config) return refuse('managed_transition_stale');
  return () => {
    assertManagedProviderPlatform();
    const currentSelection = resolveProviderSelectionCatalog(provider.peekModels?.() ?? null, agent.model, agent.effort, !!agent.model && agent.model !== 'default', undefined, provider);
    if (currentSelection.blocked || (provider.peekModels && currentSelection.fingerprint !== selection.fingerprint)) return refuse('managed_transition_stale');
    if (configFingerprint(current() ?? savedConfig()) !== config || configFingerprint(savedConfig()) !== config || digest(rootStateSync(cwd)) !== digest(root)
      || nativeFingerprint(rootStateSync(cwd), fileStateSync(targetPath)) !== marker.nativeFingerprint
      || managedGrantedSkillIds(agent).length || launchSettingsEvidence(projectPath) !== settings
      || nativeSettingsEvidence(root.real) !== nativeSettings
      || catalogFiles.some((file, index) => digest(fileStateSync(file)) !== catalogEvidence[index])
      || preferredRuntime(provider.id, agent.runtimeMode) !== 'terminal') return refuse('managed_transition_stale');
    assertNoAmbientSkills(root.real);
    assertNoAmbientNativeInputsSync(root.real, provider.id);
  };
}

/** Prepare the absent file. The rejection callback reports retained/uncertain
 * bytes without unlinking a path a person could replace. Retry requires a
 * fresh preview; partial/custom bytes block it. */
export async function prepareManagedProviderTransition(plan: ManagedProviderPlan, assertCurrent: () => Promise<void>): Promise<() => Promise<void>> {
  assertManagedProviderPlatform();
  await assertCurrent();
  if (plan.blocked) return refuse(plan.blocked);
  assertPlanIdentity(plan);
  if (plan.delivery === 'managed_at_wake') {
    if (digest(await rootState(plan.root.real)) !== digest(plan.root)) return refuse('stale_state');
    return async () => {};
  }
  if (plan.target) return async () => {};
  let created: FileState | null = null;
  let createdByOperation = false;
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  const reportRetention = async () => {
    if (!createdByOperation) return;
    // Node exposes no atomic identity-conditional unlink. Retain even our own
    // inert bytes rather than deleting a person's late replacement via path.
    let unchanged = false;
    try {
      const now = await readFile(plan.targetPath);
      unchanged = !!created && digest(now) === digest(created) && digest(await rootState(plan.root.real)) === digest(plan.root);
    } catch { /* telemetry-exempt: failed observation cannot authorize cleanup or claim intact bytes. */ }
    throw new MobileControlError(unchanged ? 'managed_preparation_retained' : 'managed_rollback_conflict', 409, 'failed',
      'Native preparation may remain. Review the saved configuration and conflicts before retrying.',
      { transition: { nativePreparation: 'may_remain', completeness: 'unverified' } });
  };
  try {
    if (digest(await rootState(plan.root.real)) !== digest(plan.root)) return refuse('stale_state');
    handle = await fs.open(plan.targetPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    createdByOperation = true;
    // Capture partial writes too, so failure cannot leave a truncated target.
    try {
      await handle.writeFile(plan.instructions, 'utf8');
      await handle.sync();
    } finally {
      const st = await handle.stat({ bigint: true });
      if (!sameExactFileIdentity(st, st)) refuse('stale_state');
      const bytes = Buffer.alloc(Number(st.size));
      await handle.read(bytes, 0, bytes.length, 0);
      created = { dev: st.dev, ino: st.ino, size: Number(st.size), mtime: statTimeMilliseconds(st.mtimeNs), ctime: statTimeMilliseconds(st.ctimeNs), mode: Number(st.mode), text: bytes.toString('utf8') };
      await handle.close(); handle = undefined;
    }
    const currentSource = plan.sourceRel ? await readRelFile(plan.root.real, plan.sourceRel) : await readFile(plan.sourcePath);
    if (digest(currentSource) !== digest(plan.source)) return refuse('stale_state');
    return reportRetention;
  } catch (err) {
    try { await handle?.close(); } catch { /* telemetry-exempt: preparation still gets an explicit retention receipt. */ }
    await reportRetention();
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return refuse('stale_state');
    throw err;
  }
}
