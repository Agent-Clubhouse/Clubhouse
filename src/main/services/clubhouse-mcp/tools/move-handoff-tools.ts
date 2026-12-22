/**
 * Self-handoff MCP tool for handoff-gated provider moves (#5886).
 *
 * Lets any running durable agent record its in-flight work, decisions, open
 * items, and next steps into Clubhouse's owned app-data store before sleeping
 * for a provider switch. Helper inventory and read-only git worktree state are
 * snapshotted automatically from live Clubhouse state so the agent cannot forge
 * or omit helpers, and nothing is written into the git worktree.
 */
import { registerGlobalTool } from '../tool-registry';
import { remoteAskOrigin } from '../ask-origin';
import { checkLocalOnlyTool } from '../grant-check';
import type { McpToolResult } from '../types';
import { currentRemoteCaller } from '../../annex-agent-calls';
import { agentRegistry } from '../../agent-registry';
import { getDurableConfig } from '../../agent-config';
import { isDisposedAgent } from '../../../../shared/agent-helpers';
import { appLog } from '../../log-service';
import {
  MAX_MOVE_HANDOFF_SUMMARY_CHARS,
  writeMoveHandoff,
} from '../../provider-move-handoff';

function textError(message: string): McpToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

export function registerMoveHandoffTools(): void {
  // Spelled out: the telemetry tool list test reads registrations from source.
  registerGlobalTool(
    'write_move_handoff',
    {
      description:
        'Write your in-flight work, decisions, open items, and next steps to Clubhouse app data before sleeping for a provider move. ' +
        'Automatically snapshots your live owned helpers and read-only worktree status without modifying any repository files. ' +
        'Required before a handoff-gated provider switch can proceed, and delivered into your fresh session on wake.',
      inputSchema: {
        type: 'object',
        properties: {
          summary: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_MOVE_HANDOFF_SUMMARY_CHARS,
            description: 'Your in-flight work, key decisions, open items, and next steps for the next session.',
          },
        },
        required: ['summary'],
      },
    },
    async (agentId, args): Promise<McpToolResult> => {
      const refusal = checkLocalOnlyTool('write_move_handoff', !!(currentRemoteCaller() || remoteAskOrigin()));
      if (refusal) return textError(refusal);
      const unexpected = Object.keys(args).filter((key) => key !== 'summary');
      if (unexpected.length > 0) {
        return textError(`Unexpected argument(s): ${unexpected.join(', ')}. Pass only summary.`);
      }
      const rawSummary = args.summary;
      if (typeof rawSummary !== 'string' || !rawSummary.trim()) {
        return textError('Missing required argument: summary (must be a non-empty string).');
      }

      const registration = agentRegistry.get(agentId);
      if (!registration) {
        return textError('Your agent is not running in Clubhouse.');
      }

      const config = await getDurableConfig(registration.projectPath, agentId);
      if (!config || isDisposedAgent(config)) {
        return textError('Only durable agents can write a provider-move handoff.');
      }

      try {
        const result = await writeMoveHandoff(agentId, registration.projectPath, rawSummary);
        appLog('core:mcp', 'info', 'write_move_handoff: saved', {
          meta: {
            agentId,
            handoffId: result.handoff.handoffId,
            bytes: result.bytes,
            helperCount: result.helperCount,
            dirtyFiles: result.dirtyFiles,
          },
        });
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              handoffId: result.handoff.handoffId,
              writtenAt: result.handoff.writtenAt,
              bytes: result.bytes,
              helperCount: result.helperCount,
              dirtyFiles: result.dirtyFiles,
            }),
          }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // telemetry-exempt: logged without summary content; error reaches caller as tool result.
        appLog('core:mcp', 'warn', 'write_move_handoff failed', { meta: { agentId, error: message } });
        return textError(`Could not write move handoff: ${message}`);
      }
    },
    { group: 'agentMoveHandoff', grant: { actions: ['agent.read'], target: 'self' } },
  );
}
