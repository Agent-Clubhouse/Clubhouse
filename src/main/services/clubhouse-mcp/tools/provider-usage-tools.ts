import { PROVIDER_USAGE_MAX_BYTES } from '../../../../shared/provider-usage';
import { isUsageInsightsQuery, USAGE_DIMENSIONS, USAGE_TIMEFRAMES } from '../../../../shared/usage-ledger';
import { readUsageInsights } from '../../usage-insights';
import { readProviderUsage } from '../../provider-usage';
import { registerGlobalTool } from '../tool-registry';
import type { McpToolResult } from '../types';
import { errorResult, textResult } from '../tool-result';

const failure = (): McpToolResult => errorResult('{"error":"provider_usage_unavailable"}');

export function registerProviderUsageTools(): void {
  registerGlobalTool('read_provider_usage', {
    description: 'Read plan usage, remaining percentages, reset times, and local logged tokens for 1 or 7 UTC days (default 7). Or pass insights for ledger aggregates, cache efficiency, outliers, quota burn forecasts and advisory signals. Quota insights use cached readings. With machine, reads from that paired computer. Read-only, metadata only, at most 64 KiB.',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', enum: [1, 7], description: 'UTC usage period; default 7 days.' },
        insights: {
          type: 'object',
          description: 'Opt-in version 1 ledger report. Use instead of days. Filters match exact IDs.',
          properties: {
            timeframe: { type: 'string', enum: [...USAGE_TIMEFRAMES] },
            ...Object.fromEntries(USAGE_DIMENSIONS.map((key) => [key, { type: 'string', maxLength: 128 }])),
          },
          additionalProperties: false,
        },
        machine: {
          type: 'string',
          description: 'Optional paired computer name or fingerprint from list_other_dispatchers. That computer\'s Dispatcher runs this read under its own permissions and approval.',
        },
      },
      additionalProperties: false,
    },
  }, async (_agentId, args) => {
    const insights = Object.prototype.hasOwnProperty.call(args, 'insights');
    if (insights ? Object.keys(args).length !== 1 || !isUsageInsightsQuery(args.insights)
      : Object.keys(args).some((key) => key !== 'days') || args.days !== undefined && args.days !== 1 && args.days !== 7) {
      return errorResult('{"error":"invalid_arguments"}');
    }
    try {
      const text = JSON.stringify(isUsageInsightsQuery(args.insights) ? await readUsageInsights(args.insights) : await readProviderUsage(args.days === 1 ? 1 : 7));
      return Buffer.byteLength(text, 'utf8') <= PROVIDER_USAGE_MAX_BYTES ? textResult(text) : failure();
    } catch {
      // telemetry-exempt: static refusal only; provider errors can contain credentials
      return failure();
    }
  }, { group: ['dispatcher', 'dispatcherChat'], grant: { actions: ['settings.app.read'], target: 'app' } });
}
