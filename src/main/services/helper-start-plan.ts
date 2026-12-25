/** What a helper starts with: the CLI, model and effort named, from a preset, or left to Smart routing. */
import {
  AUTO_LEVEL_FOLLOWS, AUTO_LEVELS, HELPER_DIFFICULTIES, HELPER_ROUTING_POLICY_VERSION, type HelperDifficulty, type HelperRouting,
  type HelperRoutingFallback, type HelperRoutingFieldSource, isAutoBoundLevel, isAutoLevel, isHelperDifficulty, isPresetProvider,
} from '../../shared/helper-routing';
import { getDispatcherHelpersPath } from './dispatcher/dispatcher-paths';
import { prepareAuto } from './helper-auto-options';
import { noCandidate } from './helper-decision-record';
import { normalizeRoutedModel, resolveAutoLevel, resolveCell } from './helper-routing-cells';
import { readHelperAuto } from './helper-routing-settings';
import {
  AUTO_CLI, autoOffRefusal, type AutoOption, type ControllerHelperStartPlanRequest, refusal, type StartPlan, type StartPlanRequest,
  type StartPlanResult,
} from './helper-start-request';

/**
 * The order is: the request, then a preset (with `difficulty`), then nothing
 * passed, so the CLI's own default. A preset's effort
 * belongs to its model, so it isn't used when the model came from elsewhere.
 * Returns no plan for a start that asked for nothing: that is today's path, and
 * it records nothing.
 */
export async function planHelperStart(request: StartPlanRequest): Promise<StartPlanResult> {
  const { cli, model, effort, difficulty, orchestratorCli } = request;
  if (!cli && !model && !effort && !difficulty) return { ok: true, plan: null };

  if (cli === AUTO_CLI) {
    if (!request.auto?.effective) return autoOffRefusal(request.auto);
    // Only a difficulty: minimum and maximum (#3044) are mapping levels, not something a start asks for.
    if (!isHelperDifficulty(difficulty)) {
      return refusal('no_valid_mapping', `provider "auto" needs a difficulty: ${HELPER_DIFFICULTIES.join(', ')}.`, 'it named no difficulty Auto can use.');
    }
    return prepareAuto(request);
  }
  const provider = cli ?? orchestratorCli;
  const providerSource: HelperRoutingFieldSource = cli ? 'request' : 'orchestrator';
  let resolvedModel = model;
  let modelSource: HelperRoutingFieldSource = model ? 'request' : 'cli_default';
  let resolvedEffort = effort;
  let effortSource: HelperRoutingFieldSource = effort ? 'request' : 'cli_default';
  let fallback: HelperRoutingFallback = 'none';
  let warning: string | undefined;
  const validDifficulty = isHelperDifficulty(difficulty) ? difficulty : null;

  if (validDifficulty) {
    if (!isPresetProvider(provider)) {
      return refusal('auto_not_supported', `${provider ?? 'This CLI'} has no presets, so difficulty can't pick for it. Name a model with list_models instead.`,
        `${provider ?? 'its CLI'} has no presets.`);
    }
    if (!resolvedModel) {
      const { resolved, problems } = await resolveCell(provider, validDifficulty);
      if (!resolved) {
        return refusal('no_valid_mapping',
          `No ${validDifficulty} preset for ${provider} is offered now: ${problems.join('; ')} ` +
            'Name a model with list_models, or ask the user to update Settings > Smart routing.',
          `no ${validDifficulty} preset for ${provider} is offered now. Change it in Settings > Smart routing.`);
      }
      resolvedModel = resolved.cell.model;
      modelSource = resolved.source;
      fallback = resolved.fallback;
      warning = resolved.warning;
      if (!effort && resolved.cell.effort) {
        resolvedEffort = resolved.cell.effort;
        effortSource = resolved.source;
      }
    }
  }

  return namedPlan(request, validDifficulty, {
    provider,
    model: resolvedModel,
    effort: resolvedEffort,
    source: { provider: providerSource, model: modelSource, effort: effortSource },
    fallback,
    warning,
  });
}

/** The plan for a CLI the request or its orchestrator named, with or without a preset. */
function namedPlan(
  request: Pick<StartPlanRequest, 'cli' | 'model' | 'effort'>,
  difficulty: HelperDifficulty | null,
  chosen: Pick<StartPlan, 'provider' | 'model' | 'effort' | 'warning'> & Pick<HelperRouting, 'source' | 'fallback'>,
): StartPlanResult {
  const { provider, effort, warning, source, fallback } = chosen;
  const usedPreset = source.model === 'custom_mapping' || source.model === 'builtin_mapping';
  // 'default' passes no --model, and is saved as no model.
  const model = normalizeRoutedModel(chosen.model);
  return {
    ok: true,
    plan: {
      ...(provider && { provider }),
      ...(model && { model }),
      ...(effort && { effort }),
      ...(warning && { warning }),
      routing: {
        mode: difficulty ? 'preset' : 'explicit',
        balanced: false,
        decidedAt: new Date().toISOString(),
        policyVersion: HELPER_ROUTING_POLICY_VERSION,
        requested: { provider: request.cli ?? null, model: request.model ?? null, effort: request.effort ?? null, difficulty },
        resolved: { provider: provider ?? null, model: model ?? null, effort: effort ?? null, difficulty },
        source,
        reason: usedPreset ? 'preset_on_cli' : 'explicit_request',
        fallback,
        context: { status: 'none' },
      },
    },
  };
}

export async function planControllerHelperStart(request: ControllerHelperStartPlanRequest): Promise<StartPlanResult> {
  const { cli, model, effort, difficulty, autoLevel, orchestratorCli, taskProfile, requireHeadless, projectPath } = request;
  const effectiveProjectPath = projectPath ?? getDispatcherHelpersPath();

  if (autoLevel !== undefined) {
    if (!isAutoLevel(autoLevel)) {
      return refusal('no_valid_mapping', `${String(autoLevel)} isn't an Auto level. Use one of ${AUTO_LEVELS.join(', ')}.`, 'it named no Auto level Clubhouse can use.');
    }
    const baseDifficulty: HelperDifficulty = isAutoBoundLevel(autoLevel) ? AUTO_LEVEL_FOLLOWS[autoLevel] : autoLevel;
    if (cli === AUTO_CLI) {
      const auto = await readHelperAuto({ dispatcherController: true, ...(projectPath && { projectPath }) });
      const planned = await planHelperStart({
        cli: AUTO_CLI, difficulty: baseDifficulty, auto, projectPath: effectiveProjectPath, orchestratorCli, taskProfile, requireHeadless,
      });
      if (!planned.ok || !planned.plan?.pendingAuto || !isAutoBoundLevel(autoLevel)) return planned;
      const pending = planned.plan.pendingAuto;
      const options: AutoOption[] = [];
      const skipped = { ...pending.skipped };
      for (const option of pending.options) {
        const { resolved } = await resolveCell(option.provider, autoLevel);
        if (resolved) options.push({ ...option, cell: resolved });
        else skipped[option.provider] = 'no_valid_mapping';
      }
      if (options.length === 0) {
        return noCandidate(baseDifficulty, skipped, [], orchestratorCli, { ...(pending.cooldownCleared && { cooldownCleared: pending.cooldownCleared }) });
      }
      return { ok: true, plan: { ...planned.plan, pendingAuto: { ...pending, options, skipped } } };
    }

    const provider = cli ?? orchestratorCli;
    const providerSource: HelperRoutingFieldSource = cli ? 'request' : 'orchestrator';
    if (!provider) return refusal('auto_not_supported', 'No CLI was named for this controller helper Auto level.', 'no CLI was named.');
    const resolved = await resolveAutoLevel(provider, autoLevel);
    if (resolved.ok === false) return refusal(resolved.code, resolved.message, resolved.message);
    return namedPlan(request, baseDifficulty, {
      provider: resolved.provider,
      model: resolved.model,
      effort: effort ?? resolved.effort ?? undefined,
      source: { provider: providerSource, model: resolved.source, effort: effort ? 'request' : resolved.effort ? resolved.source : 'cli_default' },
      fallback: resolved.fallback,
      warning: resolved.warning,
    });
  }

  const auto = cli === AUTO_CLI ? await readHelperAuto({ dispatcherController: true, ...(projectPath && { projectPath }) }) : undefined;
  return planHelperStart({
    cli, model, effort, difficulty, taskProfile, requireHeadless, orchestratorCli, projectPath: effectiveProjectPath, ...(auto && { auto }),
  });
}
