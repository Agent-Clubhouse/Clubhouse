/** Display only. Never feed these projections to a driver, approval key or settlement. */
import type { ChatEventDraft } from '../../../shared/chat';
import { clubhouseToolName } from './concealed-tools';

let approvalDisplay = false;
let chatDisplay = false;
/** Installed by the owning surfaces, not by the MCP caller. Both are required to admit a write. */
export function installTelemetryExportApprovalDisplay(): void { approvalDisplay = true; }
export function installTelemetryExportChatDisplay(): void { chatDisplay = true; }
export function telemetryExportDisplaysReady(): boolean { return approvalDisplay && chatDisplay; }
export function _resetTelemetryExportDisplaysForTesting(): void { approvalDisplay = false; chatDisplay = false; }

function host(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  try { const u = new URL(raw); return u.username || u.password ? undefined : u.host; } catch { return undefined; /* telemetry-exempt: an unparseable endpoint is shown as no host, by design */ }
}
// Only objects this projector created may be recognized as already safe.
// Freeze them so an internal consumer cannot add raw fields before a second pass.
const projectedArguments = new WeakSet<object>();
function safeArguments(value: Record<string, unknown>): Record<string, unknown> {
  const safe = Object.freeze(value);
  projectedArguments.add(safe);
  return safe;
}
export function telemetryExportArgumentDisplay(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && projectedArguments.has(raw)) return raw as Record<string, unknown>;
  let args = raw;
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { return safeArguments({ credentials: 'not set' }); /* telemetry-exempt: unparseable arguments are shown as not set, by design */ } }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return safeArguments({ credentials: 'not set' });
  const a = args as Record<string, unknown>;
  const endpoint = host(a.endpoint);
  let azureHost;
  if (typeof a.connection_string === 'string') {
    const part = a.connection_string.split(';').find(p => /^\s*ingestionendpoint\s*=/i.test(p));
    azureHost = part ? host(part.slice(part.indexOf('=') + 1).trim()) : undefined;
  }
  return safeArguments({
    ...(['azure', 'otlp'].includes(a.destination as string) ? { destination: a.destination } : {}),
    ...(endpoint || azureHost ? { endpoint_host: endpoint ?? azureHost } : {}),
    ...(typeof a.enabled === 'boolean' ? { enabled: a.enabled } : {}),
    ...(['errors', 'standard', 'detailed'].includes(a.detail_level as string) ? { detail_level: a.detail_level } : {}),
    connection_string: typeof a.connection_string === 'string' && a.connection_string.length ? 'set' : 'not set',
    headers: Array.isArray(a.headers) && a.headers.length ? 'set' : 'not set',
    test_connection: a.test_connection === true,
  });
}
/** A tool whose arguments and the CLI's words about them can hold credentials. */
export const isTelemetryExportTool = (name?: string): boolean => ['get_telemetry_export', 'update_telemetry_export'].includes(clubhouseToolName(name) ?? '');

/** One instance per runtime. Only IDs and safe projections, never credential copies. */
export class TelemetryExportToolDisplay {
  private readonly calls = new Set<string>();
  private readonly requests = new Set<string>();
  permissionError(requestId: string, error: unknown): unknown {
    return this.requests.has(requestId) ? new Error('The telemetry export permission response could not be applied.') : error;
  }
  project(draft: ChatEventDraft): ChatEventDraft {
    if (draft.type === 'tool_call' && isTelemetryExportTool(draft.data.toolName)) {
      this.calls.add(draft.data.toolCallId);
      return { ...draft, data: {
        toolCallId: draft.data.toolCallId, toolName: draft.data.toolName, subagentId: draft.data.subagentId, kind: 'other',
        title: 'Telemetry export settings', status: draft.data.status,
        rawInput: telemetryExportArgumentDisplay(draft.data.rawInput),
      } };
    }
    if (draft.type === 'tool_call_update' && this.calls.has(draft.data.toolCallId)) {
      return { ...draft, data: { toolCallId: draft.data.toolCallId, status: draft.data.status,
        title: 'Telemetry export settings', content: [{ type: 'text', text: 'Telemetry export request finished. Credentials are write-only.' }],
      } };
    }
    if (draft.type === 'permission_request' && (isTelemetryExportTool(draft.data.toolName) || this.calls.has(draft.data.toolCallId ?? ''))) {
      this.requests.add(draft.data.requestId);
      if (draft.data.toolCallId) this.calls.add(draft.data.toolCallId);
      return { ...draft, data: {
        requestId: draft.data.requestId, toolCallId: draft.data.toolCallId, toolName: draft.data.toolName, subagentId: draft.data.subagentId,
        title: 'Telemetry export settings', description: 'Credentials are write-only. Clubhouse requires a separate Needs you approval before applying changes.',
        rawInput: telemetryExportArgumentDisplay(draft.data.rawInput),
        // Preserve the native response identifiers and kinds; remove display prose/scope only.
        options: draft.data.options.map(o => ({ optionId: o.optionId, kind: o.kind, label: o.kind === 'allow_once' ? 'Allow once' : o.kind === 'allow_session' ? 'Allow for session' : o.kind === 'allow_always' ? 'Always allow' : o.kind === 'other' ? 'Other option' : 'Decline' })),
      } };
    }
    return draft;
  }
}
