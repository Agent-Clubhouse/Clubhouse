import { beforeEach, describe, expect, it, vi } from 'vitest';
const f = vi.hoisted(() => ({ handles: new Map<string, (...args: unknown[]) => unknown>(), calls: { list: vi.fn(), open: vi.fn(), clear: vi.fn(), frame: vi.fn(), input: vi.fn(), consume: vi.fn() }, trusted: false }));
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, handler: (...args: unknown[]) => unknown) => f.handles.set(name, handler) } }));
vi.mock('../services/agent-artifact/manager', () => ({ agentArtifactManager: () => ({ ...f.calls, confirmations: { consume: f.calls.consume } }) }));
// The host-sender wrapper has its own native identity suite. Keep this test focused on closed
// arguments and on refusing the guest/peer before calling the product manager.
vi.mock('./host-sender', () => ({ withHostSender: (handler: (...args: unknown[]) => unknown) => (...args: unknown[]) => { if (!f.trusted) throw new Error('host-required'); return handler(...args); } }));
import { registerAgentArtifactHandlers } from './agent-artifact-handlers';
beforeEach(() => {
  f.handles.clear(); f.trusted = true;
  f.calls.frame.mockResolvedValue({ image: '', width: 640, height: 480, dirty: false }); f.calls.input.mockResolvedValue(undefined);
  f.calls.list.mockReturnValue([]); f.calls.open.mockResolvedValue({ view: 'v', documentGeneration: 'd' }); f.calls.clear.mockResolvedValue(undefined); f.calls.consume.mockResolvedValue(undefined);
  registerAgentArtifactHandlers();
});
describe('artifact human IPC', () => {
  it('does not register guest data or document channels as human operations', () => {
    expect(f.handles.has('agent-artifact:data')).toBe(false); expect(f.handles.has('agent-artifact:document')).toBe(false);
  });
  it('validates closed primitive arguments before calling host operations', async () => {
    const sender = { id: 7 }, event = { sender };
    await f.handles.get('agent-artifact:open')!(event, 'artifact', 1);
    expect(f.calls.open).toHaveBeenCalledWith(sender, 'artifact', 1);
    expect(() => f.handles.get('agent-artifact:open')!(event, '../'.repeat(100), 1)).toThrow();
    expect(() => f.handles.get('agent-artifact:open')!(event, 'artifact', 0)).toThrow();
    expect(() => f.handles.get('agent-artifact:consent')!(event, 'view', 'true')).toThrow();
  });
  it('keeps raster and input methods closed, bounded and owned by the trusted sender', async () => {
    const sender = { id: 7 }, event = { sender };
    await f.handles.get('agent-artifact:frame')!(event, 'view', 640, 480);
    expect(f.calls.frame).toHaveBeenCalledWith(sender, 'view', 640, 480);
    expect(() => f.handles.get('agent-artifact:frame')!(event, 'view', 8192, 480)).toThrow();
    expect(() => f.handles.get('agent-artifact:input')!(event, 'view', { type: 'execute', code: 'arbitrary' })).toThrow();
    await f.handles.get('agent-artifact:input')!(event, 'view', { type: 'click', x: 1, y: 2 });
    expect(f.calls.input).toHaveBeenCalledWith(sender, 'view', { type: 'click', x: 1, y: 2 });
    f.trusted = false;
    expect(() => f.handles.get('agent-artifact:frame')!(event, 'view', 640, 480)).toThrow('host-required');
    expect(() => f.handles.get('agent-artifact:input')!(event, 'view', { type: 'click', x: 1, y: 2 })).toThrow('host-required');
  });
  it('requires a host app document for Clear and confirmation', () => {
    f.trusted = false;
    expect(() => f.handles.get('agent-artifact:clear')!({ sender: { id: 7 } }, 'artifact')).toThrow('host-required');
    expect(() => f.handles.get('agent-artifact:confirm')!({ sender: { id: 7 } }, 'token')).toThrow('host-required');
    expect(f.calls.clear).not.toHaveBeenCalled(); expect(f.calls.consume).not.toHaveBeenCalled();
  });
});
