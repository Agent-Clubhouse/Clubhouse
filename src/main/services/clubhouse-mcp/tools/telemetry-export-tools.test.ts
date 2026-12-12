import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTestTempDirSync } from '../../../../../test/temp-dir';

const h = vi.hoisted(() => ({ dir: '', read: vi.fn(), prepare: vi.fn(), apply: vi.fn(), log: vi.fn() }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => h.dir } }));
vi.mock('../mcp-call-gate', async original => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: () => 'open' }));
vi.mock('../dispatcher-gate', async original => ({ ...await original<typeof import('../dispatcher-gate')>(), isDispatcherAgent: (id: string) => id === 'dispatcher' }));
vi.mock('../../agent-config', () => ({ getDurableConfig: async () => ({ name: 'Dispatcher' }) }));
vi.mock('../../log-service', () => ({ appLog: h.log, rendererLog: h.log }));
vi.mock('../../telemetry-export-settings', async original => ({ ...await original<typeof import('../../telemetry-export-settings')>(), readTelemetryExport: h.read, prepareTelemetryExport: h.prepare, applyTelemetryExport: h.apply }));

import { registerTelemetryExportTools } from './telemetry-export-tools';
import { _resetForTesting, callTool } from '../tool-registry';
import { agentRegistry } from '../../agent-registry';
import { resetAllSettingsStoresForTests } from '../../settings-store';
import { _resetGrantRequestsForTesting, listGrantRequests, takeGrantRequest } from '../../grant-requests';
import { updateAgentGrantChanges } from '../../agent-grants-store';
import { _resetTelemetryExportDisplaysForTesting, installTelemetryExportApprovalDisplay, installTelemetryExportChatDisplay } from '../../agent-runtime/telemetry-export-tool-display';

const SECRET = 'synthetic-private-tool-sentinel';
beforeEach(() => {
  h.dir = mkdtempSync(join(tmpdir(), 'telemetry-export-tools-'));
  vi.clearAllMocks(); resetAllSettingsStoresForTests(); _resetForTesting(); _resetGrantRequestsForTesting(); _resetTelemetryExportDisplaysForTesting();
  registerTelemetryExportTools(); agentRegistry.register('dispatcher', { projectPath: h.dir, orchestrator: 'claude-code', runtime: 'chat' });
  h.read.mockResolvedValue({ schema_version: 1, destinations: [] });
  h.prepare.mockImplementation(async change => ({ change, state: 'fixture-state', preview: { destination: change.destination, endpoint_host: 'westus.applicationinsights.azure.com', recipient_hosts: ['westus.applicationinsights.azure.com'], consent: false, weak_storage: false } }));
  h.apply.mockImplementation(async (_plan, check) => { check(); return { ok: true }; });
});
afterEach(() => { _resetGrantRequestsForTesting(); agentRegistry.untrack('dispatcher'); removeTestTempDirSync(h.dir); });

describe('telemetry export tool surface', () => {
  const args = { destination: 'azure', connection_string: `InstrumentationKey=12345678-1234-1234-1234-123456789abc;IngestionEndpoint=https://westus.applicationinsights.azure.com/;Extra=${SECRET}` };
  const ready = () => { installTelemetryExportApprovalDisplay(); installTelemetryExportChatDisplay(); };
  it.each(['allow', 'ask'] as const)('requires real exact-call approval even with %s, and never previews credentials', async mode => {
    ready();
    await updateAgentGrantChanges('dispatcher', () => ({ changes: [{ action: 'settings.app.write', target: { kind: 'app' }, mode }] }));
    const result = await callTool('dispatcher', 'update_telemetry_export', args);
    expect(result.content[0].text).toContain('Needs you'); expect(h.apply).not.toHaveBeenCalled();
    const request = listGrantRequests()[0]; expect(request.details).toContain('westus.applicationinsights.azure.com');
    expect(JSON.stringify([request, result, h.log.mock.calls])).not.toContain(SECRET);
    takeGrantRequest(request.requestId, true);
    expect((await callTool('dispatcher', 'update_telemetry_export', args)).isError).not.toBe(true);
    expect(h.apply).toHaveBeenCalledOnce();
    await callTool('dispatcher', 'update_telemetry_export', args); expect(h.apply).toHaveBeenCalledOnce();
  });
  it('refuses changed credentials and a revoked write ability after approval', async () => {
    ready(); await callTool('dispatcher', 'update_telemetry_export', args);
    takeGrantRequest(listGrantRequests()[0].requestId, true);
    await callTool('dispatcher', 'update_telemetry_export', { ...args, connection_string: args.connection_string + '-changed' });
    expect(h.apply).not.toHaveBeenCalled();
    await updateAgentGrantChanges('dispatcher', () => ({ changes: [{ action: 'settings.app.write', target: { kind: 'app' }, mode: 'off' }] }));
    expect((await callTool('dispatcher', 'update_telemetry_export', args)).isError).toBe(true); expect(h.apply).not.toHaveBeenCalled();
  });
  it('rechecks grant revision at the actual effect boundary and sanitizes thrown errors', async () => {
    ready(); await callTool('dispatcher', 'update_telemetry_export', args); takeGrantRequest(listGrantRequests()[0].requestId, true);
    h.apply.mockImplementation(async (_plan, check) => {
      await updateAgentGrantChanges('dispatcher', () => ({ changes: [{ action: 'settings.app.write', target: { kind: 'app' }, mode: 'off' }] }));
      check(); throw new Error(SECRET);
    });
    const result = await callTool('dispatcher', 'update_telemetry_export', args);
    expect(result.isError).toBe(true); expect(JSON.stringify([result, h.log.mock.calls])).not.toContain(SECRET);
  });
  it('fails closed before either privacy integration, including with Allow', async () => {
    await updateAgentGrantChanges('dispatcher', () => ({ changes: [{ action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' }] }));
    for (const half of [false, true]) {
      if (half) installTelemetryExportApprovalDisplay();
      const result = await callTool('dispatcher', 'update_telemetry_export', { destination: 'azure', connection_string: SECRET });
      expect(result.isError).toBe(true); expect(JSON.stringify(result)).not.toContain(SECRET);
    }
    expect(h.prepare).not.toHaveBeenCalled(); expect(h.apply).not.toHaveBeenCalled(); expect(listGrantRequests()).toEqual([]);
  });
  it('reads safe settings and refuses unknown read arguments without reflecting them', async () => {
    const result = await callTool('dispatcher', 'get_telemetry_export', {});
    expect(result.isError).not.toBe(true); expect(h.read).toHaveBeenCalledOnce();
    expect((await callTool('dispatcher', 'get_telemetry_export', { [SECRET]: SECRET })).isError).toBe(true);
  });
  it('respects the existing read ability Off', async () => {
    await updateAgentGrantChanges('dispatcher', () => ({ changes: [{ action: 'settings.app.read', target: { kind: 'app' }, mode: 'off' }] }));
    expect((await callTool('dispatcher', 'get_telemetry_export', {})).isError).toBe(true); expect(h.read).not.toHaveBeenCalled();
  });
  it('does not give ordinary callers settings tools or content access even with app settings grants', async () => {
    ready(); agentRegistry.register('ordinary', { projectPath: h.dir, orchestrator: 'claude-code', runtime: 'chat' });
    try {
      await updateAgentGrantChanges('ordinary', () => ({ changes: [
        { action: 'settings.app.read', target: { kind: 'app' }, mode: 'allow' }, { action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' },
      ] }));
      expect((await callTool('ordinary', 'get_telemetry_export', {})).isError).toBe(true);
      expect((await callTool('ordinary', 'update_telemetry_export', args)).isError).toBe(true);
      expect(h.read).not.toHaveBeenCalled(); expect(h.apply).not.toHaveBeenCalled();
    } finally { agentRegistry.untrack('ordinary'); }
  });
  it('drops secret-bearing source exceptions from tool results and all log calls', async () => {
    h.read.mockRejectedValue(new Error(SECRET));
    const result = await callTool('dispatcher', 'get_telemetry_export', {});
    expect(result.isError).toBe(true); expect(JSON.stringify([result, h.log.mock.calls])).not.toContain(SECRET);
  });
});
