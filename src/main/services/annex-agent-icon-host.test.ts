import { describe, expect, it, vi } from 'vitest';
import { createAnnexAgentIcons, parseAgentIconChange, type AgentIconHostDeps } from './annex-agent-icon-host';
import { AGENT_ICON_LIMITS } from '../../shared/remote-agent-icon';

const target = { projectId: 'project', agentId: 'agent' };
const revision = 'a'.repeat(64);
function png(width = 256, height = 256, extra = 0) {
  const b = Buffer.alloc(40 + extra);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'ascii'); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20);
  return b;
}
const dataUrl = (b: Buffer) => `data:image/png;base64,${b.toString('base64')}`;
const current = () => undefined;
const commit = (a: { operation: string; admission: string }) => ({ operation: a.operation, admission: a.admission });

describe('parseAgentIconChange', () => {
  it('accepts a bounded PNG data URL and a bare remove', () => {
    const image = dataUrl(png());
    expect(parseAgentIconChange({ target, revision, action: 'set', image })).toMatchObject({ action: 'set', dataUrl: image });
    expect(parseAgentIconChange({ target, revision, action: 'remove' })).toEqual({ target, revision, action: 'remove' });
  });
  it.each([
    ['a path', { target, revision, action: 'set', image: '/Users/other/icon.png' }, 'agent_icon_unsupported_image'],
    ['a non-PNG type', { target, revision, action: 'set', image: 'data:image/jpeg;base64,AAAA' }, 'agent_icon_unsupported_image'],
    ['bad base64', { target, revision, action: 'set', image: 'data:image/png;base64,@@@@' }, 'agent_icon_invalid_image'],
    ['bytes that are not a PNG', { target, revision, action: 'set', image: 'data:image/png;base64,' + Buffer.from('not an image at all, just text bytes').toString('base64') }, 'agent_icon_invalid_image'],
    ['an enormous image', { target, revision, action: 'set', image: dataUrl(png(AGENT_ICON_LIMITS.maxPixels + 1, 10)) }, 'agent_icon_too_large'],
    ['more than the local data URL limit', { target, revision, action: 'set', image: 'data:image/png;base64,' + 'A'.repeat(AGENT_ICON_LIMITS.dataUrlChars) }, 'agent_icon_too_large'],
    ['a remove with an image', { target, revision, action: 'remove', image: dataUrl(png()) }, 'agent_icon_invalid'],
    ['an unknown field', { target, revision, action: 'remove', extra: 1 }, 'agent_icon_invalid'],
    ['a short revision', { target, revision: 'abc', action: 'remove' }, 'agent_icon_invalid'],
  ])('refuses %s', (_name, raw, code) => { expect(() => parseAgentIconChange(raw)).toThrow(code); });
});

function host(agent: Record<string, unknown> = { id: 'agent', createdAt: 'then', icon: 'agent.png' }, running = false, decodes = true) {
  const state = { agent: { ...agent } as Record<string, unknown>, image: 'data:image/png;base64,OLD' as string | null };
  const save = vi.fn(async (_p: string, id: string) => { state.agent.icon = `${id}.png`; state.image = 'data:image/png;base64,NEW'; return `${id}.png`; });
  const remove = vi.fn(async () => { delete state.agent.icon; state.image = null; });
  const deps = {
    projects: async () => ({ projects: [{ id: 'project', name: 'P', path: '/host/project' }], readable: true }),
    agents: async () => ({ agents: [state.agent], readable: true }),
    running: () => running, readIcon: async () => state.image, save, remove, decodes: () => decodes,
  } as unknown as Partial<AgentIconHostDeps>;
  const onSettled = vi.fn();
  return { ...createAnnexAgentIcons(onSettled, deps), state, save, remove, onSettled };
}
const settle = async (h: ReturnType<typeof host>, operation: string) => {
  await vi.waitFor(() => expect(h.operations.status('o', operation, current).state).toBe('settled'));
  return h.operations.status('o', operation, current);
};

describe('agent icon host', () => {
  it('reads a revisioned view without sending the image or a path', async () => {
    const h = host(); const view = await h.read(target, current);
    expect(view).toMatchObject({ version: 1, target, hasImage: true, editable: true, emoji: null });
    expect(JSON.stringify(view)).not.toContain('/host');
  });
  it('uses the local writer for a reviewed upload and reads the saved state back', async () => {
    const h = host(); const view = await h.read(target, current);
    const image = dataUrl(png());
    const admission = await h.operations.admit('o', { target, revision: view.revision, action: 'set', image }, current);
    expect(admission.summary).toMatchObject({ action: 'set', bytes: png().length });
    await h.operations.submit('o', commit(admission), current);
    expect(await settle(h, admission.operation)).toMatchObject({ applied: true, subject: target });
    expect(h.save).toHaveBeenCalledExactlyOnceWith('/host/project', 'agent', image);
    expect(h.onSettled).toHaveBeenCalledExactlyOnceWith(target);
  });
  it('refuses an upload Electron cannot decode, before anything is saved or settled', async () => {
    // Well-formed signature and header, but the rest does not decode (truncated, no IEND).
    const h = host(undefined, false, false); const view = await h.read(target, current);
    await expect(h.operations.admit('o', { target, revision: view.revision, action: 'set', image: dataUrl(png()) }, current)).rejects.toThrow('agent_icon_invalid_image');
    expect(h.save).not.toHaveBeenCalled(); expect(h.onSettled).not.toHaveBeenCalled();
  });
  it('does not decode for a remove', async () => {
    const h = host(undefined, false, false); const view = await h.read(target, current);
    await expect(h.operations.admit('o', { target, revision: view.revision, action: 'remove' }, current)).resolves.toMatchObject({ summary: { action: 'remove' } });
  });
  it('removes the image through the local remover', async () => {
    const h = host(); const view = await h.read(target, current);
    const admission = await h.operations.admit('o', { target, revision: view.revision, action: 'remove' }, current);
    await h.operations.submit('o', commit(admission), current);
    expect(await settle(h, admission.operation)).toMatchObject({ applied: true });
    expect(h.remove).toHaveBeenCalledExactlyOnceWith('/host/project', 'agent');
  });
  it('refuses a change made on the host since the read, including between review and apply', async () => {
    const h = host(); const view = await h.read(target, current);
    const admission = await h.operations.admit('o', { target, revision: view.revision, action: 'remove' }, current);
    h.state.agent.icon = 'replaced.png'; // a local edit lands after the review
    await h.operations.submit('o', commit(admission), current);
    expect(await settle(h, admission.operation)).toMatchObject({ applied: false, error: 'agent_icon_stale' });
    expect(h.remove).not.toHaveBeenCalled();
    await expect(h.operations.admit('o', { target, revision: view.revision, action: 'remove' }, current)).rejects.toThrow('agent_icon_stale');
  });
  it('locks an awake agent as the local card does, and refuses removing nothing', async () => {
    const awake = host(undefined, true); const view = await awake.read(target, current);
    expect(view).toMatchObject({ editable: false, reason: 'agent_running' });
    await expect(awake.operations.admit('o', { target, revision: view.revision, action: 'remove' }, current)).rejects.toThrow('agent_icon_agent_running');
    const bare = host({ id: 'agent', createdAt: 'then' }); const v = await bare.read(target, current);
    await expect(bare.operations.admit('o', { target, revision: v.revision, action: 'remove' }, current)).rejects.toThrow('agent_icon_no_image');
  });
  it('reports an unknown outcome when the writer fails or the readback differs', async () => {
    const h = host(); h.save.mockRejectedValueOnce(new Error('/private/disk full'));
    const view = await h.read(target, current);
    const admission = await h.operations.admit('o', { target, revision: view.revision, action: 'set', image: dataUrl(png()) }, current);
    await h.operations.submit('o', commit(admission), current);
    const receipt = await settle(h, admission.operation);
    expect(receipt).toMatchObject({ applied: null, error: 'agent_icon_outcome_unknown' }); expect(JSON.stringify(receipt)).not.toContain('private');
  });
  it('does not address an agent outside a registered project', async () => {
    const h = host();
    await expect(h.read({ projectId: 'other', agentId: 'agent' }, current)).rejects.toThrow('agent_icon_target_unavailable');
    await expect(h.read({ projectId: 'project', agentId: 'missing' }, current)).rejects.toThrow('agent_icon_target_unavailable');
  });
});
