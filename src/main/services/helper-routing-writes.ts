/** Changing the presets and Smart routing settings, one write at a time. */
import { randomUUID } from 'crypto';
import { isEffortValue } from '../../shared/agent-helpers';
import { AUTO_RESERVE_PROVIDERS, isAutoBudgetPolicy } from '../../shared/helper-auto-budget';
import { DEFAULT_HELPER_AUTO_RULE_PRIORITY, isHelperAutoRuleChange } from '../../shared/helper-auto-rules';
import {
  AUTO_LEVELS, type AutoLevel, BUILTIN_PRESETS, type HelperRoutingSettings, type HelperRoutingUpdate, isAutoLevel, isHelperDifficulty, isPresetModel,
  isPresetProvider, PRESET_PROVIDERS, type PresetCell, type PresetProvider, type SavedPresets,
} from '../../shared/helper-routing';
import { helperPresetsChanged } from '../telemetry/feature-events';
import { serialQueue } from '../util/serial-queue';
import { updateProjectAgentDefaults } from './agent-settings-service';
import { checkCell, errorType, leavesModelToCli, sameCell } from './helper-routing-cells';
import { setRoutingPolicyListener } from './helper-routing-changes';
import { emitChanged, readHelperRouting, savedPartOf } from './helper-routing-settings';
import { appLog } from './log-service';
import * as orchestrationSettings from './orchestration-settings';
import { appendSettingsAudit, type SettingsAuditSurface, type SettingsAuditValue } from './settings-audit';

export type HelperRoutingErrorCode = 'invalid_helper_routing' | 'helper_routing_stale' | 'model_unavailable' | 'effort_unavailable';

export class HelperRoutingError extends Error {
  constructor(
    readonly code: HelperRoutingErrorCode,
    message: string,
    /** Fresh values, for a stale write. */
    readonly settings?: HelperRoutingSettings,
  ) {
    super(message);
  }
}

function cellText(cell: PresetCell | undefined): string | null {
  return cell ? `${cell.model}/${cell.effort ?? 'none'}` : null;
}

/** Writes run one at a time, so two can't both pass the revision check. */
let writes = serialQueue();
/** A project write made here, which moves the revision itself. */
let ownProjectWrites = 0;

interface PresetWriteOrigin {
  surface: SettingsAuditSurface;
  /** For a write at project scope: only `auto`. */
  projectPath?: string;
}

function checkShape(update: HelperRoutingUpdate): void {
  const invalid = (message: string) => new HelperRoutingError('invalid_helper_routing', message);
  if (typeof update?.revision !== 'string' || savedPartOf(update.revision) === null) throw invalid('Send the revision this change was made from.');
  if (!update.cells?.length && !update.reset && update.auto === undefined && update.copilotAuto === undefined && update.autoBudgetPolicy === undefined && update.autoRule === undefined) throw invalid('Send cells to change, a reset, auto, copilotAuto, autoBudgetPolicy, or autoRule.');
  if (update.copilotAuto !== undefined && typeof update.copilotAuto !== 'boolean') throw invalid('copilotAuto must be true or false.');
  if (update.autoBudgetPolicy !== undefined && !isAutoBudgetPolicy(update.autoBudgetPolicy)) throw invalid('autoBudgetPolicy needs version 1, enabled, and whole retained percentages from 0 to 100 for Claude Code and Codex.');
  if (update.autoRule !== undefined && !isHelperAutoRuleChange(update.autoRule)) throw invalid('autoRule needs an operation and valid provider, UTC window and IANA display zone, with any priority a whole number from -100 to 100; no model override is supported.');
  for (const cell of update.cells ?? []) {
    if (!isPresetProvider(cell?.provider)) throw invalid(`${String(cell?.provider)} has no presets.`);
    if (!isAutoLevel(cell.difficulty)) throw invalid(`difficulty must be one of ${AUTO_LEVELS.join(', ')}.`);
    if (!isPresetModel(cell.model)) throw invalid('That isn\'t a model id.');
    if (leavesModelToCli(cell.provider, cell.model)) throw invalid('A preset has to name a model, not leave it to the CLI.');
    if (cell.effort !== null && !isEffortValue(cell.effort)) throw invalid('effort must be a level or null.');
  }
  const { reset } = update;
  if (reset) {
    if (reset.provider !== undefined && !isPresetProvider(reset.provider)) throw invalid(`${String(reset.provider)} has no presets.`);
    if (reset.difficulty !== undefined && !isAutoLevel(reset.difficulty)) throw invalid(`difficulty must be one of ${AUTO_LEVELS.join(', ')}.`);
    if (reset.difficulty !== undefined && reset.provider === undefined) throw invalid('Resetting one difficulty needs its provider.');
  }
}

function afterReset(saved: SavedPresets, reset: HelperRoutingUpdate['reset']): SavedPresets {
  if (!reset) return saved;
  if (!reset.provider) return {};
  const provider = reset.provider as PresetProvider;
  if (!reset.difficulty) {
    const { [provider]: _dropped, ...rest } = saved;
    return rest;
  }
  const { [reset.difficulty as AutoLevel]: _cell, ...cells } = saved[provider] ?? {};
  const { [provider]: _old, ...rest } = saved;
  return Object.keys(cells).length > 0 ? { ...rest, [provider]: cells } : rest;
}

async function auditPresetChanges(before: SavedPresets, after: SavedPresets, surface: SettingsAuditSurface): Promise<void> {
  for (const provider of PRESET_PROVIDERS) {
    for (const level of AUTO_LEVELS) {
      const was = before[provider]?.[level];
      const now = after[provider]?.[level];
      if (cellText(was) === cellText(now)) continue;
      await appendSettingsAudit({ surface, scope: 'app', key: `helper_presets.${provider}.${level}`, before: cellText(was), after: cellText(now), outcome: 'ok' });
    }
  }
}

/**
 * Change or reset presets, app-wide. A value is checked against the CLI's list
 * first: a live list refuses, and a fallback list accepts it, shown as unverified.
 * A write made from an older revision changes nothing and returns fresh values,
 * so a person sees them and decides. Nothing retries it. Throws HelperRoutingError.
 */
export function updateHelperPresets(update: HelperRoutingUpdate, origin: PresetWriteOrigin): Promise<HelperRoutingSettings> {
  const release: () => void = !origin.projectPath && isAutoBudgetPolicy(update?.autoBudgetPolicy)
    && savedPartOf(update.revision) === orchestrationSettings.getPresetsRevision()
    ? orchestrationSettings.stageAutoBudgetRestriction(update.autoBudgetPolicy) : () => undefined;
  return writes(() => writePresets(update, origin).finally(release));
}

async function writePresets(update: HelperRoutingUpdate, { surface, projectPath }: PresetWriteOrigin): Promise<HelperRoutingSettings> {
  const action = (update?.auto !== undefined || update?.copilotAuto !== undefined || update?.autoBudgetPolicy !== undefined) && !update.cells?.length && !update.reset ? 'toggle'
    : update?.reset && !update.cells?.length
    ? update.reset.difficulty ? 'reset_cell' : update.reset.provider ? 'reset_provider' : 'reset_all'
    : 'set';
  const refuse = async (err: HelperRoutingError): Promise<never> => {
    await appendSettingsAudit({ surface, scope: 'app', key: 'helper_presets', outcome: 'refused', code: err.code });
    helperPresetsChanged(action, surface, false);
    throw err;
  };

  try {
    checkShape(update);
    const invalid = (message: string) => new HelperRoutingError('invalid_helper_routing', message);
    if (projectPath) {
      if (update.cells?.length || update.reset || update.copilotAuto !== undefined || update.autoBudgetPolicy !== undefined || update.autoRule !== undefined) throw invalid('A project can only turn Auto off.');
      if (update.auto !== 'off' && update.auto !== null) throw invalid('A project can only set auto to off or null.');
    } else if (update.auto !== undefined && typeof update.auto !== 'boolean') {
      throw invalid('App-wide, auto is true or false.');
    }
  } catch (err) {
    // telemetry-exempt: validated input refusals are returned through refuse; unexpected errors propagate.
    if (err instanceof HelperRoutingError) return refuse(err);
    throw err;
  }
  const audit = (key: string, before: SettingsAuditValue, after: SettingsAuditValue, scope: 'app' | 'project' = 'app') =>
    appendSettingsAudit({ surface, scope, key, before, after, outcome: 'ok' });
  const stale = async () => refuse(new HelperRoutingError(
    'helper_routing_stale',
    'These presets changed since this page loaded. Check the new values and make your change again.',
    // Fresh values for what the page was showing: at a project's scope, that project's.
    await readHelperRouting(projectPath ? { projectPath } : {}),
  ));
  if (savedPartOf(update.revision) !== orchestrationSettings.getPresetsRevision()) return stale();

  for (const { provider, model, effort } of update.cells ?? []) {
    const check = await checkCell(provider, { model, effort });
    if (check.state === 'stale') {
      return refuse(new HelperRoutingError(check.staleReason as HelperRoutingErrorCode, check.message ?? 'That choice isn\'t offered.'));
    }
  }

  if (update.autoRule !== undefined) {
    const change = update.autoRule;
    const before = orchestrationSettings.getHelperAutoRules();
    const existing = 'id' in change ? before.find((r) => r.id === change.id) : undefined;
    if (change.operation !== 'create' && !existing) return refuse(new HelperRoutingError('invalid_helper_routing', 'That provider rule no longer exists. Refresh before editing.'));
    const next = before.filter((r) => r.id !== existing?.id);
    if (change.operation !== 'delete') next.push({ id: existing?.id ?? randomUUID(), createdAtMs: existing?.createdAtMs ?? Date.now(),
      provider: change.provider, startMs: change.startMs, endMs: change.endMs, zone: change.zone,
      // The default is left out, so an older reader sees the rule it always did.
      ...(change.priority !== undefined && change.priority !== DEFAULT_HELPER_AUTO_RULE_PRIORITY && { priority: change.priority }) });
    await orchestrationSettings.saveHelperAutoRules(next);
    await audit('helper_auto.rules', JSON.stringify(before), JSON.stringify(next));
  }
  if (update.auto !== undefined) {
    if (projectPath) {
      let before: 'off' | null = null;
      // This write moves the revision itself, so what it returns is current.
      ownProjectWrites++;
      try {
        // Only helperAuto changes, on the defaults as they are then (#3262).
        await updateProjectAgentDefaults(projectPath, (defaults) => {
          before = defaults.helperAuto ?? null;
          const { helperAuto: _old, ...rest } = defaults;
          return { ...rest, ...(update.auto === 'off' && { helperAuto: 'off' as const }) };
        });
      } finally {
        ownProjectWrites--;
      }
      await orchestrationSettings.bumpPresetsRevision();
      await audit('helper_auto', before, update.auto === 'off' ? 'off' : null, 'project');
    } else {
      const before = orchestrationSettings.getAutoHelpers();
      await orchestrationSettings.saveAutoHelpers(update.auto === true);
      await audit('helper_auto', before, update.auto === true);
    }
  }
  if (update.copilotAuto !== undefined) {
    const before = orchestrationSettings.getCopilotAuto();
    await orchestrationSettings.saveCopilotAuto(update.copilotAuto);
    await audit('helper_auto.copilot-cli', before, update.copilotAuto);
  }
  if (update.autoBudgetPolicy !== undefined) {
    const saved = orchestrationSettings.getAutoBudgetSetting();
    const before = saved && saved !== 'invalid' ? saved : null;
    await orchestrationSettings.saveAutoBudgetPolicy(update.autoBudgetPolicy);
    await audit('helper_auto.budget.enabled', before ? before.enabled : null, update.autoBudgetPolicy.enabled);
    for (const provider of AUTO_RESERVE_PROVIDERS) {
      await audit(`helper_auto.budget.${provider}`, before ? before.reserves[provider] : null, update.autoBudgetPolicy.reserves[provider]);
    }
  }
  if (projectPath || (!update.cells?.length && !update.reset)) {
    helperPresetsChanged(action, surface, true);
    appLog('core:orchestration', 'info', 'Helper Auto setting changed', { meta: { action, surface, scope: projectPath ? 'project' : 'app' } });
    emitChanged();
    return readHelperRouting(projectPath ? { projectPath } : {});
  }

  const before = orchestrationSettings.getPresets();
  const next = afterReset(before, update.reset);
  const result: SavedPresets = Object.fromEntries(Object.entries(next).map(([p, cells]) => [p, { ...cells }]));
  for (const { provider, difficulty, model, effort } of update.cells ?? []) {
    const p = provider as PresetProvider;
    const d = difficulty as AutoLevel;
    // Only what differs from a built-in is kept, so a built-in that moves on is followed.
    // Minimum and maximum have none, so a choice there is kept as made.
    if (isHelperDifficulty(d) && sameCell({ model, effort }, BUILTIN_PRESETS[p][d])) {
      if (result[p]) delete result[p]![d];
      if (result[p] && Object.keys(result[p]!).length === 0) delete result[p];
    } else {
      (result[p] ??= {})[d] = { model, effort };
    }
  }
  await orchestrationSettings.savePresets(result);
  await auditPresetChanges(before, result, surface);
  helperPresetsChanged(action, surface, true);
  appLog('core:orchestration', 'info', 'Helper presets changed', { meta: { action, surface } });
  emitChanged();
  return readHelperRouting();
}

/**
 * A change elsewhere decided something about Auto: move the revision, in turn with
 * writes, so a page holding the old one is refused with fresh values.
 */
setRoutingPolicyListener(() => {
  if (ownProjectWrites > 0) return;
  void writes(async () => {
    await orchestrationSettings.bumpPresetsRevision();
    emitChanged();
  }).catch((err: unknown) => {
    // telemetry-exempt: logged; the next read still shows what is true now.
    appLog('core:orchestration', 'warn', 'Could not move the helper routing revision', { meta: { error: errorType(err) } });
  });
});

/** For testing: wait for writes and revision moves to settle. */
export function _settleHelperRoutingForTesting(): Promise<unknown> {
  return writes.settled();
}

/** For testing. */
export function resetHelperRoutingWritesForTesting(): void {
  writes = serialQueue();
}
