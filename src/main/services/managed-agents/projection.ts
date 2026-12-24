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
  CatalogEntry,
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
  type ManagedAgentSetup,
  type ManagedMcpContent,
  type ManagedPartContent,
  type ManagedPartKind,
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
import { canonicalExecutionPlan, canonicalInventory, hookExecutionSemantics } from './execution-plan';
import { protectedCompositionContract } from '../../orchestrators/managed-hook-contract';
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

interface PartHead {
  entry: CatalogEntry;
  content: ManagedPartContent;
  droppedEnvValues: string[];
  fromRetiredBuiltin?: true;
}

/** A setup's own parts as the projection takes them, with the ids `headOf` has no part of that kind for. */
export async function loadStandaloneParts(
  setup: Pick<ManagedAgentSetup, 'blocks' | 'skills' | 'mcps'>,
  headOf: (id: string, kind: ManagedPartKind) => Promise<PartHead | null>,
): Promise<{ blocks: StandaloneBlockInput[]; skills: StandaloneSkillInput[]; mcps: StandaloneMcpInput[]; missing: string[] }> {
  const blocks: StandaloneBlockInput[] = [];
  const skills: StandaloneSkillInput[] = [];
  const mcps: StandaloneMcpInput[] = [];
  const missing: string[] = [];
  for (const [kind, ids] of [['block', setup.blocks], ['skill', setup.skills], ['mcp', setup.mcps]] as const) {
    for (const id of ids) {
      const head = await headOf(id, kind);
      if (!head || head.content.kind !== kind) { missing.push(id); continue; }
      const { entry, content } = head;
      const part = { id, name: entry.name, revision: entry.headRevision, builtin: entry.source.kind === 'builtin' };
      if (content.kind === 'block') blocks.push({ ...part, content: content.content });
      else if (content.kind === 'skill') skills.push({ ...part, ...(head.fromRetiredBuiltin && { retiredCopy: true as const }), content });
      else mcps.push({ ...part, content, droppedEnvValues: head.droppedEnvValues });
    }
  }
  return { blocks, skills, mcps, missing };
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
  extraSkillFolders?: readonly string[];
  renderInstructions?: (rawText: string) => string;
  estimatedBudget?: boolean;
}

export interface CanonicalProjectionPlan {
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
    if (!loaded || 'missing' in loaded || 'corrupt' in loaded) {
      const corrupt = !!loaded && 'corrupt' in loaded;
      if (corrupt || selection.enabled) reasons.push({
        code: corrupt ? 'corrupt_or_missing_constituent' : 'missing_plugin',
        message: corrupt ? `Selected plugin "${selection.id}" failed integrity verification: ${loaded.message}` : `Selected plugin "${selection.id}" no longer exists in the library.`,
        affectedItems: [selection.id],
      });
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

      /** What became of this constituent. Nothing is delivered or loaded yet. */
      const receipt = ({ compatibility = 'unsupported', reasons: itemReasons, projection = {} }:
        Pick<ManagedPluginConstituentReceipt, 'reasons'> & Partial<Pick<ManagedPluginConstituentReceipt, 'compatibility' | 'projection'>>) => {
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
          compatibility,
          reasons: itemReasons,
          projection,
          selected,
          excluded,
          approval: 'not_required',
          delivery: 'not_materialized',
          providerLoaded: 'not_confirmed',
        });
      };
      /** A reason this constituent can't be used. It holds the plugin back unless it is excluded. */
      const refuse = (code: ManagedPluginProjectionReasonCode, message: string, affectedItems = [itemRef]): ManagedPluginProjectionReason => {
        const reason = { code, message, affectedItems };
        if (selected) {
          pluginBlocked = true;
          reasons.push(reason);
        }
        return reason;
      };
      /** A constituent this build keeps, shows and never runs. */
      const inert = (kind: 'rule' | 'hook' | 'mcp', code: ManagedPluginProjectionReasonCode, what: string, over: Omit<Parameters<typeof receipt>[0], 'reasons'> = {}) => {
        const message = `Plugin "${loaded.name}" ${what} Exclude "${constituent.key}" explicitly to enable this plugin's skills and always-on rules.`;
        inertConstituents.push({ pluginId: loaded.id, constituentKey: constituent.key, kind, excluded, reason: code, message });
        receipt({ reasons: [refuse(code, message)], ...over });
      };

      if (!child || 'corrupt' in child) {
        const what = child && 'corrupt' in child ? child.message : `Pinned constituent "${constituent.key}" (${constituent.assetId}@r${constituent.revision}) is missing or corrupt.`;
        receipt({ reasons: [refuse('corrupt_or_missing_constituent', `Plugin "${loaded.name}": ${what}`)] });
        continue;
      }

      if (child.kind === 'skill') {
        const skillName = child.payload.skillName;
        const itemReasons: ManagedPluginProjectionReason[] = [];
        let compatibility: ManagedPluginConstituentReceipt['compatibility'] = destinations ? 'supported' : 'unsupported';

        if (!isValidSkillFolder(skillName)) {
          compatibility = 'unsupported';
          itemReasons.push(refuse('reserved_skill_name', `Plugin "${loaded.name}" skill "${constituent.key}" targets reserved or unsafe folder "${skillName}".`));
        } else if (selected && destinations) {
          const folderKey = skillName.toLowerCase();
          const existing = skillByFolder.get(folderKey);
          if (existing) {
            if (existing.assetId === constituent.assetId && existing.revision === constituent.revision && existing.index >= 0) {
              // Exact same immutable revision selected through multiple references: collapse into one delivered item.
              const prev = skills[existing.index];
              prev.contributors = [...(prev.contributors ?? []), itemRef];
            } else {
              itemReasons.push(refuse('skill_folder_collision',
                skillFolderClashMessage(existing.label, `${loaded.name} (${constituent.key})`, skillName), [existing.assetId, itemRef]));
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

        receipt({ compatibility, reasons: itemReasons, projection: { destination: `${skillsRoot}/${skillName}` } });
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
          receipt({ compatibility: destinations ? 'supported' : 'unsupported', reasons: [], projection: { destination: instructionsFile, instructionBytes: ruleBytes } });
        } else {
          // Scoped/manual/model-decision rules stay strictly INERT in Phase 1B. Never flatten to always-on.
          inert('rule', 'scoped_rule_unsupported', `rule "${constituent.key}" uses ${activation} activation, which stays inert in Phase 1B.`, { projection: { instructionBytes: ruleBytes } });
        }
        continue;
      }

      if (child.kind === 'hook') {
        inert('hook', 'hook_execution_disabled', `hook "${constituent.key}" (${child.payload.sourceEvent}) is not activated. Clubhouse never runs a plugin's hooks.`);
        continue;
      }

      // Never an ordinary MCP delivery entry.
      inert('mcp', 'bundled_mcp_disabled', `bundled MCP "${constituent.key}" (${child.payload.serverKey}) is blocked — installation route disabled.`);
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
      effectiveRuntime: target.runtime, witness: null },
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

  return {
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
