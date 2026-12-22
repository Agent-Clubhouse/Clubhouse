/**
 * Rows share one status read per computer (#5545) and one change subscription (#5445).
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

  const asked = (...agentIds: string[]) => agentIds.map((agentId) => ({ projectPath: '/p', agentId }));

  it('reads all of a paired computer\'s rows with one call, on mount and on each managed change', async () => {
    const remote = ids.map((id) => `remote||sat||${id}`);
    render(<>{remote.map((id) => <Row key={id} id={id} />)}</>);
    await waitFor(() => expect(text(remote[7])).toEqual([`${remote[7]} was edited`]));
    expect(statusBatch.mock.calls).toEqual([[asked(...remote)]]);
    broadcast();
    expect(statusBatch).toHaveBeenCalledTimes(2);
    expect(statusBatch).toHaveBeenLastCalledWith(asked(...remote));
    expect(status).not.toHaveBeenCalled();
  });

  it('asks each computer separately, so one that never answers holds up only its own rows', async () => {
    const slow = ['remote||slow||x', 'remote||slow||y'];
    const other = ['remote||other||x', 'remote||other||y'];
    statusBatch.mockImplementation((agents: Array<{ agentId: string }>) => (agents[0].agentId === slow[0]
      ? new Promise(() => {})
      : Promise.resolve({ ok: true, value: agents.map((a) => answer(a.agentId)) })));
    render(<>{[slow[0], 'a', other[0], slow[1], 'b', other[1]].map((id) => <Row key={id} id={id} />)}</>);
    await waitFor(() => expect(text('b')).toEqual(['b was edited']));
    await waitFor(() => expect(text(other[1])).toEqual([`${other[1]} was edited`]));
    expect(text('a')).toEqual(['a was edited']);
    expect(text(other[0])).toEqual([`${other[0]} was edited`]);
    expect(slow.flatMap(text)).toEqual(['', '']);
    expect(statusBatch.mock.calls).toEqual([[asked(...slow)], [asked('a', 'b')], [asked(...other)]]);
    broadcast();
    expect(statusBatch).toHaveBeenCalledTimes(6);
    expect(status).not.toHaveBeenCalled();
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('offline'))],
    ['is refused', () => Promise.resolve({ ok: false, code: 'failed' })],
  ])('reads alone only the rows of the computer whose batch %s', async (_name, reply) => {
    const bad = ['remote||bad||x', 'remote||bad||y'];
    const good = ['remote||good||x', 'remote||good||y'];
    statusBatch.mockImplementation((agents: Array<{ agentId: string }>) => (agents[0].agentId === bad[0]
      ? reply()
      : Promise.resolve({ ok: true, value: agents.map((a) => answer(a.agentId)) })));
    render(<>{[...bad, ...good, 'a', 'b'].map((id) => <Row key={id} id={id} />)}</>);
    await waitFor(() => expect(text(bad[1])).toEqual([`${bad[1]} was edited`]));
    await waitFor(() => expect(text('b')).toEqual(['b was edited']));
    expect(text(good[1])).toEqual([`${good[1]} was edited`]);
    expect(status.mock.calls).toEqual(bad.map((id) => ['/p', id]));
    expect(statusBatch).toHaveBeenCalledTimes(3);
  });

  it('keeps a malformed remote id out of every computer\'s call', async () => {
    render(<>{['remote||sat', 'a', 'b'].map((id) => <Row key={id} id={id} />)}</>);
    await waitFor(() => expect(text('b')).toEqual(['b was edited']));
    expect(status.mock.calls).toEqual([['/p', 'remote||sat']]);
    expect(statusBatch.mock.calls).toEqual([[asked('a', 'b')]]);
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
