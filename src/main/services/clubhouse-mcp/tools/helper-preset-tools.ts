import {
  HELPER_AUTO_RULE_PRIORITY_MAX, HELPER_AUTO_RULE_PRIORITY_MIN, HELPER_AUTO_RULE_PROVIDERS, helperAutoRulePriority, helperAutoRuleStatus, isHelperAutoRuleChange, type HelperAutoRule,
} from '../../../../shared/helper-auto-rules';
/**
 * Helper presets over the Clubhouse MCP (#2785): read them, and change or
 * reset them, through the same service as Settings > Smart selection and the phone
 * (`readHelperRouting`, `updateHelperPresets`). No second write path.
 *
 * Reading is an app settings read (`settings.app.read`), which every agent
 * holds: presets hold no secrets. Changing them is an app settings write
 * (`settings.app.write`), checked by the grant check on every call (#2968).
 * No agent holds it with Allow by default: the Dispatcher's is Ask first, so
 * each change waits for the user in Needs you (#2970), and other agents are
 * refused until a person grants it. Agent text can't grant it, and helpers
 * never inherit it.
 */

import { registerGlobalTool } from '../tool-registry';
import { HelperRoutingError, readHelperRouting, updateHelperPresets } from '../../helper-routing';
import { PRESET_PROVIDERS, type HelperRoutingUpdate } from '../../../../shared/helper-routing';
import { compactResult } from '../tool-result';
import { objectSchema } from '../input-schema';

/** Every listing states the priority, so a caller never has to know that an absent one means 0. */
function listedRules(rules: readonly HelperAutoRule[] | undefined): Array<HelperAutoRule & { priority: number }> {
  return (rules ?? []).map((rule) => ({ ...rule, priority: helperAutoRulePriority(rule) }));
}

/** Presets and provider-rule CRUD share this existing app-settings write tool. */
function parseUpdate(args: Record<string, unknown>): HelperRoutingUpdate | string {
  if (typeof args.revision !== 'string' || !args.revision) return 'revision is required: send the revision read_helper_presets returned.';
  const update: HelperRoutingUpdate = { revision: args.revision };
  if (args.cells !== undefined) {
    if (!Array.isArray(args.cells)) return 'cells must be a list of { provider, difficulty, model, effort }.';
    update.cells = args.cells as HelperRoutingUpdate['cells'];
  }
  if (args.reset !== undefined) {
    if (typeof args.reset !== 'object' || args.reset === null || Array.isArray(args.reset)) return 'reset must be {}, { provider } or { provider, difficulty }.';
    update.reset = args.reset as HelperRoutingUpdate['reset'];
  }
  if (args.autoRule !== undefined) {
    if (!isHelperAutoRuleChange(args.autoRule)) return `autoRule needs a valid create, update or delete operation, with no model override or caller-owned creation metadata. priority, on create or update only, is a whole number from ${HELPER_AUTO_RULE_PRIORITY_MIN} to ${HELPER_AUTO_RULE_PRIORITY_MAX}.`;
    update.autoRule = args.autoRule;
  }
  if (!update.cells?.length && !update.reset && !update.autoRule) return 'Send cells to set, reset, or autoRule.';
  return update;
}

export function registerHelperPresetTools(): void {
  registerHelperAutoRuleTools();
  registerGlobalTool(
    'read_helper_presets',
    {
      description: 'Read the helper presets: for each CLI with presets and each level, the model and effort it uses, '
        + 'whether it is custom or built in, whether it is still valid, the choices, and the revision to send with a change. '
        + 'Levels are easy, medium and hard (the difficulties start_helper takes), plus minimum and maximum, the cheapest and strongest choices. '
        + 'An unset minimum or maximum uses easy or hard, shown by `follows`. '
        + 'A model whose `efforts` is empty takes effort null. `autoCandidate` says whether provider "auto" can choose that CLI. Copilot is a last resort with unknown quota if allowed in Settings. App-wide. Changes nothing.',
      inputSchema: objectSchema({}),
    },
    async () => {
      const settings = await readHelperRouting();
      return compactResult({ revision: settings.revision, providers: settings.providers });
    },
    { grant: { actions: ['settings.app.read'], target: 'app' } },
  );

  registerGlobalTool(
    'set_helper_presets',
    {
      description: 'Change or reset helper presets, app-wide. Needs the app settings permission. Send the revision you read; '
        + 'a stale one changes nothing and returns the current values. cells: [{ provider, difficulty, model, effort }], '
        + `where provider is one of ${PRESET_PROVIDERS.join(', ')}, difficulty is any level`
        + ': minimum, easy, medium, hard or maximum, '
        + 'and effort is one of the model\'s efforts, or null when it lists none; '
        + 'reset: {} for all, { provider } or { provider, difficulty }. A reset minimum or maximum uses easy or hard again. '
        + 'For helper Auto provider preferences, send autoRule: { operation: create, provider, startMs, endMs, zone, priority? }, '
        + '{ operation: update, id, provider, startMs, endMs, zone, priority? }, or { operation: delete, id }. '
        + 'Read IDs and revision from read_helper_auto_rules. UTC [startMs, endMs) bounds, IANA display zone only. '
        + `priority is an optional whole number from ${HELPER_AUTO_RULE_PRIORITY_MIN} to ${HELPER_AUTO_RULE_PRIORITY_MAX}, default 0; an update that leaves it out sets it back to 0. `
        + 'Active rules are tried in order: higher priority, then the shorter window, then the newest creation, then the greatest ID, '
        + 'so at the same priority a short override comes before a longer rule it overlaps. The first rule whose provider is eligible applies; '
        + 'the rest are its fallbacks, and ordinary Auto selection runs only when none is eligible. '
        + 'Server assigns ID/creation time; edits preserve them. No model override. All eligibility, quota, reserve and pressure guards and explicit choices still apply.',
      inputSchema: objectSchema({
        revision: { type: 'string' },
        cells: { type: 'array', items: { type: 'object' } },
        reset: { type: 'object' },
        autoRule: { type: 'object', description: 'Create: operation, provider, startMs, endMs, zone, and optionally priority. Update: same plus id. Delete: operation and id only.',
          properties: { operation: { type: 'string', enum: ['create', 'update', 'delete'] }, id: { type: 'string' },
            provider: { type: 'string', enum: [...HELPER_AUTO_RULE_PROVIDERS] },
            startMs: { type: 'number' }, endMs: { type: 'number' }, zone: { type: 'string' },
            priority: { type: 'integer', minimum: HELPER_AUTO_RULE_PRIORITY_MIN, maximum: HELPER_AUTO_RULE_PRIORITY_MAX,
              description: 'Optional, default 0. Higher wins among active rules. Not for delete.' } },
          required: ['operation'], additionalProperties: false },
      }, ['revision']),
    },
    async (_agentId, args) => {
      const update = parseUpdate(args);
      if (typeof update === 'string') return compactResult({ ok: false, code: 'invalid_helper_routing', message: update }, true);
      try {
        const settings = await updateHelperPresets(update, { surface: 'mcp' });
        return compactResult({ ok: true, revision: settings.revision, providers: settings.providers, ...(update.autoRule && { rules: listedRules(settings.autoRules?.rules) }) });
      } catch (err) {
        if (err instanceof HelperRoutingError) {
          return compactResult({ ok: false, code: err.code, message: err.message, ...(err.settings && { revision: err.settings.revision, providers: err.settings.providers, ...(update.autoRule && { rules: listedRules(err.settings.autoRules?.rules) }) }) }, true);
        }
        throw err;
      }
    },
    { grant: { actions: ['settings.app.write'], target: 'app' } },
  );
}

/** Shares settings.app.read/write and the UI's revision-checked writer. */
function registerHelperAutoRuleTools(): void {
  registerGlobalTool('read_helper_auto_rules', {
    description: 'Read helper Auto provider preference rules, revision, UTC windows, IANA display zones, priority (0 unless set) and Scheduled/Active/Expired status. '
      + 'Active rules are tried in order: higher priority, then the shorter window, then the newest creation, then the greatest stable ID. '
      + 'The first rule whose provider is eligible applies; the rest are its fallbacks, and ordinary Auto selection runs only when none is eligible. Does not change settings.',
    inputSchema: objectSchema({}),
  }, async () => {
    const settings = await readHelperRouting();
    return compactResult({ revision: settings.revision, serverTime: settings.serverTime,
      rules: listedRules(settings.autoRules?.rules).map((rule) => ({ ...rule, status: helperAutoRuleStatus(rule, Date.parse(settings.serverTime)) })) });
  }, { grant: { actions: ['settings.app.read'], target: 'app' } });

}
