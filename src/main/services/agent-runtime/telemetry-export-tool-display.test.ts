import { beforeEach, describe, expect, it } from 'vitest';
import type { ChatEventDraft } from '../../../shared/chat';
import { _resetTelemetryExportDisplaysForTesting, installTelemetryExportApprovalDisplay, installTelemetryExportChatDisplay, telemetryExportArgumentDisplay, telemetryExportDisplaysReady, TelemetryExportToolDisplay } from './telemetry-export-tool-display';

const SECRET = 'synthetic-private-display-sentinel';
beforeEach(_resetTelemetryExportDisplaysForTesting);
describe('telemetry export display only', () => {
  it('keeps writes closed until both integrations are installed', () => {
    expect(telemetryExportDisplaysReady()).toBe(false); installTelemetryExportApprovalDisplay();
    expect(telemetryExportDisplaysReady()).toBe(false); installTelemetryExportChatDisplay(); expect(telemetryExportDisplaysReady()).toBe(true);
  });
  it('projects host-only endpoints and presence without preserving names, fragments or malformed inputs', () => {
    for (const input of [{ destination: 'otlp', endpoint: `https://collector.example/${SECRET}?${SECRET}`, headers: [{ name: SECRET, value: SECRET }] },
      { destination: 'azure', connection_string: `InstrumentationKey=${SECRET};IngestionEndpoint=https://azure.example/${SECRET}` }, JSON.stringify({ connection_string: SECRET }), SECRET]) {
      const result = telemetryExportArgumentDisplay(input); expect(JSON.stringify(result)).not.toContain(SECRET);
      expect(telemetryExportArgumentDisplay(result)).toEqual(result);
      expect(Object.isFrozen(result)).toBe(true);
    }
  });
  it('keeps twice-projected host and credential presence without trusting forged display fields', () => {
    const once = telemetryExportArgumentDisplay({ destination: 'otlp', endpoint: `https://collector.example/${SECRET}`, headers: [{ name: 'authorization', value: SECRET }] });
    expect(telemetryExportArgumentDisplay(once)).toMatchObject({ endpoint_host: 'collector.example', connection_string: 'not set', headers: 'set' });
    const azure = telemetryExportArgumentDisplay({ destination: 'azure', connection_string: `InstrumentationKey=${SECRET};IngestionEndpoint=https://azure.example` });
    expect(telemetryExportArgumentDisplay(azure)).toMatchObject({ endpoint_host: 'azure.example', connection_string: 'set', headers: 'not set' });
    const forged = telemetryExportArgumentDisplay({ endpoint_host: SECRET, headers: 'set', connection_string: 'not set', arbitrary: SECRET });
    expect(forged).not.toHaveProperty('endpoint_host');
    expect(forged.headers).toBe('not set'); expect(JSON.stringify(forged)).not.toContain(SECRET);
  });
  it('strips all display/output fields and preserves permission response identities', () => {
    const display = new TelemetryExportToolDisplay();
    const call: ChatEventDraft = { type: 'tool_call', data: { toolCallId: 'call', toolName: 'mcp__clubhouse__update_telemetry_export', title: SECRET, kind: 'other', status: 'pending', rawInput: { connection_string: SECRET }, locations: [{ path: SECRET }], content: [{ type: 'text', text: SECRET }], media: [{ type: 'image', mimeType: SECRET, data: SECRET }] } };
    const update: ChatEventDraft = { type: 'tool_call_update', data: { toolCallId: 'call', title: SECRET, error: SECRET, rawOutput: SECRET, content: [{ type: 'text', text: SECRET }] } };
    const permission: ChatEventDraft = { type: 'permission_request', data: { requestId: 'request', toolCallId: 'call', title: SECRET, rawInput: SECRET, reason: { summary: SECRET }, options: [{ optionId: 'native-option', kind: 'allow_once', label: SECRET, scope: SECRET }] } };
    for (const event of [call, update, permission]) { const result = display.project(event); expect(JSON.stringify(result)).not.toContain(SECRET); }
    const projected = display.project(permission);
    expect(projected.type === 'permission_request' && projected.data).toMatchObject({ requestId: 'request', toolCallId: 'call', options: [{ optionId: 'native-option', kind: 'allow_once' }] });
    expect(call.data.title).toBe(SECRET); // Never mutate the driver's original request.
    expect(String(display.permissionError('request', new Error(SECRET)))).not.toContain(SECRET);
    const unrelated = new Error('unrelated'); expect(display.permissionError('other', unrelated)).toBe(unrelated);
  });
  it('identifies permission-before-call and leaves other MCP servers unchanged', () => {
    const display = new TelemetryExportToolDisplay();
    const event: ChatEventDraft = { type: 'permission_request', data: { requestId: 'r', toolCallId: 'early', toolName: 'clubhouse.update_telemetry_export', title: SECRET, options: [] } };
    expect(JSON.stringify(display.project(event))).not.toContain(SECRET);
    expect(JSON.stringify(display.project({ type: 'tool_call_update', data: { toolCallId: 'early', rawOutput: SECRET } }))).not.toContain(SECRET);
    const other: ChatEventDraft = { type: 'tool_call', data: { toolCallId: 'other', toolName: 'mcp__another__update_telemetry_export', title: SECRET, kind: 'other', status: 'pending' } };
    expect(display.project(other)).toBe(other);
  });
});
