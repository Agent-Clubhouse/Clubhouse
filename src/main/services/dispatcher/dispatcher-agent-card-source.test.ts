import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { AgentCardView } from '../../../shared/dispatcher-agent-card';
import type { DisplayReceipt, DisplayValue } from '../display-settings';
import type { DisplayAgentCard } from './dispatcher-agent-card-display';
import {
  AGENT_CARDS_UNAVAILABLE, notifyAgentCardChanged, onAgentCardChanged, readAgentCardView,
  readAgentCardViewForDisplay, saveAgentCardEdit, setAgentCardSource, type AgentCardSource,
} from './dispatcher-agent-card-source';

const view: AgentCardView = { state: 'ready', card: { owns: 'Tests' } };
const displayed: DisplayValue<DisplayAgentCard> = {
  state: 'ok', inputs: [], value: { view, withheld: [], truncated: [] },
};

function register() {
  const source = {
    status: vi.fn<AgentCardSource['status']>().mockResolvedValue(view),
    display: vi.fn<NonNullable<AgentCardSource['display']>>().mockResolvedValue(displayed),
    saveUserCard: vi.fn<AgentCardSource['saveUserCard']>().mockResolvedValue(view),
  };
  setAgentCardSource(source);
  return source;
}

afterEach(() => setAgentCardSource(null));

describe('agent cards in Details', () => {
  it('reads ordinary status by id and refuses edits when the service goes away', async () => {
    const source = register();
    expect(await readAgentCardView('a')).toBe(view);
    expect(source.status).toHaveBeenCalledWith('a');
    setAgentCardSource(null);
    expect(await readAgentCardView('a')).toBeNull();
    expect(AGENT_CARDS_UNAVAILABLE).toBe("Agent descriptions aren't available yet.");
    await expect(saveAgentCardEdit('a', {})).rejects.toThrow(AGENT_CARDS_UNAVAILABLE);
  });

  it('delivers to the listeners present at the start of each notification', () => {
    const events: string[] = [];
    let stopLate: () => void;
    onTestFinished(() => stopLate?.());
    onTestFinished(onAgentCardChanged(id => {
      events.push('first ' + id);
      unsubscribe();
      stopLate ??= onAgentCardChanged(next => events.push('late ' + next));
    }));
    const unsubscribe = onAgentCardChanged(id => events.push('second ' + id));
    onTestFinished(unsubscribe);

    notifyAgentCardChanged('a');
    notifyAgentCardChanged('b');
    expect(events).toEqual(['first a', 'second a', 'first b', 'late b']);
  });

  it('publishes only completed edits and returns the saved view', async () => {
    const source = register();
    const changed = vi.fn();
    onTestFinished(onAgentCardChanged(changed));
    const saving = saveAgentCardEdit('a', { owns: 'Tests' });
    expect(changed).not.toHaveBeenCalled();
    expect(await saving).toBe(view);
    expect(source.saveUserCard).toHaveBeenCalledWith('a', { owns: 'Tests' });
    expect(changed).toHaveBeenCalledExactlyOnceWith('a');

    const error = new Error('write failed');
    source.saveUserCard.mockRejectedValueOnce(error);
    await expect(saveAgentCardEdit('b', {})).rejects.toBe(error);
    expect(changed).toHaveBeenCalledTimes(1);
  });
});

describe('passive display reads', () => {
  it('records unavailable evidence even for an absent source or missing display method', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(321);
    const unavailable = {
      state: 'unavailable', inputs: [{ field: 'Host agent description source', source: 'host-cache', observedAt: 321 }],
    };
    const receipts: DisplayReceipt[] = [];
    expect(await readAgentCardViewForDisplay('a', 'project', { receipts })).toEqual(unavailable);
    expect(receipts[0].current()).toBe(true);

    const source: AgentCardSource = { status: vi.fn(), saveUserCard: vi.fn() };
    setAgentCardSource(source);
    expect(receipts[0].current()).toBe(false);
    expect(await readAgentCardViewForDisplay('a', 'project', { receipts })).toEqual(unavailable);
    expect(source.status).not.toHaveBeenCalled();
    expect(receipts[1].current()).toBe(true);
    source.display = vi.fn();
    expect(receipts[1].current()).toBe(false);
  });

  it('passes the registered receiver and the original options to the passive reader', async () => {
    const source = register();
    const options = { receipts: [] as DisplayReceipt[], authorized: () => true };
    expect(await readAgentCardViewForDisplay('a', 'project', options)).toBe(displayed);
    expect(source.display.mock.contexts[0]).toBe(source);
    expect(source.display).toHaveBeenCalledWith('a', 'project', options);
    expect(source.display.mock.calls[0][2]).toBe(options);
    expect(options.receipts[0].current()).toBe(true);
    expect(source.status).not.toHaveBeenCalled();
    expect(await readAgentCardViewForDisplay('a', 'project')).toBe(displayed);
  });

  it('records a receipt but does not touch either reader when unauthorized', async () => {
    const source = register();
    const receipts: DisplayReceipt[] = [];
    const result = await readAgentCardViewForDisplay('a', 'project', { receipts, authorized: () => false });
    expect(result.state).toBe('unavailable');
    expect(receipts[0].current()).toBe(true);
    expect(source.display).not.toHaveBeenCalled();
    expect(source.status).not.toHaveBeenCalled();
  });

  it.each(['source', 'display', 'authorization'])('discards a result when %s changes during the read', async change => {
    const source = register();
    const receipts: DisplayReceipt[] = [];
    let allowed = true;
    const result = readAgentCardViewForDisplay('a', 'project', { receipts, authorized: () => allowed });
    expect(source.display).toHaveBeenCalledOnce();
    if (change === 'source') setAgentCardSource({ ...source });
    if (change === 'display') source.display = vi.fn();
    if (change === 'authorization') allowed = false;
    expect((await result).state).toBe('unavailable');
    // Authorization is checked separately from the source and method identities.
    expect(receipts[0].current()).toBe(change === 'authorization');
  });

  it('treats reader rejection as unavailable, distinct from a verified empty card', async () => {
    const source = register();
    source.display.mockRejectedValueOnce(new Error('read failed')).mockResolvedValueOnce({ state: 'ok', inputs: [], value: null });
    expect((await readAgentCardViewForDisplay('a', 'project')).state).toBe('unavailable');
    expect(await readAgentCardViewForDisplay('a', 'project')).toEqual({ state: 'ok', inputs: [], value: null });
    expect(source.status).not.toHaveBeenCalled();
  });
});
