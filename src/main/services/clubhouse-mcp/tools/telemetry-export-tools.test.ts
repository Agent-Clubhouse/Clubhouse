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
import { _resetGrantRequestsForTesting, listGrantRequests } from '../../grant-requests';
import { updateAgentGrantChanges } from '../../agent-grants-store';
import { _resetTelemetryExportDisplaysForTesting, installTelemetryExportApprovalDisplay } from '../../agent-runtime/telemetry-export-tool-display';

const SECRET = 'synthetic-private-tool-sentinel';
beforeEach(() => {
  h.dir = mkdtempSync(join(tmpdir(), 'telemetry-export-tools-'));
  vi.clearAllMocks(); resetAllSettingsStoresForTests(); _resetForTesting(); _resetGrantRequestsForTesting(); _resetTelemetryExportDisplaysForTesting();
  registerTelemetryExportTools(); agentRegistry.register('dispatcher', { projectPath: h.dir, orchestrator: 'claude-code', runtime: 'chat' });
  h.read.mockResolvedValue({ schema_version: 1, destinations: [] });
});
afterEach(() => { _resetGrantRequestsForTesting(); agentRegistry.untrack('dispatcher'); removeTestTempDirSync(h.dir); });

describe('telemetry export tool surface', () => {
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
  it('drops secret-bearing source exceptions from tool results and all log calls', async () => {
    h.read.mockRejectedValue(new Error(SECRET));
    const result = await callTool('dispatcher', 'get_telemetry_export', {});
    expect(result.isError).toBe(true); expect(JSON.stringify([result, h.log.mock.calls])).not.toContain(SECRET);
  });
});
