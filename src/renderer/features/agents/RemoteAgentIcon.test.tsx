import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { AgentIconField, clearAgentIconIntentsForTesting, type AgentIconPort } from './RemoteAgentIcon';
import type { Agent } from '../../../shared/types';
import type { AgentIconView } from '../../../shared/remote-agent-icon';

vi.mock('../../components/ImageCropDialog', () => ({
  ImageCropDialog: ({ onConfirm, onCancel }: { onConfirm: (url: string) => void; onCancel: () => void }) =>
    <div><button onClick={() => onConfirm('data:image/png;base64,CROPPED')}>Use crop</button><button onClick={onCancel}>Cancel crop</button></div>,
}));
vi.mock('./AgentAvatar', () => ({ AgentAvatar: () => <span>avatar</span> }));

const target = { projectId: 'project', agentId: 'agent' };
const agent = { id: 'satellite:agent', name: 'Remote' } as unknown as Agent;
let api: AgentIconPort, view: AgentIconView, next: number;
const props = (over = {}) => ({ agent, host: 'host', target, generation: 'one', connected: true, api, ...over });
const receipt = (operation: string, over = {}) => ({ operation, subject: target, state: 'settled' as const, applied: true, ...over });
const pick = async () => {
  const input = await screen.findByLabelText('Choose agent image file') as HTMLInputElement;
  await waitFor(() => expect(input).toBeEnabled());
  fireEvent.change(input, { target: { files: [new File(['x'], 'icon.png', { type: 'image/png' })] } });
};
beforeEach(() => {
  clearAgentIconIntentsForTesting(); next = 0;
  view = { version: 1, target, revision: 'a'.repeat(64), hasImage: true, emoji: null, editable: true };
  api = {
    read: vi.fn(async () => view),
    review: vi.fn(async () => ({ operation: `00000000-0000-4000-8000-00000000000${++next}`, admission: 'b'.repeat(64), summary: { action: 'set' as const, bytes: 3, digest: 'c'.repeat(64) } })),
    submit: vi.fn(async (_h, _t, a) => receipt(a.operation)),
    status: vi.fn(async (_h, _t, op) => receipt(op)),
  };
});

it('sends the cropped image with the read revision after one choice, then reads the host back', async () => {
  render(<AgentIconField {...props()} />); await pick();
  fireEvent.click(await screen.findByText('Use crop'));
  await screen.findByText('The host applied the icon change.');
  expect(api.review).toHaveBeenCalledExactlyOnceWith('host', { target, revision: view.revision, action: 'set', image: 'data:image/png;base64,CROPPED' });
  expect(api.submit).toHaveBeenCalledTimes(1); expect(api.read).toHaveBeenCalledTimes(2);
});

it('removes the host image with one click and no crop', async () => {
  render(<AgentIconField {...props()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
  await screen.findByText('The host applied the icon change.');
  expect(api.review).toHaveBeenCalledExactlyOnceWith('host', { target, revision: view.revision, action: 'remove' });
});

it('locks an awake agent as the local card does', async () => {
  view = { ...view, editable: false, reason: 'agent_running' };
  render(<AgentIconField {...props()} />);
  await screen.findByText('Sleep the agent to change its icon.');
  expect(screen.getByRole('button', { name: 'Choose image…' })).toBeDisabled(); expect(screen.getByLabelText('Choose agent image file')).toBeDisabled();
});

it('never resubmits after a lost reply and recovers only by status', async () => {
  vi.mocked(api.submit).mockRejectedValueOnce(new Error('connection lost'));
  render(<AgentIconField {...props()} />); await pick(); fireEvent.click(await screen.findByText('Use crop'));
  await screen.findByText(/did not confirm the icon change/);
  fireEvent.click(await screen.findByRole('button', { name: 'Check original icon outcome' }));
  await screen.findByText('The host applied the icon change.');
  expect(api.submit).toHaveBeenCalledTimes(1); expect(api.status).toHaveBeenCalledWith('host', target, '00000000-0000-4000-8000-000000000001');
});

it('explains a refusal in plain words without host text', async () => {
  vi.mocked(api.review).mockRejectedValueOnce(new Error("Error invoking remote method: Error: agent_icon_stale at /private/x"));
  render(<AgentIconField {...props()} />); await pick(); fireEvent.click(await screen.findByText('Use crop'));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('changed on the host after you read it'); expect(alert.textContent).not.toContain('private');
  expect(api.submit).not.toHaveBeenCalled();
});

it('rejects a file that is not an image before reading it', async () => {
  render(<AgentIconField {...props()} />);
  const input = await screen.findByLabelText('Choose agent image file'); await waitFor(() => expect(input).toBeEnabled());
  fireEvent.change(input, { target: { files: [new File(['x'], 'notes.txt', { type: 'text/plain' })] } });
  await screen.findByRole('alert'); expect(api.review).not.toHaveBeenCalled();
});

it('offers nothing while the host is offline', async () => {
  render(<AgentIconField {...props({ connected: false })} />);
  expect(await screen.findByText('Host offline.')).toBeTruthy(); expect(api.read).not.toHaveBeenCalled();
});
