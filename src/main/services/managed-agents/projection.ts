import type { ManagedHookFinalPlan } from '../../../shared/managed-hook-types';
/**
 * Canonical Managed Plugin projection planner (#6004 Phase 1B-1).
 *
 * One pure planning contract shared by setup/template validation, creation,
 * previews, provider moves, and delivery. Resolves standalone parts + ordered
 * enabled plugin selections + explicit constituent exclusions deterministically
 * for all four providers (claude-code, codex-cli, copilot-cli, antigravity-cli):
 *
 * - Skills and always-on rules are projected on all 4 providers.
 * - Scoped rules (directory, glob, manual, model-decision), hooks, and bundled
 *   MCPs stay strictly INERT in Phase 1B with explicit diagnostics; enabling a
 *   plugin containing them fails closed unless each inert constituent is
 *   explicitly named in `excludedConstituents`.
 * - Duplicate/colliding skill folders (case-insensitive) across standalone
 *   parts and enabled plugins fail closed unless they reference the exact same
 *   pinned `(assetId, revision)`.
 * - Antigravity's 24,000-byte UTF-8 per-file instruction budget is computed
 *   over the complete rendered instructions (standalone blocks + plugin
 *   always-on rules) and refuses overflow (> 24,000 bytes) without truncation.
 */
import type {
  HookAssetPayload,
  ManagedPluginConstituent,
  ManagedPluginPayload,
  McpAssetPayload,
  RuleAssetPayload,
  SkillAssetPayload,
} from '../../../shared/asset-catalog-types';
import {
  skillFolderClashMessage,
  type AntigravityByteBudgetContribution,
  type AntigravityByteBudgetPreview,
  type ExecutionPlanDigest,
  type ManagedMcpContent,
  type ManagedPluginConstituentReceipt,
  type ManagedPluginProjectionReason,
  type ManagedPluginProjectionReasonCode,
  type ManagedPluginProjectionSummary,
  type ManagedPluginProjectionTarget,
  type ManagedPluginSelection,
  type ManagedPluginTargetProvider,
  type ManagedSkillContent,
} from '../../../shared/managed-agents-types';
import { ANTIGRAVITY_PATHS, ANTIGRAVITY_PROVIDER_ID } from '../../../shared/providers/antigravity';
import { BUILTIN_PROVIDER_IDS, providerDescriptor } from '../../../shared/providers/descriptors';
import { canonicalExecutionPlan, canonicalInventory, inventoryBytes, hookExecutionSemantics, finalPlanReviewSnapshot, reviewInventory, reviewText, type ExecutionAdmissionBinding } from './execution-plan';
import { nativeHookEvent, protectedCompositionContract } from '../../orchestrators/managed-hook-contract';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { composeInstructions } from '../asset-catalog/composer';
import {
  antigravityInstructionsTooLargeMessage,
  evaluateAntigravityInstructionsBudget,
} from './antigravity-instructions';

export const PROJECTION_ADAPTER_VERSION = 1;

export const MANAGED_PLUGIN_PROVIDERS: readonly ManagedPluginTargetProvider[] = BUILTIN_PROVIDER_IDS;

const PROVIDER_DESTINATIONS: Record<ManagedPluginTargetProvider, { instructionsFile: string; skillsRoot: string }> = {
  'claude-code': { instructionsFile: 'CLAUDE.md', skillsRoot: '.claude/skills' },
  'codex-cli': { instructionsFile: 'AGENTS.md', skillsRoot: '.agents/skills' },
  'copilot-cli': { instructionsFile: '.github/copilot-instructions.md', skillsRoot: '.github/skills' },
  [ANTIGRAVITY_PROVIDER_ID]: { instructionsFile: ANTIGRAVITY_PATHS.instructions, skillsRoot: ANTIGRAVITY_PATHS.skillsRoot },
};

const RESERVED_SKILL_FOLDERS = new Set(['clubhouse', '.clubhouse']);

export type LoadedPluginChild =
  | { constituent: ManagedPluginConstituent; kind: 'skill'; name: string; payload: SkillAssetPayload }
  | { constituent: ManagedPluginConstituent; kind: 'rule'; name: string; payload: RuleAssetPayload }
  | { constituent: ManagedPluginConstituent; kind: 'mcp'; name: string; payload: McpAssetPayload }
  | { constituent: ManagedPluginConstituent; kind: 'hook'; name: string; payload: HookAssetPayload }
  | { constituent: ManagedPluginConstituent; corrupt: true; message: string };

export interface LoadedPluginBundle {
  id: string;
  name: string;
  revision: number;
  payload: ManagedPluginPayload;
  children: LoadedPluginChild[];
}

export type LoadedPluginEntry =
  | LoadedPluginBundle
  | { missing: true }
  | { corrupt: true; message: string };

export interface StandaloneBlockInput {
  id: string;
  name: string;
  builtin: boolean;
  revision: number;
  content: string;
}

export interface StandaloneSkillInput {
  id: string;
  name: string;
  revision: number;
  builtin: boolean;
  retiredCopy?: true;
  content: ManagedSkillContent;
}

export interface StandaloneMcpInput {
  id: string;
  name: string;
  revision: number;
  builtin: boolean;
  content: ManagedMcpContent;
  droppedEnvValues: string[];
}

export interface ProjectedBlock extends StandaloneBlockInput {
  pluginId?: string;
  constituentKey?: string;
}

export interface ProjectedSkill extends StandaloneSkillInput {
  pluginId?: string;
  constituentKey?: string;
  contributors?: string[];
}

export interface CanonicalProjectionInput {
  standaloneBlocks: readonly StandaloneBlockInput[];
  standaloneSkills: readonly StandaloneSkillInput[];
  standaloneMcps: readonly StandaloneMcpInput[];
  selections: readonly ManagedPluginSelection[];
  loadedPlugins: ReadonlyMap<string, LoadedPluginEntry>;
  target: {
    provider: string;
    runtime?: string;
    platform?: string;
    adapterVersion?: number;
    conventions?: { instructionsFile: string; skillsRoot: string };
  };
  projectId?: string;
  admissionBinding?: ExecutionAdmissionBinding;
  extraSkillFolders?: readonly string[];
  renderInstructions?: (rawText: string) => string;
  estimatedBudget?: boolean;
}

export interface CanonicalProjectionPlan {
  hookReviewPlan: ManagedHookFinalPlan;
  /** Host-only untrusted source text; never serialized into the review DTO. */
  hookReviewSourceTexts: string[];
  summary: ManagedPluginProjectionSummary;
  blocks: ProjectedBlock[];
  skills: ProjectedSkill[];
  /** Strictly standalone MCPs only. Bundled plugin MCPs never enter ordinary delivery. */
  mcps: StandaloneMcpInput[];
  rawInstructions: string;
  renderedInstructions: string;
  antigravityBudget: AntigravityByteBudgetPreview;
  blocked: boolean;
  reasons: ManagedPluginProjectionReason[];
  executionPlanDigest: ExecutionPlanDigest;
}

function isKnownProvider(provider: string): provider is ManagedPluginTargetProvider {
  return Object.prototype.hasOwnProperty.call(PROVIDER_DESTINATIONS, provider);
}

function isValidSkillFolder(skillName: string): boolean {
  if (!skillName || skillName === '.' || skillName === '..') return false;
  if (skillName.startsWith('.') || skillName.includes('/') || skillName.includes('\\')) return false;
  return !RESERVED_SKILL_FOLDERS.has(skillName.toLowerCase());
}

/** Extract source values individually, without generated hash fields or serialized host metadata. */
function sourceTextValues(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(sourceTextValues);
  if (value && typeof value === 'object') return Object.values(value).flatMap(sourceTextValues);
  return [];
}

/**
 * Pure canonical projection planner for managed setups and templates.
 * Deterministic: no filesystem I/O, no wall-clock timestamps, no secret values.
 */
export function planManagedPluginProjection(input: CanonicalProjectionInput): CanonicalProjectionPlan {
  const target: ManagedPluginProjectionTarget = {
    provider: input.target.provider,
    runtime: input.target.runtime ?? 'terminal',
    platform: input.target.platform ?? process.platform,
    adapterVersion: input.target.adapterVersion ?? PROJECTION_ADAPTER_VERSION,
  };

  const reasons: ManagedPluginProjectionReason[] = [];
  const destinations = isKnownProvider(target.provider)
    ? PROVIDER_DESTINATIONS[target.provider]
    : input.target.conventions;

  if (!destinations) {
    reasons.push({
      code: 'unknown_provider',
      message: `Provider "${target.provider}" is not a supported managed plugin target.`,
      affectedItems: [target.provider],
    });
  }
  const instructionsFile = destinations?.instructionsFile ?? 'AGENTS.md';
  const skillsRoot = destinations?.skillsRoot ?? '.agents/skills';

  const blocks: ProjectedBlock[] = input.standaloneBlocks.map((b) => ({ ...b }));
  const skills: ProjectedSkill[] = input.standaloneSkills.map((s) => ({
    ...s,
    contributors: [`standalone:${s.id}`],
  }));
  const mcps: StandaloneMcpInput[] = input.standaloneMcps.map((m) => ({ ...m }));

  // Track exact skill folder ownership (case-insensitive) for collision and exact-revision deduplication.
  const skillByFolder = new Map<string, { index: number; assetId: string; revision: number; label: string; folder: string }>();
  for (let i = 0; i < skills.length; i++) {
    const s = skills[i];
    const folderKey = s.content.skillName.toLowerCase();
    const existing = skillByFolder.get(folderKey);
    if (existing) {
      if (existing.assetId !== s.id || existing.revision !== s.revision) {
        reasons.push({
          code: 'skill_folder_collision',
          message: skillFolderClashMessage(existing.label, s.name, s.content.skillName),
          affectedItems: [existing.assetId, s.id],
        });
      }
      continue;
    }
    skillByFolder.set(folderKey, { index: i, assetId: s.id, revision: s.revision, label: s.name, folder: s.content.skillName });
  }
  for (const extra of input.extraSkillFolders ?? []) {
    const folderKey = extra.toLowerCase();
    const existing = skillByFolder.get(folderKey);
    if (existing) {
      reasons.push({
        code: 'skill_folder_collision',
        message: skillFolderClashMessage(existing.label, extra, extra),
        affectedItems: [existing.assetId, extra],
      });
    } else {
      skillByFolder.set(folderKey, { index: -1, assetId: `planned:${extra}`, revision: 0, label: extra, folder: extra });
    }
  }

  // Exact same-revision rule deduplication (only exact assetId+revision; unrelated text is never deduplicated).
  const includedRuleRevisions = new Set<string>();
  const pluginSummaries: ManagedPluginProjectionSummary['plugins'] = [];
  const constituentReceipts: ManagedPluginConstituentReceipt[] = [];
  const inertConstituents: ManagedPluginProjectionSummary['inertConstituents'] = [];
  const pluginDigestInputs: Array<Record<string, unknown>> = [];

  for (const selection of input.selections) {
    const loaded = input.loadedPlugins.get(selection.id);
    if (!loaded || 'missing' in loaded) {
      const reason: ManagedPluginProjectionReason = {
        code: 'missing_plugin',
        message: `Selected plugin "${selection.id}" no longer exists in the library.`,
        affectedItems: [selection.id],
      };
      if (selection.enabled) reasons.push(reason);
      pluginSummaries.push({
        id: selection.id,
        name: selection.id,
        revision: 0,
        bundleSha256: '',
        enabled: selection.enabled,
        excludedConstituents: [...selection.excludedConstituents],
        blocked: true,
      });
      continue;
    }
    if ('corrupt' in loaded) {
      const reason: ManagedPluginProjectionReason = {
        code: 'corrupt_or_missing_constituent',
        message: `Selected plugin "${selection.id}" failed integrity verification: ${loaded.message}`,
        affectedItems: [selection.id],
      };
      reasons.push(reason);
      pluginSummaries.push({
        id: selection.id,
        name: selection.id,
        revision: 0,
        bundleSha256: '',
        enabled: selection.enabled,
        excludedConstituents: [...selection.excludedConstituents],
        blocked: true,
      });
      continue;
    }

    let pluginBlocked = false;
    const { payload } = loaded;
    const scopeOk = payload.scope.kind === 'app' || payload.scope.projectId === input.projectId;
    if (!scopeOk) {
      pluginBlocked = true;
      reasons.push({
        code: 'scope_violation',
        message: `Plugin "${loaded.name}" belongs to another project. App templates and other projects require an app-scoped copy.`,
        affectedItems: [loaded.id],
      });
    }

    const constituentKeys = new Set(payload.constituents.map((c) => c.key));
    const unknownExclusions = selection.excludedConstituents.filter((key) => !constituentKeys.has(key));
    if (unknownExclusions.length > 0) {
      pluginBlocked = true;
      reasons.push({
        code: 'invalid_exclusion',
        message: `Plugin "${loaded.name}" excludes unknown constituent(s): ${unknownExclusions.join(', ')}.`,
        affectedItems: unknownExclusions.map((k) => `${loaded.id}:${k}`),
      });
    }

    const excludedSet = new Set(selection.excludedConstituents);
    const childByKey = new Map<string, LoadedPluginChild>(loaded.children.map((c) => [c.constituent.key, c]));

    for (const constituent of payload.constituents) {
      const excluded = excludedSet.has(constituent.key);
      const selected = selection.enabled && !excluded;
      const itemRef = `${loaded.id}:${constituent.key}`;
      const child = childByKey.get(constituent.key);

      if (!child || 'corrupt' in child) {
        const msg = child && 'corrupt' in child
          ? child.message
          : `Pinned constituent "${constituent.key}" (${constituent.assetId}@r${constituent.revision}) is missing or corrupt.`;
        const reason: ManagedPluginProjectionReason = {
          code: 'corrupt_or_missing_constituent',
          message: `Plugin "${loaded.name}": ${msg}`,
          affectedItems: [itemRef],
        };
        if (selected) {
          pluginBlocked = true;
          reasons.push(reason);
        }
        constituentReceipts.push({
          pluginId: loaded.id,
          pluginName: loaded.name,
          pluginRevision: loaded.revision,
          constituentKey: constituent.key,
          constituentKind: constituent.kind,
          constituentAssetId: constituent.assetId,
          constituentRevision: constituent.revision,
          sha256: constituent.sha256,
          target,
          compatibility: 'unsupported',
          reasons: [reason],
          projection: {},
          selected,
          excluded,
          approval: 'not_required',
          delivery: 'not_materialized',
          providerLoaded: 'not_confirmed',
        });
        continue;
      }

      if (child.kind === 'skill') {
        const skillName = child.payload.skillName;
        const itemReasons: ManagedPluginProjectionReason[] = [];
        let compatibility: ManagedPluginConstituentReceipt['compatibility'] = destinations ? 'supported' : 'unsupported';

        if (!isValidSkillFolder(skillName)) {
          compatibility = 'unsupported';
          const reason: ManagedPluginProjectionReason = {
            code: 'reserved_skill_name',
            message: `Plugin "${loaded.name}" skill "${constituent.key}" targets reserved or unsafe folder "${skillName}".`,
            affectedItems: [itemRef],
          };
          itemReasons.push(reason);
          if (selected) {
            pluginBlocked = true;
            reasons.push(reason);
          }
        } else if (selected && destinations) {
          const folderKey = skillName.toLowerCase();
          const existing = skillByFolder.get(folderKey);
          if (existing) {
            if (existing.assetId === constituent.assetId && existing.revision === constituent.revision && existing.index >= 0) {
              // Exact same immutable revision selected through multiple references: collapse into one delivered item.
              const prev = skills[existing.index];
              prev.contributors = [...(prev.contributors ?? []), itemRef];
            } else {
              const clashMsg = skillFolderClashMessage(existing.label, `${loaded.name} (${constituent.key})`, skillName);
              const reason: ManagedPluginProjectionReason = {
                code: 'skill_folder_collision',
                message: clashMsg,
                affectedItems: [existing.assetId, itemRef],
              };
              itemReasons.push(reason);
              pluginBlocked = true;
              reasons.push(reason);
            }
          } else {
            const idx = skills.length;
            const label = `${loaded.name}: ${constituent.key}`;
            skills.push({
              id: itemRef,
              name: label,
              revision: constituent.revision,
              builtin: false,
              pluginId: loaded.id,
              constituentKey: constituent.key,
              contributors: [itemRef],
              content: {
                kind: 'skill',
                skillName,
                files: child.payload.files.map((f) => ({ ...f })),
              },
            });
            skillByFolder.set(folderKey, {
              index: idx,
              assetId: constituent.assetId,
              revision: constituent.revision,
              label,
              folder: skillName,
            });
          }
        }

        constituentReceipts.push({
          pluginId: loaded.id,
          pluginName: loaded.name,
          pluginRevision: loaded.revision,
          constituentKey: constituent.key,
          constituentKind: 'skill',
          constituentAssetId: constituent.assetId,
          constituentRevision: constituent.revision,
          sha256: constituent.sha256,
          target,
          compatibility,
          reasons: itemReasons,
          projection: {
            destination: `${skillsRoot}/${skillName}`,
          },
          selected,
          excluded,
          approval: 'not_required',
          delivery: 'not_materialized',
          providerLoaded: 'not_confirmed',
        });
        continue;
      }

      if (child.kind === 'rule') {
        const activation = child.payload.activation;
        const ruleBytes = Buffer.byteLength(child.payload.content, 'utf8');
        if (activation === 'always') {
          const dedupKey = `${constituent.assetId}@${constituent.revision}`;
          if (selected && destinations && !includedRuleRevisions.has(dedupKey)) {
            includedRuleRevisions.add(dedupKey);
            blocks.push({
              id: itemRef,
              name: `${loaded.name}: ${constituent.key}`,
              builtin: false,
              revision: constituent.revision,
              content: child.payload.content,
              pluginId: loaded.id,
              constituentKey: constituent.key,
            });
          }
          constituentReceipts.push({
            pluginId: loaded.id,
            pluginName: loaded.name,
            pluginRevision: loaded.revision,
            constituentKey: constituent.key,
            constituentKind: 'rule',
            constituentAssetId: constituent.assetId,
            constituentRevision: constituent.revision,
            sha256: constituent.sha256,
            target,
            compatibility: destinations ? 'supported' : 'unsupported',
            reasons: [],
            projection: {
              destination: instructionsFile,
              instructionBytes: ruleBytes,
            },
            selected,
            excluded,
            approval: 'not_required',
            delivery: 'not_materialized',
            providerLoaded: 'not_confirmed',
          });
        } else {
          // Scoped/manual/model-decision rules stay strictly INERT in Phase 1B. Never flatten to always-on.
          const reasonCode: ManagedPluginProjectionReasonCode = 'scoped_rule_unsupported';
          const message = `Plugin "${loaded.name}" rule "${constituent.key}" uses ${activation} activation, which stays inert in Phase 1B. Exclude "${constituent.key}" explicitly to enable this plugin's skills and always-on rules.`;
          const reason: ManagedPluginProjectionReason = { code: reasonCode, message, affectedItems: [itemRef] };
          inertConstituents.push({
            pluginId: loaded.id,
            constituentKey: constituent.key,
            kind: 'rule',
            excluded,
            reason: reasonCode,
            message,
          });
          if (selected) {
            pluginBlocked = true;
            reasons.push(reason);
          }
          constituentReceipts.push({
            pluginId: loaded.id,
            pluginName: loaded.name,
            pluginRevision: loaded.revision,
            constituentKey: constituent.key,
            constituentKind: 'rule',
            constituentAssetId: constituent.assetId,
            constituentRevision: constituent.revision,
            sha256: constituent.sha256,
            target,
            compatibility: 'unsupported',
            reasons: [reason],
            projection: {
              instructionBytes: ruleBytes,
            },
            selected,
            excluded,
            approval: 'not_required',
            delivery: 'not_materialized',
            providerLoaded: 'not_confirmed',
          });
        }
        continue;
      }

      if (child.kind === 'hook') {
        // No production execution tuple is admitted by a status-hook adapter.
        const reasonCode: ManagedPluginProjectionReasonCode = 'hook_execution_disabled';
        const message = `Plugin "${loaded.name}" hook "${constituent.key}" (${child.payload.sourceEvent}) requires host Needs you review and verified provider/confinement evidence. Execution is unsupported for this tuple. Exclude "${constituent.key}" explicitly to enable this plugin's skills and always-on rules.`;
        const reason: ManagedPluginProjectionReason = { code: reasonCode, message, affectedItems: [itemRef] };
        inertConstituents.push({
          pluginId: loaded.id,
          constituentKey: constituent.key,
          kind: 'hook',
          excluded,
          reason: reasonCode,
          message,
        });
        if (selected) {
          pluginBlocked = true;
          reasons.push(reason);
        }
        constituentReceipts.push({
          pluginId: loaded.id,
          pluginName: loaded.name,
          pluginRevision: loaded.revision,
          constituentKey: constituent.key,
          constituentKind: 'hook',
          constituentAssetId: constituent.assetId,
          constituentRevision: constituent.revision,
          sha256: constituent.sha256,
          target,
          compatibility: 'unsupported',
          reasons: [reason],
          projection: {},
          selected,
          excluded,
          approval: 'needs_review',
          delivery: 'not_materialized',
          providerLoaded: 'not_confirmed',
        });
        continue;
      }

      // Bundled MCP governance never supplies an ordinary MCP delivery entry.
      const reasonCode: ManagedPluginProjectionReasonCode = 'bundled_mcp_disabled';
      const message = `Plugin "${loaded.name}" bundled MCP "${constituent.key}" (${child.payload.serverKey}) is blocked — installation route disabled. Host-only review cannot activate it. Exclude "${constituent.key}" explicitly to enable this plugin's skills and always-on rules.`;
      const reason: ManagedPluginProjectionReason = { code: reasonCode, message, affectedItems: [itemRef] };
      inertConstituents.push({
        pluginId: loaded.id,
        constituentKey: constituent.key,
        kind: 'mcp',
        excluded,
        reason: reasonCode,
        message,
      });
      if (selected) {
        pluginBlocked = true;
        reasons.push(reason);
      }
      constituentReceipts.push({
        pluginId: loaded.id,
        pluginName: loaded.name,
        pluginRevision: loaded.revision,
        constituentKey: constituent.key,
        constituentKind: 'mcp',
        constituentAssetId: constituent.assetId,
        constituentRevision: constituent.revision,
        sha256: constituent.sha256,
        target,
        compatibility: 'unsupported',
        reasons: [reason],
        projection: {},
        selected,
        excluded,
        approval: 'needs_review',
        delivery: 'not_materialized',
        providerLoaded: 'not_confirmed',
      });
    }

    pluginSummaries.push({
      id: loaded.id,
      name: loaded.name,
      revision: loaded.revision,
      bundleSha256: payload.bundleSha256,
      enabled: selection.enabled,
      excludedConstituents: [...selection.excludedConstituents],
      blocked: pluginBlocked,
    });
    pluginDigestInputs.push({
      id: loaded.id,
      scope: payload.scope,
      // Cosmetic library labels/provenance and revision counters confer no execution authority.
      // Copies have distinct stable IDs and cannot inherit an admission.
      inventory: canonicalInventory(payload.inventoryFiles).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
      constituents: payload.constituents.map(c => {
        const child = childByKey.get(c.key);
        return { key: c.key, kind: c.kind, assetId: c.assetId, sha256: c.sha256,
          semantics: child && !('corrupt' in child) ? child.kind === 'hook' ? hookExecutionSemantics(child.payload) : child.payload : null };
      }),
    });
  }

  const composed = composeInstructions(blocks.map((b) => ({ content: b.content })));
  if (composed.ok === false) throw new Error(composed.code);
  const rawInstructions = composed.text;
  const renderedInstructions = input.renderInstructions ? input.renderInstructions(rawInstructions) : rawInstructions;

  const contributions: AntigravityByteBudgetContribution[] = blocks.map((b) => {
    const renderedSegment = input.renderInstructions ? input.renderInstructions(b.content) : b.content;
    return {
      source: b.pluginId ? 'plugin_rule' : 'block',
      id: b.id,
      name: b.name,
      ...(b.pluginId && { pluginId: b.pluginId }),
      ...(b.constituentKey && { constituentKey: b.constituentKey }),
      bytes: Buffer.byteLength(renderedSegment, 'utf8'),
    };
  });
  const antigravityBudget = evaluateAntigravityInstructionsBudget(renderedInstructions, contributions, {
    estimated: input.estimatedBudget === true,
  });

  if (providerDescriptor(target.provider)?.hasManagedInstructionsByteBudget && !antigravityBudget.fits) {
    reasons.push({
      code: 'antigravity_instructions_too_large',
      message: antigravityInstructionsTooLargeMessage(antigravityBudget.bytes, 'save'),
      affectedItems: blocks.map((b) => b.id),
    });
  }

  const blocked = reasons.length > 0;
  const digest = canonicalExecutionPlan({
    target,
    selections: input.selections,
    plugins: pluginDigestInputs,
    standalone: { blocks: input.standaloneBlocks, skills: input.standaloneSkills, mcps: input.standaloneMcps },
    projection: {
      instructionsFile, skillsRoot, renderedInstructions, blocks, skills, mcps,
      handlerOrder: constituentReceipts.filter(c => c.constituentKind === 'hook').map(c => `${c.pluginId}:${c.constituentKey}`),
      inertConstituents, blocked,
    },
    composition: protectedCompositionContract(target.provider),
    nativeIsolation: { version: 1, strategy: 'isolate-or-refuse', reload: 'recheck-every-launch-resume-dispatch',
      effectiveRuntime: target.runtime, witness: input.admissionBinding?.nativeIsolation ?? null },
    admissionBinding: input.admissionBinding ?? null,
  });

  const summary: ManagedPluginProjectionSummary = {
    target,
    executionPlanDigest: digest,
    blocked,
    reasons,
    plugins: pluginSummaries,
    constituents: constituentReceipts,
    inertConstituents,
    antigravityBudget,
    instructionOrder: blocks.map((block) => block.id),
    hooks: constituentReceipts.filter(c => c.constituentKind === 'hook').map(c => ({
      pluginId: c.pluginId, constituentKey: c.constituentKey, executionPlanDigest: digest,
      state: 'unapproved', registration: 'not_registered', lastInvocation: 'never', capability: 'unsupported',
      reason: 'provider_confinement_evidence_unavailable', reviewId: null as string | null, expiresAt: null as number | null,
    })),
  };

  const reviewPlugins: ManagedHookFinalPlan['plugins'] = [];
  const provenance: ManagedHookFinalPlan['provenance'] = [];
  const reviewMcps: ManagedHookFinalPlan['projection']['mcps'] = mcps.map(mcp => ({ id: mcp.id, revision: mcp.revision,
    origin: 'standalone', serverKey: mcp.content.serverKey, transport: mcp.content.transport ?? 'stdio',
    definitionSha256: canonicalHash(mcp.content), envNames: [...new Set([...Object.keys(mcp.content.env ?? {}), ...(mcp.content.envVars ?? [])])].sort(),
    selected: true, excluded: false, route: 'ordinary' }));
  const handlerOrder: ManagedHookFinalPlan['projection']['handlerOrder'] = [];
  for (const selection of input.selections) {
    const loaded = input.loadedPlugins.get(selection.id);
    if (!loaded || 'missing' in loaded || 'corrupt' in loaded) {
      reviewPlugins.push({ id: selection.id, revision: null, scope: null, integrity: loaded && 'corrupt' in loaded ? 'corrupt' : 'missing', constituents: [], inventory: [] });
      continue;
    }
    reviewPlugins.push({ id: loaded.id, revision: loaded.revision, scope: loaded.payload.scope.kind,
      integrity: loaded.children.some(child => 'corrupt' in child) ? 'corrupt' : 'verified',
      constituents: loaded.payload.constituents.map(child => ({ ...child })), inventory: reviewInventory(loaded.payload.inventoryFiles) });
    const source = loaded.payload.provenance;
    provenance.push({ pluginId: loaded.id, format: source.format, importerVersion: source.importerVersion,
      manifestSha256: source.manifestSha256, sourceSnapshotSha256: source.sourceSnapshotSha256,
      repositoryUrl: source.repositoryUrl ?? null, commit: source.commit ?? null });
    for (const constituent of loaded.payload.constituents) {
      const child = loaded.children.find(item => item.constituent.key === constituent.key);
      if (!child || 'corrupt' in child) continue;
      const excluded = selection.excludedConstituents.includes(constituent.key), selected = selection.enabled && !excluded;
      if (child.kind === 'mcp') reviewMcps.push({ id: `${loaded.id}:${constituent.key}`, revision: constituent.revision, origin: 'bundled',
        serverKey: child.payload.serverKey, transport: child.payload.transport, definitionSha256: canonicalHash(child.payload),
        envNames: [...new Set([...Object.keys(child.payload.env ?? {}), ...(child.payload.envVars ?? [])])].sort(),
        selected, excluded, route: 'installation_route_disabled' });
      if (child.kind === 'hook') handlerOrder.push({ pluginId: loaded.id, constituentKey: constituent.key, event: child.payload.event,
        nativeMapping: nativeHookEvent(target.provider, child.payload.event), sourceContract: child.payload.sourceContract,
        commandSha256: canonicalHash(child.payload.command ?? null), argsSha256: canonicalHash(child.payload.args ?? []),
        contractSha256: canonicalHash(hookExecutionSemantics(child.payload)), matcher: child.payload.matcher ?? { language: 'all' },
        timeoutSeconds: child.payload.timeoutSeconds ?? 30, asynchronous: child.payload.async === true,
        cwd: child.payload.cwdPolicy ?? 'bundle-root', envNames: child.payload.envVars ?? [], selected, excluded });
    }
  }
  const hookReviewPlan = finalPlanReviewSnapshot({ target, provenance,
    selections: input.selections.map(selection => ({ id: selection.id, enabled: selection.enabled, excludedConstituents: [...selection.excludedConstituents] })),
    plugins: reviewPlugins,
    projection: { instructions: { destination: instructionsFile, ...reviewText(renderedInstructions),
      order: blocks.map(block => ({ id: block.id, revision: block.revision, ...reviewText(block.content) })) },
      skills: skills.map(skill => ({ id: skill.id, revision: skill.revision, destination: `${skillsRoot}/${skill.content.skillName}`, files: reviewInventory(skill.content.files) })),
      mcps: reviewMcps, handlerOrder, blocked, reasonCodes: reasons.map(reason => reason.code) },
    protectedComposition: protectedCompositionContract(target.provider),
    nativeIsolation: { version: 1, strategy: 'isolate-or-refuse', reload: 'recheck-every-launch-resume-dispatch',
      effectiveRuntime: target.runtime, hostWitness: 'required-host-only' },
  }, digest);

  const hookReviewSourceTexts = [renderedInstructions, ...input.standaloneBlocks.flatMap(sourceTextValues),
    ...input.standaloneMcps.flatMap(mcp => sourceTextValues(mcp.content)),
    ...input.standaloneSkills.flatMap(skill => [skill.name, skill.content.skillName,
      ...skill.content.files.flatMap(file => [file.path, inventoryBytes(file).toString('utf8')])])];
  for (const selection of input.selections) {
    const loaded = input.loadedPlugins.get(selection.id);
    if (!loaded || 'missing' in loaded || 'corrupt' in loaded) continue;
    const source = loaded.payload.provenance;
    hookReviewSourceTexts.push(loaded.name, loaded.payload.description, ...sourceTextValues(loaded.payload.sourceIntent),
      ...sourceTextValues(loaded.payload.upstreamVersion), ...sourceTextValues([source.sourceKey, source.repositoryUrl, source.commit]),
      ...loaded.payload.inventoryFiles.flatMap(file => [file.path, inventoryBytes(file).toString('utf8')]));
    for (const child of loaded.children) {
      if ('corrupt' in child) continue;
      hookReviewSourceTexts.push(child.name);
      if (child.kind === 'hook' || child.kind === 'skill') {
        const { files, ...metadata } = child.payload;
        hookReviewSourceTexts.push(...sourceTextValues(metadata), ...files.flatMap(file => [file.path, inventoryBytes(file).toString('utf8')]));
      } else hookReviewSourceTexts.push(...sourceTextValues(child.payload));
    }
  }

  return {
    hookReviewPlan,
    hookReviewSourceTexts,
    summary,
    blocks,
    skills,
    mcps,
    rawInstructions,
    renderedInstructions,
    antigravityBudget,
    blocked,
    reasons,
    executionPlanDigest: digest,
  };
}

/** Plan across all supported built-in providers for a template with no fixed CLI. */
export function planManagedPluginProjectionMatrix(
  input: Omit<CanonicalProjectionInput, 'target'>,
): Record<ManagedPluginTargetProvider, CanonicalProjectionPlan> {
  return Object.fromEntries(
    MANAGED_PLUGIN_PROVIDERS.map((provider) => [
      provider,
      planManagedPluginProjection({ ...input, target: { provider } }),
    ]),
  ) as Record<ManagedPluginTargetProvider, CanonicalProjectionPlan>;
}

/** Update a projection summary after delivery materialized skills and always-on rules. */
export function materializeProjectionSummary(
  summary: ManagedPluginProjectionSummary,
  deliveredSkillFolders: ReadonlySet<string>,
): ManagedPluginProjectionSummary {
  return {
    ...summary,
    constituents: summary.constituents.map((c) => {
      if (!c.selected || c.compatibility !== 'supported') return { ...c, delivery: 'not_materialized', providerLoaded: 'not_confirmed' };
      if (c.constituentKind === 'rule') return { ...c, delivery: 'materialized', providerLoaded: 'not_confirmed' };
      if (c.constituentKind === 'skill') {
        const dest = c.projection.destination ?? '';
        const folder = dest.split('/').pop() ?? '';
        return {
          ...c,
          delivery: deliveredSkillFolders.has(folder) ? 'materialized' : 'not_materialized',
          providerLoaded: 'not_confirmed',
        };
      }
      return { ...c, delivery: 'not_materialized', providerLoaded: 'not_confirmed' };
    }),
  };
}

/** Format a clear, actionable refusal message without leaking script bodies, secrets, or local paths. */
export function blockingErrorMessage(plan: Pick<CanonicalProjectionPlan, 'reasons'>): string {
  if (plan.reasons.length === 0) return 'Managed plugin projection is blocked.';
  return plan.reasons.map((r) => r.message).join(' ');
}
