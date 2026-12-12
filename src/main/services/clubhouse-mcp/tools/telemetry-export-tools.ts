import { getAgentGrantRevision } from '../../agent-grants-store';
import { agentRegistry } from '../../agent-registry';
import { callApprovalVersion } from '../../grant-requests';
import { appLog } from '../../log-service';
import { applyTelemetryExport, prepareTelemetryExport, readTelemetryExport, TelemetryExportError, validateExportChange } from '../../telemetry-export-settings';
import { telemetryExportDisplaysReady } from '../../agent-runtime/telemetry-export-tool-display';
import { askFirst } from '../ask-first';
import { isDispatcherAgent } from '../dispatcher-gate';
import { mcpCallAccess } from '../mcp-call-gate';
import { checkToolGrant } from '../grant-check';
import { registerGlobalTool } from '../tool-registry';
import type { McpToolResult } from '../types';

const WRITE_GRANT = { actions: ['settings.app.write'], target: 'app', askHandledByTool: true } as const;
const text = (message: string, error = false): McpToolResult => ({ content: [{ type: 'text', text: message }], ...(error ? { isError: true } : {}) });
let writes: Promise<unknown> = Promise.resolve();

export function registerTelemetryExportTools(): void {
  registerGlobalTool('get_telemetry_export', {
    description: 'Read this computer’s Application Insights and OTLP export settings: host only, detail level, on/off, health and set/not-set credential status. Never returns connection strings, instrumentation keys, header names/values, masked fragments or raw errors.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  }, async (_agentId, args) => {
    if (Object.keys(args).length) return text('get_telemetry_export takes no arguments.', true);
    try { return text(JSON.stringify(await readTelemetryExport())); }
    catch {
      // telemetry-exempt: underlying errors can contain credentials; record only a fixed outcome
      appLog('core:mcp', 'warn', 'Telemetry export read failed');
      return text(new TelemetryExportError().message, true);
    }
  }, { group: ['dispatcher', 'dispatcherChat'], grant: { actions: ['settings.app.read'], target: 'app' } });

  registerGlobalTool('update_telemetry_export', {
    description: 'Change this computer’s Application Insights or OTLP export, detail level, on/off, or send a test event to an enabled destination. Credentials are write-only. Every call requires the person’s exact-call approval in Needs you, even with Allow. Preview names all recipients and any consent/storage warnings. Omit fields to preserve; empty headers clears them. Retry unchanged after approval. Never put credentials into chat or memory.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['destination'], properties: {
      destination: { type: 'string', enum: ['azure', 'otlp'] },
      enabled: { type: 'boolean' },
      detail_level: { type: 'string', enum: ['errors', 'standard', 'detailed'] },
      connection_string: { type: 'string', maxLength: 4096, description: 'Write-only full Application Insights connection string; azure only.' },
      endpoint: { type: 'string', maxLength: 2048, description: 'OTLP HTTP/JSON base URL: HTTPS or a collector on literal loopback only.' },
      headers: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false, required: ['name'], properties: {
        name: { type: 'string', maxLength: 128 }, value: { type: 'string', maxLength: 8192, description: 'Write-only; omit to retain the existing named value.' },
      } } },
      test_connection: { type: 'boolean', description: 'Send an existing telemetry test event; the destination must be on.' },
    } },
  }, async (agentId, args) => {
    // A partial rollout must never fall back to raw approval or chat argument rendering.
    if (!telemetryExportDisplaysReady()) return text('Telemetry export changes are unavailable until privacy integration is ready.', true);
    const run = async () => {
      try {
        const change = validateExportChange(args);
        const caller = agentRegistry.get(agentId);
        const nonce = caller?.nonce;
        const assertGrant = () => {
          if (!caller || agentRegistry.get(agentId) !== caller || caller.nonce !== nonce || !isDispatcherAgent(agentId)
            || mcpCallAccess(agentId, caller.projectPath) !== 'open' || !telemetryExportDisplaysReady()
            || !checkToolGrant(agentId, WRITE_GRANT, args).ok) throw new TelemetryExportError();
        };
        assertGrant();
        const plan = await prepareTelemetryExport(change);
        const revision = getAgentGrantRevision(agentId);
        const version = callApprovalVersion(agentId);
        const approval = await askFirst(agentId, 'update_telemetry_export', args,
          [{ action: 'settings.app.write', where: 'telemetry export settings' }], `telemetry-export:${plan.state}:${revision}:${version}`,
          undefined, describeTelemetryExportPreview(plan.preview));
        if (approval.kind === 'asked') return text(approval.text);
        const assertAuthorized = () => {
          assertGrant();
          if (getAgentGrantRevision(agentId) !== revision || callApprovalVersion(agentId) !== version) throw new TelemetryExportError();
        };
        assertAuthorized();
        const result = await applyTelemetryExport(plan, assertAuthorized);
        return text(JSON.stringify(result), !result.ok);
      } catch {
        // telemetry-exempt: fixed message only; never log or return the caught exception
        appLog('core:mcp', 'warn', 'Telemetry export change failed or was refused');
        return text(new TelemetryExportError().message, true);
      }
    };
    const pending = writes.then(run, run);
    writes = pending;
    return pending;
  }, { group: 'dispatcher', grant: WRITE_GRANT });
}

export function describeTelemetryExportPreview(preview: Awaited<ReturnType<typeof prepareTelemetryExport>>['preview']): string {
  return `Change this computer’s telemetry export. Destination and recipients (hosts only):\n${JSON.stringify(preview, null, 2)}\n`
    + 'Telemetry can contain anonymized activity, timing and error signals. Prompts, terminal output, file contents, paths and names are never exported. The receiving service controls its handling of telemetry.'
    + (preview.weak_storage ? '\nWARNING: the system has no secure keyring. Credentials would be saved with weak protection. Allowing this call accepts that storage warning.' : '');
}
