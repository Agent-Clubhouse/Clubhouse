import { PROVIDER_USAGE_MAX_BYTES } from '../../../../shared/provider-usage';
import { readProviderUsage } from '../../provider-usage';
import { registerGlobalTool } from '../tool-registry';
import type { McpToolResult } from '../types';

const failure = (): McpToolResult => ({ content: [{ type: 'text', text: '{"error":"provider_usage_unavailable"}' }], isError: true });

export function registerProviderUsageTools(): void {
  registerGlobalTool('read_provider_usage', {
    description: 'Read provider plan usage, remaining percentages and reset times, including weekly all-model and reported Claude model limits. Also returns local logged token counts for 1 or 7 UTC days (default 7). Same cached quota read as Usage settings and Smart routing; no forced refresh. Unknowns stay explicit; incomplete windows are marked without guessing why. With machine, reads from that paired computer. Read-only; at most 64 KiB, 20 model and 8 other windows per provider, with truncation marked.',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', enum: [1, 7], description: 'UTC usage period; default 7 days.' },
        machine: {
          type: 'string',
          description: 'Optional paired computer name or fingerprint from list_other_dispatchers. That computer\'s Dispatcher runs this read under its own permissions and approval.',
        },
      },
      additionalProperties: false,
    },
  }, async (_agentId, args) => {
    if (Object.keys(args).some((key) => key !== 'days') || args.days !== undefined && args.days !== 1 && args.days !== 7) {
      return { content: [{ type: 'text', text: '{"error":"invalid_arguments"}' }], isError: true };
    }
    try {
      const text = JSON.stringify(await readProviderUsage(args.days === 1 ? 1 : 7));
      return Buffer.byteLength(text, 'utf8') <= PROVIDER_USAGE_MAX_BYTES ? { content: [{ type: 'text', text }] } : failure();
    } catch {
      // telemetry-exempt: static refusal only; provider errors can contain credentials
      return failure();
    }
  }, { group: ['dispatcher', 'dispatcherChat'], grant: { actions: ['settings.app.read'], target: 'app' } });
}
