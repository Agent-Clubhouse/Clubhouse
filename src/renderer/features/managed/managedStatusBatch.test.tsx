/**
 * Rows share one status read and one change subscription (#5445).
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAgentStatus, ManagedResult } from '../../../shared/managed-agents-types';
import { useManagedStatus } from './managedApi';

const m = () => window.clubhouse.managed;
const answers = new Map<string, ManagedResult<ManagedAgentStatus>>();
const waiting = (change: string): ManagedResult<ManagedAgentStatus> => ({ ok: true, value: { managed: true, running: true, waiting: true, changes: [change], cliChanged: false } });
const answer = (agentId: string) => answers.get(agentId) ?? waiting(`${agentId} was edited`);

function Row({ id, running }: { id: string; running?: boolean }) {
  const { value, error } = useManagedStatus('/p', id, running);
  return <div data-testid={`row-${id}`}>{error ?? value?.changes[0] ?? ''}</div>;
}
const text = (id: string) => screen.getAllByTestId(`row-${id}`).map((el) => el.textContent);
const ids = Array.from({ length: 8 }, (_, i) => `a${i}`);

let broadcast: () => void;
let listeners: number;
let status: ReturnType<typeof vi.fn>;
let statusBatch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  answers.clear();
  listeners = 0;
  const all = new Set<() => void>();
  broadcast = () => act(() => { all.forEach((l) => l()); });
  status = vi.fn(async (_p: string, agentId: string) => answer(agentId));
  statusBatch = vi.fn(async (agents: Array<{ agentId: string }>) => ({ ok: true, value: agents.map((a) => answer(a.agentId)) }));
  m().status = status as never;
  m().statusBatch = statusBatch as never;
  m().onChanged = vi.fn((l: () => void) => { all.add(l); listeners++; return () => { all.delete(l); listeners--; }; });
});

describe('managed status for a list of rows', () => {
  it('costs one call on mount and one per managed change, with one subscription', async () => {
    const view = render(<>{ids.map((id) => <Row key={id} id={id} />)}</>);
    await waitFor(() => expect(text('a7')).toEqual(['a7 was edited']));
    expect(statusBatch).toHaveBeenCalledTimes(1);
    expect(statusBatch).toHaveBeenCalledWith(ids.map((agentId) => ({ projectPath: '/p', agentId })));
    expect(status).not.toHaveBeenCalled();
    expect(listeners).toBe(1);

    answers.set('a3', waiting('Rules was removed'));
    broadcast();
    // Sent with the change itself, as a call per row was.
    expect(statusBatch).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(text('a3')).toEqual(['Rules was removed']));
    expect(text('a2')).toEqual(['a2 was edited']);
    expect(status).not.toHaveBeenCalled();

    view.unmount();
    expect(listeners).toBe(0);
  });

  it('asks once for an agent shown twice, and keeps a lone agent on the single read', async () => {
    render(<><Row id="a" /><Row id="a" /></>);
    await waitFor(() => expect(text('a')).toEqual(['a was edited', 'a was edited']));
    expect(status).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledWith('/p', 'a');
    broadcast();
    expect(status).toHaveBeenCalledTimes(2);
    expect(statusBatch).not.toHaveBeenCalled();
  });

  it('reads again for only the row whose agent started', async () => {
    const view = render(<><Row id="a" running={false} /><Row id="b" running={false} /></>);
    await waitFor(() => expect(text('b')).toEqual(['b was edited']));
    answers.set('a', waiting('Notes was added'));
    view.rerender(<><Row id="a" running /><Row id="b" running={false} /></>);
    await waitFor(() => expect(text('a')).toEqual(['Notes was added']));
    expect(statusBatch).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledTimes(1);
  });

  it('reads a paired computer\'s agents one request each, without holding up this computer\'s rows', async () => {
    const remote = ['remote||sat||x', 'remote||sat||y'];
    // An older peer, or a slow one: it answers one agent at a time and this one never does.
    status.mockImplementation((_p: string, agentId: string) => (agentId === remote[1] ? new Promise(() => {}) : Promise.resolve(answer(agentId))));
    render(<>{[...remote, 'a', 'b'].map((id) => <Row key={id} id={id} />)}</>);
    await waitFor(() => expect(text('b')).toEqual(['b was edited']));
    expect(text(remote[0])).toEqual([`${remote[0]} was edited`]);
    expect(status.mock.calls).toEqual(remote.map((id) => ['/p', id]));
    expect(statusBatch.mock.calls).toEqual([[[{ projectPath: '/p', agentId: 'a' }, { projectPath: '/p', agentId: 'b' }]]]);
    broadcast();
    expect(status).toHaveBeenCalledTimes(4);
    expect(statusBatch).toHaveBeenCalledTimes(2);
  });

  it('shows one agent\'s failure on its row alone', async () => {
    answers.set('b', { ok: false, code: 'not_found' });
    render(<><Row id="a" /><Row id="b" /></>);
    await waitFor(() => expect(text('b')).toEqual(['It no longer exists. Reload and try again.']));
    expect(text('a')).toEqual(['a was edited']);
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('no handler'))],
    ['is refused', () => Promise.resolve({ ok: false, code: 'failed' })],
  ])('reads each agent alone when the batch %s', async (_name, reply) => {
    statusBatch.mockImplementation(reply);
    render(<><Row id="a" /><Row id="b" /></>);
    await waitFor(() => expect(text('b')).toEqual(['b was edited']));
    expect(text('a')).toEqual(['a was edited']);
    expect(status).toHaveBeenCalledTimes(2);
  });
});
