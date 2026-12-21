import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpToolResult } from '../types';
const mocks = vi.hoisted(() => ({ register: vi.fn(), get: vi.fn(), publish: vi.fn(), list: vi.fn(), data: vi.fn(), command: vi.fn() }));
vi.mock('../tool-registry', () => ({ registerGlobalTool: mocks.register }));
vi.mock('../../agent-registry', () => ({ agentRegistry: { get: mocks.get } }));
vi.mock('../../agent-artifact/manager', () => ({ agentArtifactManager: () => ({ publish: mocks.publish, list: mocks.list, agentData: mocks.data }) }));
vi.mock('../../agent-panel-mcp-bridge', () => ({ commandPane: mocks.command }));
import { registerArtifactTools } from './artifact-tools';
type Handler = (agentId: string, args: Record<string, unknown>) => Promise<McpToolResult>;
function handler(name: string): Handler { return mocks.register.mock.calls.find(call => call[0] === name)![2] as Handler; }
const names = ['artifact_show', 'artifact_list', 'artifact_data_list', 'artifact_data_get', 'artifact_data_set'];
describe('own-agent artifact tools', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.get.mockReturnValue({ nonce: 'live' });
    mocks.publish.mockResolvedValue({ artifactId: 'own', version: 2, title: 'Chart', bytes: 200, fileCount: 3 });
    mocks.list.mockReturnValue([{ agentId: 'caller', artifactId: 'own' }, { agentId: 'foreign', artifactId: 'secret' }]);
    mocks.data.mockReturnValue({ untrusted: true, content: 'framed revision and value' });
    mocks.command.mockReturnValue({ open: true });
    registerArtifactTools();
  });
  it('registers five closed own-agent tools without grants in the existing restricted panel group', () => {
    expect(mocks.register.mock.calls.map(call => call[0])).toEqual(names);
    for (const call of mocks.register.mock.calls) {
      expect(call[3]).toEqual({ grant: [], group: 'agentPanel' });
      expect(call[1].inputSchema.additionalProperties).toBe(false);
      expect(call[1].description).toContain("calling agent's own panel/artifacts");
      expect(call[1].description).toContain('Foreign agent');
    }
  });
  it('publishes through authenticated admission and opens only that owner at the published version', async () => {
    const result = await handler('artifact_show')('caller', { path: 'report', title: 'Chart', artifactId: 'own' });
    expect(mocks.publish).toHaveBeenCalledWith('caller', 'live', 'report', 'Chart', 'own');
    expect(mocks.command).toHaveBeenCalledWith('caller', { surface: 'artifacts', artifactId: 'own', version: 2 });
    expect(JSON.parse(result.content[0].text!)).toEqual({ artifactId: 'own', version: 2, title: 'Chart', bytes: 200, fileCount: 3 });
  });
  it('lists only caller artifacts', async () => {
    const result = await handler('artifact_list')('caller', {});
    expect(JSON.parse(result.content[0].text!)).toEqual([{ agentId: 'caller', artifactId: 'own' }]);
  });
  it.each(names)('rejects foreign targeting arguments before touching artifacts: %s', async name => {
    expect((await handler(name)('caller', { agentId: 'victim', target: 'secret' })).isError).toBe(true);
    expect(mocks.publish).not.toHaveBeenCalled(); expect(mocks.list).not.toHaveBeenCalled(); expect(mocks.data).not.toHaveBeenCalled();
  });
  it('preserves data-store framing, read-watermarks and pagination by forwarding exact operations', async () => {
    const result = await handler('artifact_data_get')('caller', { artifactId: 'own', key: 'one' });
    expect(mocks.data).toHaveBeenLastCalledWith('caller', 'live', 'own', { op: 'get', key: 'one' });
    expect(JSON.parse(result.content[0].text!)).toEqual({ untrusted: true, content: 'framed revision and value' });
    await handler('artifact_data_list')('caller', { artifactId: 'own', prefix: 'x', cursor: 'after', limit: 4 });
    expect(mocks.data).toHaveBeenLastCalledWith('caller', 'live', 'own', { op: 'list', prefix: 'x', cursor: 'after', limit: 4 });
    await handler('artifact_data_set')('caller', { artifactId: 'own', key: 'one', value: { saved: true } });
    expect(mocks.data).toHaveBeenLastCalledWith('caller', 'live', 'own', { op: 'set', key: 'one', value: { saved: true } });
  });
  it('never opens on failed admission, foreign IDs, quota or rate refusal', async () => {
    mocks.publish.mockRejectedValue(new Error('private/worktree'));
    const result = await handler('artifact_show')('caller', { path: 'report', title: 'Chart' });
    expect(result.isError).toBe(true); expect(result.content[0].text).not.toContain('private/worktree'); expect(mocks.command).not.toHaveBeenCalled();
    mocks.data.mockImplementation(() => { throw new Error('foreign'); });
    expect((await handler('artifact_data_get')('caller', { artifactId: 'foreign', key: 'one' })).isError).toBe(true);
  });
  it('never commands a newly authenticated session after publication awaits', async () => {
    mocks.publish.mockImplementation(async () => { mocks.get.mockReturnValue({ nonce: 'new' }); return { artifactId: 'own', version: 2 }; });
    expect((await handler('artifact_show')('caller', { path: 'report', title: 'Chart' })).isError).toBe(true);
    expect(mocks.command).not.toHaveBeenCalled();
  });
  it('requires a live authenticated nonce even for listing', async () => {
    mocks.get.mockReturnValue({});
    expect((await handler('artifact_list')('caller', {})).isError).toBe(true);
    expect(mocks.list).not.toHaveBeenCalled();
  });
  it('refuses non-JSON values before they reach storage', async () => {
    expect((await handler('artifact_data_set')('caller', { artifactId: 'own', key: 'one', value: NaN })).isError).toBe(true);
    expect(mocks.data).not.toHaveBeenCalled();
  });
});
