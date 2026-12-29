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
import {
  isValidMoveTranscriptSessionId,
  MAX_MOVE_TRANSCRIPT_LIMIT,
  MAX_MOVE_TRANSCRIPT_SESSION_ID_CHARS,
  readMoveTranscriptPage,
} from '../../provider-move-bootstrap';
import { guardedAnswer } from '../guarded-answer';
import { compactResult, errorResult } from '../tool-result';
import { objectSchema, stringField } from '../input-schema';

const ALLOWED_READ_TRANSCRIPT_KEYS = new Set(['sessionId', 'beforeSeq', 'limit']);

export function registerMoveHandoffTools(): void {
  // Spelled out: the telemetry tool list test reads registrations from source.
  registerGlobalTool(
    'write_move_handoff',
    {
      description:
        'Write your in-flight work, decisions, open items, and next steps to Clubhouse app data before sleeping for a provider move. ' +
        'Automatically snapshots your live owned helpers and read-only worktree status without modifying any repository files. ' +
        'Required before a handoff-gated provider switch can proceed, and delivered into your fresh session on wake.',
      inputSchema: objectSchema({
        summary: stringField('Your in-flight work, key decisions, open items, and next steps for the next session.', { minLength: 1, maxLength: MAX_MOVE_HANDOFF_SUMMARY_CHARS }),
      }, ['summary']),
    },
    async (agentId, args): Promise<McpToolResult> => {
      const refusal = checkLocalOnlyTool('write_move_handoff', !!(currentRemoteCaller() || remoteAskOrigin()));
      if (refusal) return errorResult(refusal);
      const unexpected = Object.keys(args).filter((key) => key !== 'summary');
      if (unexpected.length > 0) {
        return errorResult(`Unexpected argument(s): ${unexpected.join(', ')}. Pass only summary.`);
      }
      const rawSummary = args.summary;
      if (typeof rawSummary !== 'string' || !rawSummary.trim()) {
        return errorResult('Missing required argument: summary (must be a non-empty string).');
      }

      const registration = agentRegistry.get(agentId);
      if (!registration) {
        return errorResult('Your agent is not running in Clubhouse.');
      }

      const config = await getDurableConfig(registration.projectPath, agentId);
      if (!config || isDisposedAgent(config)) {
        return errorResult('Only durable agents can write a provider-move handoff.');
      }

      return guardedAnswer('write_move_handoff', agentId, async () => {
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
        return compactResult({
          handoffId: result.handoff.handoffId,
          writtenAt: result.handoff.writtenAt,
          bytes: result.bytes,
          helperCount: result.helperCount,
          dirtyFiles: result.dirtyFiles,
        });
      }, { prefix: 'Could not write move handoff: ' });
    },
    { group: 'agentMoveHandoff', grant: { actions: ['agent.read'], target: 'self' } },
  );

  // Spelled out: the telemetry tool list test reads registrations from source.
  registerGlobalTool(
    'read_move_transcript',
    {
      description:
        'Read bounded, control-char-sanitized, credential-redacted pages of your own saved prior session transcript on wake after a provider move. ' +
        'Defaults to the prior session recorded on your latest provider move (or your latest saved session). ' +
        'Pass beforeSeq from a previous response to paginate backward to older items and summarize earlier context before continuing queued work.',
      inputSchema: objectSchema({
        sessionId: stringField(
          'Optional saved chat session ID to read. Defaults to your recorded provider-move prior session or latest saved session.',
          { minLength: 1, maxLength: MAX_MOVE_TRANSCRIPT_SESSION_ID_CHARS },
        ),
        beforeSeq: {
          type: 'integer',
          minimum: 1,
          description: 'Optional sequence number to paginate backward to older items strictly before this sequence number.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_MOVE_TRANSCRIPT_LIMIT,
          description: `Optional maximum number of folded transcript items per page (1-${MAX_MOVE_TRANSCRIPT_LIMIT}, default 20).`,
        },
      }),
    },
    async (agentId, args): Promise<McpToolResult> => {
      const refusal = checkLocalOnlyTool('read_move_transcript', !!(currentRemoteCaller() || remoteAskOrigin()));
      if (refusal) return errorResult(refusal);
      const unexpected = Object.keys(args).filter((key) => !ALLOWED_READ_TRANSCRIPT_KEYS.has(key));
      if (unexpected.length > 0) {
        return errorResult(`Unexpected argument(s): ${unexpected.join(', ')}. Pass only sessionId, beforeSeq, and/or limit.`);
      }

      let requestedSessionId: string | undefined;
      if (args.sessionId !== undefined) {
        if (typeof args.sessionId !== 'string' || !isValidMoveTranscriptSessionId(args.sessionId)) {
          return errorResult('Invalid argument: sessionId must be a non-empty session identifier (1-128 chars, no path separators, "..", or control characters).');
        }
        requestedSessionId = args.sessionId;
      }

      let beforeSeq: number | undefined;
      if (args.beforeSeq !== undefined) {
        if (typeof args.beforeSeq !== 'number' || !Number.isSafeInteger(args.beforeSeq) || args.beforeSeq < 1) {
          return errorResult('Invalid argument: beforeSeq must be an integer >= 1.');
        }
        beforeSeq = args.beforeSeq;
      }

      let limit: number | undefined;
      if (args.limit !== undefined) {
        if (typeof args.limit !== 'number' || !Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > MAX_MOVE_TRANSCRIPT_LIMIT) {
          return errorResult(`Invalid argument: limit must be an integer between 1 and ${MAX_MOVE_TRANSCRIPT_LIMIT}.`);
        }
        limit = args.limit;
      }

      const registration = agentRegistry.get(agentId);
      if (!registration) {
        return errorResult('Your agent is not running in Clubhouse.');
      }

      const config = await getDurableConfig(registration.projectPath, agentId);
      if (!config || isDisposedAgent(config)) {
        return errorResult('Only durable agents can read a provider-move transcript.');
      }

      return guardedAnswer('read_move_transcript', agentId, async () => {
        const page = await readMoveTranscriptPage(agentId, {
          sessionId: requestedSessionId ?? config.providerMove?.transcriptSessionId,
          beforeSeq,
          limit,
        });
        appLog('core:mcp', 'info', 'read_move_transcript: read', {
          meta: {
            agentId,
            itemCount: page.items.length,
            hasMore: page.hasMore,
            truncated: page.truncated,
          },
        });
        return compactResult(page);
      }, { prefix: 'Could not read move transcript: ' });
    },
    { group: 'agentMoveHandoff', grant: { actions: ['agent.read'], target: 'self' } },
  );
}
