/** One cell of the presets: the model and effort a CLI uses at a level, and whether the CLI still offers them. */
import {
  AUTO_LEVEL_FOLLOWS, AUTO_LEVELS, type AutoLevel, BUILTIN_PRESETS, type HelperDifficulty, type HelperRoutingFallback, isAutoBoundLevel, isAutoLevel,
  isPresetProvider, type PresetCell, type PresetCellState, type PresetProvider, type PresetStaleReason,
} from '../../shared/helper-routing';
import { providerDescriptor } from '../../shared/providers/descriptors';
import { checkHelperEffort, checkHelperModel } from './model-check';
import * as orchestrationSettings from './orchestration-settings';

export function errorType(err: unknown): string {
  return err instanceof Error ? err.name : 'unknown';
}

/** The id that means "pass no --model". */
export const CLI_DEFAULT_MODEL = 'default';

/**
 * Ids that leave the model to the CLI, so a preset can't name them: Clubhouse's
 * `default`, and Copilot's own `auto`, where Copilot picks (#3085).
 */
export function leavesModelToCli(provider: string, model: string): boolean {
  const routing = providerDescriptor(provider)?.helperRouting;
  return (model === CLI_DEFAULT_MODEL && !routing?.allowsDefaultModelPreset) || model === routing?.cliAutoModelAlias;
}

interface CellCheck {
  state: PresetCellState;
  staleReason?: PresetStaleReason;
  /** Why it is stale, or what couldn't be checked: a sentence for a person. */
  message?: string;
}

/** Check a model and effort against the CLI's list. Never throws. */
export async function checkCell(provider: string, cell: PresetCell): Promise<CellCheck> {
  // Antigravity's shipped mapping deliberately follows its CLI default (#4629).
  if (leavesModelToCli(provider, cell.model)) {
    return { state: 'stale', staleReason: 'model_unavailable', message: 'A preset has to name a model, not leave it to the CLI.' };
  }
  const model = await checkHelperModel(provider, cell.model);
  if (model.ok === false) return { state: 'stale', staleReason: 'model_unavailable', message: model.message };
  if (!cell.effort) return model.warning ? { state: 'unverified', message: model.warning } : { state: 'valid' };
  const effort = await checkHelperEffort(provider, cell.model, cell.effort);
  if (effort.ok === false) return { state: 'stale', staleReason: 'effort_unavailable', message: effort.message };
  const warning = model.warning ?? effort.warning;
  return warning ? { state: 'unverified', message: warning } : { state: 'valid' };
}

export interface ResolvedCell {
  cell: PresetCell;
  source: 'custom_mapping' | 'builtin_mapping';
  fallback: HelperRoutingFallback;
  warning?: string;
  /** A minimum or maximum that used its difficulty's cell instead of its own. */
  follows?: HelperDifficulty;
}

/** An Auto option's cell. `auto`: a model Auto picked for a plan-limit pool the preset's model isn't in, with no effort (#5689). A preset cell never has it. */
export type AutoCell = Omit<ResolvedCell, 'source'> & { source: ResolvedCell['source'] | 'auto' };

/**
 * The cell a start uses: the saved one, else the built-in if the saved one is
 * stale, with a fallback code saying so. Null when neither is valid.
 *
 * A minimum or maximum (#3044) has no built-in. Unset, it uses its difficulty's
 * cell (AUTO_LEVEL_FOLLOWS), resolved the same way. Saved but no longer
 * offered, it does the same, with `builtin_preset` saying the saved choice
 * wasn't used.
 */
export async function resolveCell(
  provider: PresetProvider,
  level: AutoLevel,
): Promise<{ resolved: ResolvedCell | null; problems: string[] }> {
  const custom = orchestrationSettings.getPresets()[provider]?.[level];
  const problems: string[] = [];
  if (custom) {
    const check = await checkCell(provider, custom);
    if (check.state !== 'stale') {
      return {
        resolved: {
          cell: custom, source: 'custom_mapping',
          fallback: check.state === 'unverified' ? 'model_unverified' : 'none',
          ...(check.message && { warning: check.message }),
        },
        problems,
      };
    }
    problems.push(`your saved ${isAutoBoundLevel(level) ? level : 'choice'} (${check.message})`);
  }
  if (isAutoBoundLevel(level)) {
    const follows = AUTO_LEVEL_FOLLOWS[level];
    const followed = await resolveCell(provider, follows);
    problems.push(...followed.problems.map((p) => `${follows}: ${p}`));
    if (!followed.resolved) return { resolved: null, problems };
    return {
      resolved: { ...followed.resolved, follows, ...(custom && { fallback: 'builtin_preset' as const }) },
      problems,
    };
  }
  const builtin = BUILTIN_PRESETS[provider][level];
  const check = await checkCell(provider, builtin);
  if (check.state === 'stale') {
    problems.push(`the default (${check.message})`);
    return { resolved: null, problems };
  }
  return {
    resolved: {
      cell: builtin, source: 'builtin_mapping',
      // A stale saved choice is the bigger thing to say; the warning still carries an unverified one.
      fallback: custom ? 'builtin_preset' : check.state === 'unverified' ? 'model_unverified' : 'none',
      ...(check.message && { warning: check.message }),
    },
    problems,
  };
}

export type AutoLevelResolution =
  | {
    ok: true;
    provider: PresetProvider;
    level: AutoLevel;
    model: string;
    /** Null passes no level, so the CLI picks. */
    effort: string | null;
    source: 'custom_mapping' | 'builtin_mapping';
    fallback: HelperRoutingFallback;
    /** Set when a minimum or maximum used this difficulty's cell instead of its own. */
    follows?: HelperDifficulty;
    /** The list may be out of date, so the choice couldn't be fully checked. */
    warning?: string;
  }
  | { ok: false; code: 'auto_not_supported' | 'no_valid_mapping'; message: string };

/**
 * The model and effort a provider runs an Auto level on (#3044), checked
 * against its CLI's list like a helper start. For callers that pick a model
 * themselves at a fixed level, such as the minimum. It
 * doesn't depend on the Auto provider switch, which only governs choosing
 * between providers, and it never falls back to a CLI's default model.
 *
 * Copilot has a mapping too (#3085), independent of its Auto opt-out. A
 * provider without presets returns `auto_not_supported`, so the caller picks
 * its own fallback. Never throws for a bad provider or level.
 */
export async function resolveAutoLevel(provider: string, level: AutoLevel): Promise<AutoLevelResolution> {
  if (!isAutoLevel(level)) {
    return { ok: false, code: 'no_valid_mapping', message: `${String(level)} isn't an Auto level. Use one of ${AUTO_LEVELS.join(', ')}.` };
  }
  if (!isPresetProvider(provider)) {
    return { ok: false, code: 'auto_not_supported', message: `${provider} has no Auto mapping.` };
  }
  const { resolved, problems } = await resolveCell(provider, level);
  if (!resolved) {
    return { ok: false, code: 'no_valid_mapping', message: `No ${level} level for ${provider} is offered now: ${problems.join('; ')}` };
  }
  return {
    ok: true,
    provider,
    level,
    model: resolved.cell.model,
    effort: resolved.cell.effort,
    source: resolved.source,
    fallback: resolved.fallback,
    ...(resolved.follows && { follows: resolved.follows }),
    ...(resolved.warning && { warning: resolved.warning }),
  };
}

export function normalizeRoutedModel(model: string | null | undefined): string | undefined {
  return model && model !== CLI_DEFAULT_MODEL ? model : undefined;
}

export function sameCell(a: PresetCell | undefined, b: PresetCell | undefined): boolean {
  return !!a && !!b && a.model === b.model && (a.effort ?? null) === (b.effort ?? null);
}
