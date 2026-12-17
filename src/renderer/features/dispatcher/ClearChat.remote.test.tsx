import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, cleanup } from '@testing-library/react';
import { requestStartFresh, StartFreshHost } from './ClearChat';
import { useToastStore } from '../../stores/toastStore';
afterEach(cleanup);
describe('remote Dispatcher restart', () => {
  it('uses the local choice dialog and sends the chosen scope to the selected host', async () => {
    window.clubhouse.annexClient.chatCommand = vi.fn().mockResolvedValue({ status: 'completed', result: { work: 'now' } });
    const local = vi.spyOn(window.clubhouse.dispatcher, 'startFresh');
    render(<StartFreshHost />);
    act(() => requestStartFresh('Dispatcher @ Mac', 'host'));
    expect(screen.getByTestId('dispatcher-start-fresh-confirm')).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByTestId('dispatcher-start-fresh-work')));
    expect(window.clubhouse.annexClient.chatCommand).toHaveBeenCalledWith('host', { type: 'dispatcher.restart', scope: 'work' });
    expect(local).not.toHaveBeenCalled();
    expect(screen.queryByTestId('dispatcher-start-fresh-confirm')).toBeNull();
    local.mockRestore();
  });
  it('retains the choice and reports a rejected host receipt', async () => {
    useToastStore.setState({ toasts: [] });
    window.clubhouse.annexClient.chatCommand = vi.fn().mockResolvedValue({ status: 'failed', error: { message: 'Host refused' } });
    render(<StartFreshHost />);
    act(() => requestStartFresh('Remote Dispatcher', 'host'));
    expect(screen.queryByTestId('dispatcher-start-fresh-both')).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Restart' })));
    expect(screen.queryByTestId('dispatcher-start-fresh-confirm')).toBeTruthy();
    expect(useToastStore.getState().toasts.some((t) => t.message.includes('Host refused'))).toBe(true);
    fireEvent.click(screen.getByText('Cancel'));
  });
});
