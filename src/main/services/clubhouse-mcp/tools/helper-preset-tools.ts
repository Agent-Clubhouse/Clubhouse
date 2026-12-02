import { helperAutoRuleStatus, isHelperAutoRuleChange } from '../../../../shared/helper-auto-rules';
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
import type { McpToolResult } from '../types';

const json = (value: unknown, isError = false): McpToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError && { isError: true }) });

/** Only the parts of an update this tool takes: cells and resets, never Auto (a separate setting). */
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
  if (!update.cells?.length && !update.reset) return 'Send cells to set, or reset.';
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
      inputSchema: { type: 'object', properties: {} },
    },
    async () => {
      const settings = await readHelperRouting();
      return json({ revision: settings.revision, providers: settings.providers });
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
        + 'reset: {} for all, { provider } or { provider, difficulty }. A reset minimum or maximum uses easy or hard again.',
      inputSchema: {
        type: 'object',
        properties: {
          revision: { type: 'string' },
          cells: { type: 'array', items: { type: 'object' } },
          reset: { type: 'object' },
        },
        required: ['revision'],
      },
    },
    async (_agentId, args) => {
      const update = parseUpdate(args);
      if (typeof update === 'string') return json({ ok: false, code: 'invalid_helper_routing', message: update }, true);
      try {
        const settings = await updateHelperPresets(update, { surface: 'mcp' });
        return json({ ok: true, revision: settings.revision, providers: settings.providers });
      } catch (err) {
        if (err instanceof HelperRoutingError) {
          return json({ ok: false, code: err.code, message: err.message, ...(err.settings && { revision: err.settings.revision, providers: err.settings.providers }) }, true);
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
    description: 'Read helper Auto provider preference rules, revision, UTC windows, IANA display zones and Scheduled/Active/Expired status. Newest active creation wins, then greatest stable ID. An ineligible preferred provider is ignored. Does not change settings.',
    inputSchema: { type: 'object', properties: {} },
  }, async () => {
    const settings = await readHelperRouting();
    return json({ revision: settings.revision, serverTime: settings.serverTime,
      rules: (settings.autoRules?.rules ?? []).map((rule) => ({ ...rule, status: helperAutoRuleStatus(rule, Date.parse(settings.serverTime)) })) });
  }, { grant: { actions: ['settings.app.read'], target: 'app' } });

  const fields = { provider: { type: 'string', enum: ['claude-code', 'codex-cli', 'copilot-cli'] },
    startMs: { type: 'number', description: 'Inclusive UTC epoch milliseconds.' },
    endMs: { type: 'number', description: 'Exclusive UTC epoch milliseconds, later than startMs.' },
    zone: { type: 'string', description: 'IANA zone for display only.' } };
  for (const operation of ['create', 'update', 'delete'] as const) {
    registerGlobalTool(`${operation}_helper_auto_rule`, {
      description: `${operation === 'create' ? 'Create' : operation === 'update' ? 'Edit' : 'Delete'} a helper Auto provider preference rule. Requires existing app settings permission and the revision from read_helper_auto_rules. `
        + (operation === 'create' ? 'The server assigns stable ID and creation time. ' : 'Send its stable id. Editing preserves its creation time. ')
        + 'UTC [startMs, endMs) window; zone is display only. No model override. Never bypasses eligibility, quota, reserve or pressure guards, or explicit request choices. Stale revisions change nothing.',
      inputSchema: { type: 'object', additionalProperties: false,
        properties: { revision: { type: 'string' }, ...(operation !== 'create' && { id: { type: 'string' } }), ...(operation !== 'delete' && fields) },
        required: ['revision', ...(operation !== 'create' ? ['id'] : []), ...(operation !== 'delete' ? Object.keys(fields) : [])] },
    }, async (_agentId, args) => {
      const { revision, ...input } = args;
      const change = { ...input, operation };
      if (typeof revision !== 'string' || !isHelperAutoRuleChange(change)) return json({ ok: false, code: 'invalid_helper_routing', message: 'Send a revision and valid rule fields, with no model override.' }, true);
      try {
        const settings = await updateHelperPresets({ revision, autoRule: change }, { surface: 'mcp' });
        return json({ ok: true, revision: settings.revision, rules: settings.autoRules?.rules ?? [] });
      } catch (err) {
        if (err instanceof HelperRoutingError) return json({ ok: false, code: err.code, message: err.message,
          ...(err.settings && { revision: err.settings.revision, rules: err.settings.autoRules?.rules ?? [] }) }, true);
        throw err;
      }
    }, { grant: { actions: ['settings.app.write'], target: 'app' } });
  }
}
