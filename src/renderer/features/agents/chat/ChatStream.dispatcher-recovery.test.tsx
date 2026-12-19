import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { foldChatEvents, useChatStore } from '../../../stores/chatStore';
import { useDispatcherStore } from '../../dispatcher/dispatcherStore';
import { StartFreshHost } from '../../dispatcher/ClearChat';
import { DISPATCHER_OFF } from '../../../../shared/dispatcher-types';
import { ChatStream } from './ChatStream';
import { ChatFixture, FIXTURE_AGENT_ID, PROFILES } from './fixtures';
import { dispatcherRecoveryNotices } from './view-model';

function fixture() {
  const profile = PROFILES.codex;
  const f = new ChatFixture(); f.start(profile.driver, profile.provider, profile.capabilities);
  f.emit('notice', { level: 'warn', code: 'dispatcher_restart_needed', message: 'Navi needs Restart. Your chat is kept.' });
  f.emit('notice', { level: 'warn', code: 'dispatcher_work_silent', message: "Navi hasn't shown any progress for 15 minutes. If it seems stuck, press Restart. Your chat is kept." });
  return f;
}
afterEach(() => { cleanup(); useDispatcherStore.setState({ state: null }); useChatStore.setState({ agents: {} }); });

describe('Dispatcher recovery notices', () => {
  it('puts Restart only on the newest unresolved current notice and opens the existing single-action confirm', async () => {
    const state = foldChatEvents(undefined, FIXTURE_AGENT_ID, fixture().events);
    useChatStore.setState({ agents: { [FIXTURE_AGENT_ID]: state } });
    useDispatcherStore.setState({ state: { ...DISPATCHER_OFF, chatAgentId: FIXTURE_AGENT_ID } });
    render(<><ChatStream state={state} agentName="Navi" announce={false} /><StartFreshHost /></>);
    expect(screen.getAllByRole('button', { name: 'Restart' })).toHaveLength(1);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Restart' })); });
    expect(screen.getByRole('dialog', { name: 'Restart Dispatcher?' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Restart and start new chat' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  });

  it('removes a silent hint in place on a saved progress settlement, including after transcript reload', () => {
    const f = fixture();
    const before = foldChatEvents(undefined, FIXTURE_AGENT_ID, f.events);
    const view = render(<ChatStream state={before} announce={false} />);
    expect(screen.getByText(/hasn't shown any progress/)).toBeTruthy();
    f.emit('notice', { level: 'info', code: 'dispatcher_work_progress_resumed', message: 'Progress resumed.' });
    const reloaded = foldChatEvents(undefined, FIXTURE_AGENT_ID, f.events);
    view.rerender(<ChatStream state={reloaded} announce={false} />);
    expect(screen.queryByText(/hasn't shown any progress/)).toBeNull();
    expect(screen.queryByText('Progress resumed.')).toBeNull();
    expect(dispatcherRecoveryNotices(reloaded.items).actionableId).toBeUndefined();
  });

  it('removes an ended-session hint without claiming progress, and allows another silence after reload', () => {
    const f = fixture();
    f.emit('notice', { level: 'info', code: 'dispatcher_work_silence_ended', message: 'The work session is no longer waiting.' });
    let state = foldChatEvents(undefined, FIXTURE_AGENT_ID, f.events);
    const view = render(<ChatStream state={state} announce={false} />);
    expect(screen.queryByText(/hasn't shown any progress/)).toBeNull();
    expect(screen.queryByText('Progress resumed.')).toBeNull();
    f.emit('notice', { level: 'warn', code: 'dispatcher_work_silent', message: 'Navi has been silent again.' });
    state = foldChatEvents(undefined, FIXTURE_AGENT_ID, f.events);
    view.rerender(<ChatStream state={state} announce={false} />);
    expect(screen.getAllByText('Navi has been silent again.')).toHaveLength(1);
    expect(dispatcherRecoveryNotices(state.items).actionableId).toBeDefined();
  });

  it('keeps old notices readable but removes their action after successful Restart', () => {
    const f = fixture(); f.emit('notice', { level: 'info', code: 'dispatcher_work_started_fresh', message: 'Navi restarted and kept your chat.' });
    const state = foldChatEvents(undefined, FIXTURE_AGENT_ID, f.events);
    render(<ChatStream state={state} announce={false} />);
    expect(screen.getByText('Navi needs Restart. Your chat is kept.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Restart' })).toBeNull();
  });
});
