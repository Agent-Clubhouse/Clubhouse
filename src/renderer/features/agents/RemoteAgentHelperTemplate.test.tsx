import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { AgentHelperTemplateField, clearAgentHelperTemplateSessionsForTesting, type AgentHelperTemplatePort } from './RemoteAgentHelperTemplate';
import type { AgentHelperTemplateAdmission, AgentHelperTemplateReceipt, AgentHelperTemplateView } from '../../../shared/remote-agent-helper-template';
const target = { projectId: 'project', agentId: 'agent' };
let api: AgentHelperTemplatePort, next: number, saved: string | null;
let values: Map<string, string | null>;
const view = (): AgentHelperTemplateView => ({ version: 1, target, revision: 'a'.repeat(64), value: saved, primaryValue: saved,
  appDefault: { id: 'default', name: 'Host default' }, templates: [{ id: 'chosen', name: 'Host chosen' }, { id: 'other', name: 'Other host choice' }] });
const props = () => ({ host: 'host', target, generation: 'one', connected: true, api });
const ready = () => screen.findByRole('combobox', { name: 'Agent helper template choice' });
const choose = async (value = 'chosen') => { fireEvent.change(await ready(), { target: { value } }); };
const receipt = (operation: string): AgentHelperTemplateReceipt => ({ operation, target, state: 'settled', applied: true, persistence: 'observed' });
beforeEach(() => {
  clearAgentHelperTemplateSessionsForTesting(); saved = null; next = 0; values = new Map();
  api = { read: vi.fn(async () => view()), admit: vi.fn(async (_h, change) => { const operation = `operation-${++next}`; values.set(operation, change.value); return { operation, admission: 'host-issued' }; }),
    submit: vi.fn(async (_h, _t, admission) => { saved = values.get(admission.operation)!; return receipt(admission.operation); }),
    status: vi.fn(async (_h, _t, operation) => { saved = values.get(operation)!; return receipt(operation); }) };
});
it('uses one human selection for host-only template choice and App default, without an extra confirmation or template application', async () => {
  render(<AgentHelperTemplateField {...props()} />); await choose();
  await screen.findByText(/Applied on the host/);
  expect(api.admit).toHaveBeenCalledExactlyOnceWith('host', { target, revision: 'a'.repeat(64), expected: null, value: 'chosen' });
  expect(api.submit).toHaveBeenCalledExactlyOnceWith('host', target, { operation: 'operation-1', admission: 'host-issued' });
  await waitFor(async () => expect(await ready()).toBeEnabled()); await choose('');
  await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(2));
  expect(api.admit).toHaveBeenLastCalledWith('host', expect.objectContaining({ expected: 'chosen', value: null }));
});
it.each(['conflict', 'unknown'] as const)('states applied plus %s honestly; reading current state never repeats the original mutation', async persistence => {
  vi.mocked(api.submit).mockResolvedValue({ ...receipt('operation-1'), persistence });
  render(<AgentHelperTemplateField {...props()} />); await choose();
  await screen.findByText(persistence === 'conflict' ? /competing value was observed/ : /persistence is unknown/);
  expect(screen.queryByText(/Applied on the host\. The primary file/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Read host settings for a separate choice' }));
  await waitFor(() => expect(api.read).toHaveBeenCalledTimes(2)); expect(api.submit).toHaveBeenCalledTimes(1); expect(api.admit).toHaveBeenCalledTimes(1);
});
it('retains a choice across generation retirement but sends no late admitted POST without a fresh human action', async () => {
  let finish!: (a: AgentHelperTemplateAdmission) => void;
  vi.mocked(api.admit).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const ui = render(<AgentHelperTemplateField {...props()} />); await choose();
  await waitFor(() => expect(api.admit).toHaveBeenCalledOnce());
  ui.rerender(<AgentHelperTemplateField {...props()} generation="two" />); await ready();
  await act(async () => finish({ operation: 'retired', admission: 'old' }));
  expect(api.submit).not.toHaveBeenCalled(); expect(screen.getByText(/Your choice is retained/)).toBeInTheDocument();
  expect(await ready()).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Read host settings for a separate choice' }));
  await screen.findByRole('button', { name: 'Apply retained choice as a new change' });
  expect(api.submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Apply retained choice as a new change' }));
  await waitFor(() => expect(api.submit).toHaveBeenCalledOnce()); expect(api.admit).toHaveBeenCalledTimes(2);
});
it.each(['old-success', 'old-failure', 'old-status'] as const)('%s across ABA cannot replace the newer intent, error, draft or busy state, including remount', async stage => {
  let finishOld!: () => void, loseNew!: () => void;
  vi.mocked(api.submit).mockImplementationOnce((_h, _t, a) => stage === 'old-status' ? Promise.reject(new Error('old response lost'))
    : new Promise((resolve, reject) => { finishOld = () => stage === 'old-failure' ? reject(new Error('old lost')) : resolve(receipt(a.operation)); }))
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { loseNew = () => reject(new Error('new response lost')); }));
  const ui = render(<AgentHelperTemplateField {...props()} />); await choose();
  await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(1));
  if (stage === 'old-status') {
    await screen.findByRole('alert');
    vi.mocked(api.status).mockImplementationOnce((_h, _t, operation) => new Promise(resolve => { finishOld = () => resolve(receipt(operation)); }));
    fireEvent.click(screen.getByRole('button', { name: 'Check original helper-template outcome' }));
    await waitFor(() => expect(api.status).toHaveBeenCalledTimes(1));
  }
  ui.rerender(<AgentHelperTemplateField {...props()} host="other" />); await ready();
  ui.rerender(<AgentHelperTemplateField {...props()} />); await ready();
  fireEvent.click(screen.getByRole('button', { name: 'Read host settings for a separate choice' }));
  await waitFor(async () => expect(await ready()).toBeEnabled());
  await choose('other'); await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(2));
  await act(async () => finishOld());
  expect(screen.getByRole('button', { name: 'Check original helper-template outcome' })).toBeDisabled();
  expect(screen.getByText('Application of the original choice is unknown.')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  await act(async () => loseNew()); await screen.findByRole('alert');
  ui.unmount(); render(<AgentHelperTemplateField {...props()} />); await ready();
  expect(await ready()).toHaveValue('other'); expect(api.submit).toHaveBeenCalledTimes(2); expect(api.admit).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: 'Check original helper-template outcome' }));
  await waitFor(() => expect(api.status).toHaveBeenLastCalledWith('host', target, 'operation-2'));
  expect(api.submit).toHaveBeenCalledTimes(2);
});
it('strict-mode effect retirement cannot revive a stale read or clear successor state', async () => {
  let finish!: () => void;
  vi.mocked(api.read).mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ...view(), appDefault: { id: 'private-old', name: 'PRIVATE RETIRED' } }); }));
  render(<StrictMode><AgentHelperTemplateField {...props()} /></StrictMode>); await ready();
  await act(async () => finish()); expect(screen.queryByText(/PRIVATE RETIRED/)).not.toBeInTheDocument(); expect(api.submit).not.toHaveBeenCalled();
});
