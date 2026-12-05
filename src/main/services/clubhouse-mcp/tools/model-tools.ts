/**
 * Model tools (#2569): list_models tells an orchestrator which models each
 * CLI accepts. model-check.ts checks start_helper's `model` and `effort` against
 * the same list before a helper is created.
 *
 * Each provider lists its own models (BaseProvider.listModels): from the
 * CLI's handshake where it has one (`source: "live"`), else its older probe
 * or its static list (`source: "fallback"`). A model missing from a live list
 * is refused; one missing from a fallback list only gets a warning, since
 * that list can be stale.
 *
 * The CLIs are asked from an empty temp dir, so a list reflects each CLI's
 * login and user-level settings; a project-level model restriction isn't
 * applied (LIST_SCOPE_NOTE).
 *
 * list_models is in the `orchestration` tool group with start_helper, so any
 * agent that can start a helper, in its own project or another, can call it.
 */

import { contextWindowCapability } from '../../../../shared/context-window';
import { contextWindowOptionsFrom } from '../../context-window';
import { registerGlobalTool } from '../tool-registry';
import type { McpToolResult } from '../types';
import { modelListFor } from '../../model-check';
import { getSettings as getOrchestratorSettings } from '../../orchestrator-settings';
import { appLog } from '../../log-service';
import { getAllProviders, getProvider } from '../../../orchestrators';
import type { ModelInfo, OrchestratorId, OrchestratorProvider } from '../../../orchestrators';
import { McpArgError, optionalString } from './validation';

/** Told to the caller with every list: what a list does and doesn't reflect. */
export const LIST_SCOPE_NOTE =
  'Each list reflects the CLI\'s login and user-level settings. A project-level model restriction is not applied.';

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── list_models ──────────────────────────────────────────────────────────

function describeModel(m: ModelInfo): Record<string, unknown> {
  return {
    id: m.id,
    label: m.label,
    ...(m.isDefault && { default: true }),
    ...(m.resolvedId && { resolvesTo: m.resolvedId }),
    ...(m.efforts?.length && { efforts: m.efforts }),
    ...(m.costHint && { costHint: m.costHint }),
    ...(m.hidden && { hidden: true }),
    ...(m.description && { description: m.description }),
  };
}

/** Providers listed when no `provider` (or `cli`) is given: those enabled in Settings, in registration order. */
function enabledProviders(): OrchestratorProvider[] {
  const all = getAllProviders();
  const enabled = getOrchestratorSettings().enabled ?? [];
  const picked = all.filter((p) => enabled.includes(p.id));
  return picked.length > 0 ? picked : all;
}

async function describeProvider(provider: OrchestratorProvider, refresh: boolean): Promise<Record<string, unknown>> {
  try {
    const list = await modelListFor(provider, refresh);
    const describe = async (model: ModelInfo) => ({ ...describeModel(model), contextWindow: contextWindowCapability(provider.id, model.resolvedId ?? (model.id === 'default' ? undefined : model.id),
      await contextWindowOptionsFrom(provider, model.resolvedId ?? (model.id === 'default' ? undefined : model.id), { refresh })) });
    if (!list) {
      const models = await provider.getModelOptions();
      return { provider: provider.id, cli: provider.id, name: provider.displayName, source: 'fallback', via: 'static', models: await Promise.all(models.map(describe)) };
    }
    return {
      provider: provider.id,
      cli: provider.id,
      name: provider.displayName,
      source: list.source,
      via: list.via,
      ...(list.liveError && { liveError: list.liveError }),
      models: await Promise.all(list.models.map(describe)),
    };
  } catch (err) {
    // telemetry-exempt: the error reaches the calling agent in the tool result
    return { provider: provider.id, cli: provider.id, name: provider.displayName, error: errorText(err), models: [] };
  }
}

/**
 * The provider asked about (#2776): `provider`, or `cli`, its older name,
 * which still works. Both given and different is refused.
 */
function askedProvider(args: Record<string, unknown>): string | undefined {
  const provider = optionalString(args, 'provider')?.trim() || undefined;
  const cli = optionalString(args, 'cli')?.trim() || undefined;
  if (provider && cli && provider !== cli) {
    throw new McpArgError(`provider "${provider}" and cli "${cli}" name different CLIs. Pass only provider.`);
  }
  return provider ?? cli;
}

async function listModels(args: Record<string, unknown>): Promise<McpToolResult> {
  const asked = askedProvider(args);
  const refresh = args.refresh === true;
  let providers: OrchestratorProvider[];
  if (asked) {
    const provider = getProvider(asked as OrchestratorId);
    if (!provider) throw new McpArgError(`Unknown CLI "${asked}". Available: ${getAllProviders().map((p) => p.id).join(', ')}`);
    providers = [provider];
  } else {
    providers = enabledProviders();
  }
  const listed = await Promise.all(providers.map((p) => describeProvider(p, refresh)));
  return { content: [{ type: 'text', text: JSON.stringify({ note: LIST_SCOPE_NOTE, providers: listed }, null, 2) }] };
}

export function registerModelTools(): void {
  registerGlobalTool(
    'list_models',
    {
      description:
        'List the models each CLI accepts, to pick start_helper\'s model: pass a model\'s "id" as start_helper\'s ' +
        '"model", with that entry\'s "provider" as "provider", and one of its "efforts" as "effort". Each entry also has "cli", the older name for "provider". ' +
        'Each model has a label and, where the CLI reports them, whether it ' +
        'is the CLI\'s default, its reasoning effort levels and a cost hint. "source" is "live" when the CLI listed ' +
        'the models itself, or "fallback" when Clubhouse fell back to an older or built-in list that may be stale. ' +
        'start_helper refuses a model missing from a live list and warns for one missing from a fallback list. ' +
        'Lists reflect each CLI\'s login and user-level settings; a project-level model restriction is not applied. ' +
        'For Antigravity, effort is passed as --effort: low, medium, high, xhigh or max; any advertised model-specific effort set also applies. The model id stays unchanged. ' +
        'Each model contextWindow contains exact-provider/model choices or an explicit unsupported/pick_model/unavailable reason. It is catalog_only evidence, potentially stale, never proof of activation. Use an offered choice id as create_managed_agent.settings.contextWindow, not a guessed numeric size. Saved desired, launch-requested, runtime numeric and provider activation are separate agent/session evidence, not supplied by list_models; unknown activation stays unconfirmed. Lists are cached for about ten minutes; refresh asks the CLIs again.',
      inputSchema: {
        type: 'object',
        properties: {
          provider: {
            type: 'string',
            description: 'Optional CLI id, for example claude-code, codex-cli or copilot-cli. Defaults to every enabled CLI.',
          },
          cli: {
            type: 'string',
            description: 'The older name for provider, and it still works. Pass one of them. If both are given they must match.',
          },
          refresh: { type: 'boolean', description: 'Ask the CLIs again instead of using the cached lists.' },
        },
      },
    },
    async (agentId, args) => {
      try {
        return await listModels(args);
      } catch (err) {
        // telemetry-exempt: the error reaches the calling agent as the tool result
        if (!(err instanceof McpArgError)) appLog('core:mcp', 'warn', 'list_models failed', { meta: { agentId, error: errorText(err) } });
        return { content: [{ type: 'text', text: errorText(err) }], isError: true };
      }
    },
    { group: 'orchestration', grant: { actions: ['models.read'], target: 'app' } },
  );
}
