/** What a delivery recorded, and whether a setup has changed since. */
import {
  effectiveIsolateMcps, GRANT_GATED_SKILL_IDS, type ManagedNativeInputPreflightReport, type ManagedPluginProjectionSummary, type ManagedRunningSnapshot,
} from '../../../shared/managed-agents-types';
import type { DurableAgentConfig } from '../../../shared/types';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { DisplayReadError } from '../display-read-error';
import type { AntigravityInstructionsReceipt } from './antigravity-instructions';
import type { ManagedAgentsService } from './service';
import { withClubhouseSetup } from './setup-lists';

export interface DeliveryRecord {
  fingerprint: string;
  /** What the session started with, for Preview's "Running now" (D9). Set by a delivery, not by a fingerprint of the current setup. */
  snapshot?: Omit<ManagedRunningSnapshot, 'changes'>;
  /** Parts the setup lists that no longer exist, skipped this start. */
  missing?: number;
  deliveredAt: string;
  /** Skill ids actually written, excluding folders left to the project's own copy. */
  deliveredSkillIds?: string[];
  /** The effective provider actually used, including a project-default provider. */
  provider?: string;
  orchestrator?: string;
  parts: Record<string, { name: string; revision: number }>;
  order: string[];
  /** The launch settings the session started with, to name which one changed. */
  launch?: LaunchSettings;
  /** Antigravity (#3792): the instructions file was within its per-file limit. The aggregate rules budget isn't checked. */
  instructionsLimit?: AntigravityInstructionsReceipt;
  /** Canonical plugin projection receipt, including named inert exclusions/diagnostics (#6004). */
  pluginProjection?: ManagedPluginProjectionSummary;
  /** Native executable-input preflight report recorded for this launch/resume (#6004). */
  nativeInputPreflight?: ManagedNativeInputPreflightReport;
}

/** Settings only a start delivers: launch flags, or the chat session's options. */
interface LaunchSettings {
  /** Omitted on older receipts; null means this launch captured CLI default. */
  contextWindow?: string | null;
  sandbox?: string;
  /** Omitted on receipts before launch isolation was available. */
  isolateMcps?: boolean;
  approvalPolicy?: string;
  model: string | null;
  effort: string | null;
  access: string | null;
  freeAgentMode: boolean | null;
}

/**
 * A stable fingerprint of what a session gets only when it starts: parts,
 * revisions, order, the CLI and the launch settings. Orchestration is left
 * out: the gate and the helper tools read it live (#3197).
 */
export function setupFingerprint(agent: DurableAgentConfig, resolved: ResolvedSetupMetadata): DeliveryRecord {
  const parts: DeliveryRecord['parts'] = {};
  for (const p of [...resolved.blocks, ...resolved.skills, ...resolved.mcps]) parts[p.id] = { name: p.name, revision: p.revision };
  const order = [...resolved.blocks.map((b) => b.id), '|', ...resolved.skills.map((s) => s.id), '|', ...resolved.mcps.map((m) => m.id)];
  const launch: LaunchSettings = {
    ...(agent.managed && { isolateMcps: effectiveIsolateMcps(agent) }),
    ...(agent.sandbox && { sandbox: agent.sandbox }),
    ...(agent.approvalPolicy && { approvalPolicy: agent.approvalPolicy }),
    model: agent.model ?? null, effort: agent.effort ?? null,
    // Access (#2761). Ask first and unset start the same way.
    access: agent.access !== undefined && agent.access !== 'ask' ? agent.access : null,
    freeAgentMode: agent.freeAgentMode ?? null,
  };
  const pluginPlan = resolved.pluginPlan;
  // Preserve fingerprints for default-context launches captured before this field existed.
  const fingerprint = canonicalHash({
    parts,
    order,
    orchestrator: agent.orchestrator ?? null,
    ...launch,
    ...(agent.contextWindow && { contextWindow: agent.contextWindow }),
    ...(pluginPlan && { pluginPlan }),
  });
  launch.contextWindow = agent.contextWindow ?? null;
  return { fingerprint, deliveredAt: new Date().toISOString(), ...(agent.orchestrator && { orchestrator: agent.orchestrator }), parts, order, launch };
}

/** Current grant-gated skills, with evidence only for a current successful delivery. */
export function builtinSkillStatus(resolved: ResolvedSetupMetadata, record?: DeliveryRecord) {
  return resolved.skills.filter((skill) => GRANT_GATED_SKILL_IDS.includes(skill.id)).map((skill) => ({
    id: skill.id,
    name: skill.name,
    ...(record?.deliveredSkillIds?.includes(skill.id) && record.parts[skill.id]?.revision === skill.revision
      && { deliveredAt: record.deliveredAt }),
  }));
}

/** Metadata shape deliberately has no instruction/config/skill-file content. Never pass to delivery. */
export interface ResolvedSetupMetadata {
  blocks: Array<{ id: string; name: string; revision: number; builtin: boolean }>;
  skills: Array<{ id: string; name: string; revision: number; builtin: boolean }>;
  mcps: Array<{ id: string; name: string; revision: number; builtin: boolean }>;
  missing: string[];
  grantedSkipped?: Array<{ name: string; folder: string; keptName: string }>;
  /** Opaque canonical plugin projection digest when any plugin is enabled. */
  pluginPlan?: string;
}

/** Recorded index metadata only; payload integrity and provider loading are not verified. */
export async function resolveManagedSetupForDisplay(service: ManagedAgentsService, agent: DurableAgentConfig, grantedIds: readonly string[], options: { receipts?: import('../display-settings').DisplayReceipt[]; inputs?: import('../display-settings').DisplayInput[] } = {}): Promise<ResolvedSetupMetadata> {
  const setup = agent.managed;
  if (!setup || setup.version !== 1 || !Array.isArray(grantedIds) || grantedIds.length > GRANT_GATED_SKILL_IDS.length
    || !grantedIds.every((id) => GRANT_GATED_SKILL_IDS.includes(id))) throw new Error('Managed display evidence is unavailable.');
  if (![setup.blocks, setup.skills, setup.mcps].every((list) => Array.isArray(list) && list.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 2048))) throw new Error('Managed display setup is unreadable.');
  const base = withClubhouseSetup(setup), desiredSkills = base.skills.filter((id) => !GRANT_GATED_SKILL_IDS.includes(id)), granted = [...new Set(grantedIds)];
  if (base.blocks.length + desiredSkills.length + base.mcps.length + granted.length > 100) throw new DisplayReadError('limit', 'Managed display setup exceeds the part limit.');
  const reader = await service.openSetupMetadataForDisplay();
  const out: ResolvedSetupMetadata = { blocks: [], skills: [], mcps: [], missing: [] };
  const folders = new Map<string, string>();
  for (const id of base.blocks) { const head = await reader.head(id); if (!head || head.kind !== 'block') out.missing.push(id); else out.blocks.push(head); }
  for (const id of desiredSkills) { const head = await reader.head(id); if (!head || head.kind !== 'skill') out.missing.push(id); else { out.skills.push(head); folders.set(id, head.skillName!); } }
  for (const id of granted) {
    const head = await reader.head(id);
    if (!head || head.kind !== 'skill') { out.missing.push(id); continue; }
    const folder = head.skillName!, kept = out.skills.find((skill) => folders.get(skill.id)?.toLowerCase() === folder.toLowerCase());
    if (kept) (out.grantedSkipped ??= []).push({ name: head.name, folder, keptName: kept.name });
    else { out.skills.push({ ...head, builtin: true }); folders.set(id, folder); }
  }
  for (const id of base.mcps) { const head = await reader.head(id); if (!head || head.kind !== 'mcp') out.missing.push(id); else out.mcps.push(head); }
  if (!reader.receipt.current()) throw new DisplayReadError('changed', 'Managed display library metadata changed while reading.');
  options.receipts?.push(reader.receipt);
  options.inputs?.push({ field: 'Recorded library heads; revision payloads not verified', source: reader.source, observedAt: reader.observedAt });
  return out;
}
