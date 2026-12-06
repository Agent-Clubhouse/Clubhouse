/**
 * Plain-text rendering of chat events, for consumers that expect terminal-like
 * output (MCP read_output, which other agents poll for TASK_RESULT markers).
 */

import type { ChatEvent, ChatQuestion } from '../../../shared/chat';
import {
  formatPermissionRequestLines,
  formatQuestionLines,
  formatQuestionResolvedLines,
  scrubInteractionText,
} from './pending-interaction-summary';

function pushLines(target: string[], entries: readonly string[]): void {
  for (const entry of entries) target.push(...entry.split('\n'));
}

export function chatEventsToText(events: ChatEvent[], maxLines: number): string {
  const lines: string[] = [];
  const partial = new Map<string, string>();
  const questionsByRequest = new Map<string, readonly ChatQuestion[]>();
  for (const e of events) {
    switch (e.type) {
      case 'user_message': {
        const text = e.data.content.map((c) => (c.type === 'text' ? c.text : c.type === 'file' ? c.path : '')).join('\n');
        lines.push(...`> ${text}`.split('\n'));
        break;
      }
      case 'queue_removed':
        lines.push(`[removed from queue] ${e.data.messageIds.length} message${e.data.messageIds.length === 1 ? '' : 's'}`);
        break;
      case 'agent_message_chunk':
        partial.set(e.data.messageId, (partial.get(e.data.messageId) ?? '') + e.data.text);
        break;
      case 'agent_message':
        partial.delete(e.data.messageId);
        lines.push(...e.data.text.split('\n'));
        break;
      case 'tool_call':
        lines.push(`[tool] ${e.data.title} (${e.data.status})`);
        break;
      case 'tool_call_update':
        if (e.data.status === 'completed' || e.data.status === 'failed') {
          lines.push(`[tool] ${e.data.title ?? e.data.toolCallId} ${e.data.status}${e.data.error ? `: ${e.data.error}` : ''}`);
        }
        break;
      case 'permission_request':
        pushLines(lines, formatPermissionRequestLines(e.data));
        break;
      case 'permission_resolved':
        lines.push(`[permission resolved] ${e.data.decision}`);
        break;
      case 'question': {
        questionsByRequest.set(e.data.requestId, e.data.questions);
        const routeNote = e.data.routedTo?.name ? ` (routed to ${scrubInteractionText(e.data.routedTo.name)})` : '';
        lines.push(`[question]${routeNote}`);
        pushLines(lines, formatQuestionLines(e.data.questions, {
          scrub: true,
          bounded: true,
          showFreeTextWithoutOptions: true,
        }));
        break;
      }
      case 'question_resolved':
        pushLines(lines, formatQuestionResolvedLines(e.data, questionsByRequest.get(e.data.requestId)));
        questionsByRequest.delete(e.data.requestId);
        break;
      case 'error':
        lines.push(`[error] ${e.data.message}`);
        break;
    }
  }
  // A message still streaming is shown as it stands.
  for (const text of partial.values()) lines.push(...text.split('\n'));
  return lines.slice(-maxLines).join('\n');
}
